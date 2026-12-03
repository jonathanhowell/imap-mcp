import { ImapFlow } from "imapflow";
import { logger } from "../logger.js";
import type { AccountConfig } from "../config/types.js";
import { classifyConnectionError, humanReason, transientReason } from "./error-classifier.js";

/**
 * Phase 12 D-01: Four-state union — `failed` is removed entirely. Transient
 * errors live in `reconnecting` forever (unbounded retry per D-08); fatal
 * errors transition immediately to `suspended`.
 *
 * D-02: `suspended` carries `{ reason, since }` — `reason` is a stock string
 * from `humanReason(err)` (NEVER the raw err.message; T-12-09 / V5 ASVS).
 * D-03: `reconnecting` carries `lastError` so an agent can distinguish a
 * 3-second retry from a 4-hour retry-after-ECONNRESET.
 */
export type AccountConnectionStatus =
  | { kind: "connecting" }
  | { kind: "connected"; client: ImapFlow }
  | { kind: "reconnecting"; attempt: number; nextRetryAt: Date; lastError: string }
  | { kind: "suspended"; reason: string; since: Date };

// D-09: backoff parameters — full jitter, cap raised from 60s to 120s.
// D-08: BACKOFF_MAX_ATTEMPTS is DELETED. The loop runs `while (!isShuttingDown)`.
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MULTIPLIER = 2;
const BACKOFF_CAP_MS = 120_000;

// A connect() that has not settled after this long is abandoned and counted as
// a transient failure. imapflow's own connection/greeting timeouts do not cover
// every phase of the handshake; without this cap one hung connect() parks the
// reconnect loop forever (status stuck at `reconnecting`, next_retry_at in the
// past).
const CONNECT_TIMEOUT_MS = 60_000;

// Heartbeat: NOOP on every connected client. Two jobs:
//   1. Keep the socket busy. imapflow only auto-IDLEs once a mailbox is
//      selected, so a freshly (re)connected client sits silent and is killed by
//      `socketTimeout` after 90s — which made every account flap continuously.
//   2. Detect zombie connections (command never answered, no `close` event) and
//      force a reconnect instead of leaving the account `connected` but dead.
const HEARTBEAT_INTERVAL_MS = 45_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;

class TimeoutError extends Error {
  code = "ETIMEDOUT";
}

/** Reject with TimeoutError if `promise` has not settled within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(
      () => reject(new TimeoutError(`${what} timed out after ${Math.round(ms / 1000)}s`)),
      ms
    );
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        globalThis.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

/**
 * Full-jitter exponential backoff (D-09 / AWS pattern). Returns a delay in
 * `[0, capped)` where `capped = min(initial * multiplier^(attempt-1), cap)`.
 *
 * Full jitter (not capped-deterministic) prevents synchronized retry storms
 * across N accounts hammering a recovering server (T-12-10).
 */
function backoffDelayMs(attempt: number): number {
  const raw = BACKOFF_INITIAL_MS * Math.pow(BACKOFF_MULTIPLIER, attempt - 1);
  const capped = Math.min(raw, BACKOFF_CAP_MS);
  return Math.floor(Math.random() * capped);
}

/**
 * D-14: throttled per-attempt logging. Always log attempts 1..3 at warn; after
 * that, only log at warn for attempts in the sequence `5, 10, 20, 40, 80, 160, …`
 * (powers-of-two doubling from 5). Other attempts log at debug. A change in
 * `err.message` also resets the throttle (handled at the call site).
 *
 * The sequence interpretation follows CONTEXT.md D-14 at face value
 * (RESEARCH Open Question 1, A3 resolution): attempts 1, 2, 3, 5, 10, 20, 40, …
 */
function shouldLogAttempt(attempt: number): boolean {
  if (attempt <= 3) return true;
  let n = 5;
  while (n < attempt) n *= 2;
  return n === attempt;
}

/**
 * Sleep using globalThis.setTimeout so that vitest fake timers can intercept it.
 * node:timers/promises.setTimeout is NOT intercepted by vitest fake timers.
 * Supports AbortSignal for early cancellation.
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Sleep aborted", "AbortError"));
      return;
    }

    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Sleep aborted", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class AccountConnection {
  private readonly accountId: string;
  private readonly config: AccountConfig;
  private status: AccountConnectionStatus;
  private isShuttingDown: boolean;
  private abortController: AbortController;
  private currentClient: ImapFlow | null = null;

  // D-10: synchronous race guard. Concurrent `close` events emitted in the
  // same microtask batch spawn at most ONE reconnect loop. Set BEFORE any
  // await; cleared in `.finally()`.
  private reconnectInFlight = false;

  // Phase 13 groundwork (NOT surfaced to tools in Phase 12). Internal fields
  // so Phase 13's `list_accounts.last_connected_at` / `last_error` /
  // `last_error_at` can read them without another union-shape revision.
  // Phase 13 Plan 01 (D-07) adds `lastErrorAt` paired with `lastError` at
  // every stamp/clear site (4 sites: successful reconnect, reconnect transient
  // failure, successful initial connect, initial connect failure).
  private connectedAt: Date | null = null;
  private lastError: string | null = null;
  private lastErrorAt: Date | null = null;
  // Stock string for `lastError` (humanReason / transientReason) — the only
  // form of the error that tools may surface.
  private lastErrorReason: string | null = null;

  // Bumped by forceReconnect(). A reconnect loop that sees a newer generation
  // than the one it was started with exits without touching state.
  private generation = 0;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(accountId: string, config: AccountConfig) {
    this.accountId = accountId;
    this.config = config;
    this.status = { kind: "connecting" };
    this.isShuttingDown = false;
    this.abortController = new AbortController();
  }

  getStatus(): AccountConnectionStatus {
    // Self-heal: a client that is no longer usable but never emitted `close`
    // would otherwise be reported (and handed out) as connected forever.
    if (this.status.kind === "connected" && this.status.client.usable === false) {
      this.kick("connection no longer usable");
    }
    return this.status;
  }

  /** Stock (credential-safe) description of the last error, or null. */
  getLastErrorReason(): string | null {
    return this.lastErrorReason;
  }

  private recordError(err: unknown, reason: string): string {
    const message = err instanceof Error ? err.message : String(err);
    this.lastError = message;
    this.lastErrorAt = new Date();
    this.lastErrorReason = reason;
    return message;
  }

  private markConnected(client: ImapFlow): void {
    this.status = { kind: "connected", client };
    this.connectedAt = new Date();
    this.lastError = null;
    this.lastErrorAt = null;
    this.lastErrorReason = null;
    this.startHeartbeat(client);
  }

  /** connect() bounded by CONNECT_TIMEOUT_MS; a timed-out client is closed. */
  private async connectClient(client: ImapFlow): Promise<void> {
    try {
      await withTimeout(client.connect(), CONNECT_TIMEOUT_MS, "Connect");
    } catch (err) {
      if (err instanceof TimeoutError) {
        try {
          client.close();
        } catch {
          // already closed
        }
      }
      throw err;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) globalThis.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private startHeartbeat(client: ImapFlow): void {
    this.stopHeartbeat();
    if (typeof client.noop !== "function") return;
    const tick = (): void => {
      this.heartbeatTimer = null;
      if (this.isShuttingDown) return;
      if (this.status.kind !== "connected" || this.status.client !== client) return;
      void this.heartbeat(client).then(() => {
        if (this.status.kind === "connected" && this.status.client === client) {
          this.heartbeatTimer = globalThis.setTimeout(tick, HEARTBEAT_INTERVAL_MS);
          this.heartbeatTimer.unref?.();
        }
      });
    };
    this.heartbeatTimer = globalThis.setTimeout(tick, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private async heartbeat(client: ImapFlow): Promise<void> {
    const bytesRead = (): number =>
      (client as unknown as { socket?: { bytesRead?: number } }).socket?.bytesRead ?? -1;
    const before = bytesRead();
    try {
      await withTimeout(client.noop(), HEARTBEAT_TIMEOUT_MS, "Heartbeat NOOP");
    } catch (err) {
      // NOOP queues behind any command in flight. If the server is still
      // sending us data, a slow command (large download) is running — alive.
      if (err instanceof TimeoutError && before >= 0 && bytesRead() > before) return;
      if (this.status.kind !== "connected" || this.status.client !== client) return;
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`[${this.accountId}] Heartbeat failed (${message}) — forcing reconnect`);
      this.kick("connection stopped responding", err);
    }
  }

  /**
   * Drop the current connection and start the reconnect loop. Used when the
   * connection is known or suspected dead (heartbeat failure, poll timeout,
   * unusable client). No-op unless currently `connected`.
   */
  kick(reason: string, err?: unknown): void {
    if (this.isShuttingDown || this.status.kind !== "connected") return;
    const client = this.status.client;
    this.recordError(err ?? new Error(reason), reason);
    logger.warn(`[${this.accountId}] Dropping connection: ${reason}`);
    try {
      // Rejects every pending command / lock waiter on this client.
      client.close();
    } catch {
      // already closed
    }
    // close() normally emits `close` (→ beginReconnect); call directly as well
    // in case it did not. beginReconnect is idempotent.
    this.beginReconnect();
  }

  private beginReconnect(immediate = false): Promise<void> {
    if (this.isShuttingDown || this.reconnectInFlight) return Promise.resolve();
    this.reconnectInFlight = true;
    this.stopHeartbeat();
    this.abortController = new AbortController();
    const gen = this.generation;
    return this.runReconnectLoop(gen, immediate).finally(() => {
      if (gen === this.generation) this.reconnectInFlight = false;
    });
  }

  /**
   * Operator-initiated reconnect (reconnect_account tool). Works from any
   * state, including `suspended` and a stalled `reconnecting`: abandons the
   * current client and any running loop, then connects immediately. Resolves
   * after the first attempt settles; if that attempt fails transiently the
   * normal backoff loop keeps running in the background.
   */
  async forceReconnect(): Promise<AccountConnectionStatus> {
    if (this.isShuttingDown) return this.status;
    logger.info(`[${this.accountId}] Manual reconnect requested`);
    this.generation++;
    this.abortController.abort();
    this.stopHeartbeat();
    const old = this.currentClient;
    this.currentClient = null;
    if (old) {
      old.removeAllListeners();
      // Swallow late socket errors from the abandoned client.
      old.on("error", () => {});
      try {
        old.close();
      } catch {
        // already closed
      }
    }
    this.reconnectInFlight = false;
    this.status = { kind: "connecting" };

    await new Promise<void>((resolve) => {
      this.reconnectInFlight = true;
      this.abortController = new AbortController();
      const gen = this.generation;
      void this.runReconnectLoop(gen, true, resolve).finally(() => {
        if (gen === this.generation) this.reconnectInFlight = false;
        resolve();
      });
    });
    return this.status;
  }

  /**
   * Phase 13 (HEALTH-02 / HEALTH-03): public read path to the internal health
   * fields. SECURITY (T-12-09 / V5 ASVS): getLastError() returns the raw
   * err.message — Plan 13-02 (list_accounts) MUST NOT surface this directly
   * for the reconnecting branch. Plan 13-02 either substitutes a stock
   * template or returns last_error: null for reconnecting accounts.
   */
  getConnectedAt(): Date | null {
    return this.connectedAt;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getLastErrorAt(): Date | null {
    return this.lastErrorAt;
  }

  /**
   * D-13: TCP keepalive + tighter socketTimeout. Combined effect: dead /
   * half-open sockets surface within ~2 minutes of laptop wake / Wi-Fi switch
   * instead of potentially never (root-cause fix for the PROJECT.md bug).
   *
   * Note on the cast: `socketOptions` is a documented runtime constructor
   * argument on imapflow but is missing from the `^1.2.13` TypeScript
   * declarations (`ImapFlowOptions`). Plan 12-04 bumps to `^1.3.7` where the
   * type is exported and this cast becomes a no-op. Until then, we extend the
   * options object with a single field declaration. We deliberately use a
   * typed intersection (not `as any`) so future shape changes upstream still
   * trip the typechecker.
   */
  private buildClient(): ImapFlow {
    const options: ConstructorParameters<typeof ImapFlow>[0] & {
      socketOptions?: { keepAlive: boolean; keepAliveInitialDelay: number };
    } = {
      host: this.config.host,
      port: this.config.port,
      secure: true,
      auth: { user: this.config.username, pass: this.config.password },
      logger: false,
      connectionTimeout: 30_000,
      socketTimeout: 90_000, // D-13: was 300_000
      socketOptions: { keepAlive: true, keepAliveInitialDelay: 60_000 }, // D-13: NEW
    };
    return new ImapFlow(options);
  }

  private wireListeners(client: ImapFlow): void {
    client.on("error", (err: Error) => {
      // D-14: error fires before close in imapflow; log only — the close
      // handler does the state transition.
      logger.warn(`[${this.accountId}] IMAP error (close follows): ${err.message}`);
    });

    client.on("close", () => {
      if (this.isShuttingDown) {
        logger.info(`[${this.accountId}] Connection closed (shutting down)`);
        return;
      }
      // A client we already replaced (timed-out connect, manual reconnect).
      if (client !== this.currentClient) return;

      // D-10: synchronous race guard. Written BEFORE any await so two `close`
      // events emitted in the same microtask batch cannot both spawn a loop.
      if (this.reconnectInFlight) return;

      logger.info(`[${this.accountId}] Connection closed unexpectedly, starting reconnect`);
      void this.beginReconnect();
    });
  }

  /**
   * Unbounded transient-retry loop (D-08). Termination conditions:
   *   1. `connect()` succeeds → status `connected`, return
   *   2. classifier returns `"fatal"` → status `suspended`, return
   *   3. `isShuttingDown` flips true (gracefulClose) → return
   *
   * D-11: every discarded `ImapFlow` instance has `removeAllListeners()`
   * called on it before a new one is built (prevents EventEmitter leak).
   * D-12: an outer try/catch wraps the whole loop so an unexpected throw
   * (logger crash, classifier exception) does NOT silently kill the
   * reconnect machinery — it logs at error and leaves the state untouched.
   * D-14: per-attempt logging is throttled (see `shouldLogAttempt`).
   */
  private async runReconnectLoop(
    gen: number,
    immediate = false,
    onFirstAttempt?: () => void
  ): Promise<void> {
    const live = (): boolean => !this.isShuttingDown && gen === this.generation;
    let attempt = 1;
    let lastLoggedError: string | null = null;

    while (live()) {
      // D-12: the try wraps ONE iteration. An unexpected throw (logger crash,
      // classifier exception, client construction) is logged and counted as a
      // failed attempt — the loop itself never dies while the account is in a
      // non-terminal state. (Previously the catch wrapped the whole loop, so
      // one throw left the account `reconnecting` with nothing retrying.)
      try {
        const delayMs = immediate && attempt === 1 ? 0 : backoffDelayMs(attempt);
        const nextRetryAt = new Date(Date.now() + delayMs);

        // D-03: lastError on reconnecting status — populated from the previous
        // iteration's failure (or "(none yet)" on the very first iteration).
        this.status = {
          kind: "reconnecting",
          attempt,
          nextRetryAt,
          lastError: this.lastError ?? "(none yet)",
        };

        if (delayMs > 0) {
          try {
            await sleep(delayMs, this.abortController.signal);
          } catch {
            // AbortError — gracefulClose() / forceReconnect() interrupted.
            return;
          }
        }
        if (!live()) return;

        // D-11: clean up the previous client's listeners BEFORE constructing
        // a new one. Without this, ImapFlow's internal listeners accumulate
        // across many reconnect cycles → MaxListenersExceededWarning (T-12-08).
        if (this.currentClient) {
          this.currentClient.removeAllListeners();
        }

        const client = this.buildClient();
        this.wireListeners(client);
        this.currentClient = client;

        try {
          await this.connectClient(client);
        } catch (err: unknown) {
          if (!live()) return;

          // CONN-03 / T-12-06: fatal verdict → suspended on attempt 1, no
          // further retries. humanReason returns a stock string — NEVER
          // err.message (T-12-09 mitigation).
          const verdict = classifyConnectionError(err);
          if (verdict === "fatal") {
            const reason = humanReason(err);
            this.recordError(err, reason);
            this.status = { kind: "suspended", reason, since: new Date() };
            logger.error(`[${this.accountId}] Account suspended: ${reason}`);
            return;
          }
          const message = this.recordError(err, transientReason(err));

          // D-14: throttled per-attempt logging. Always log at warn on attempts
          // 1..3, on the powers-of-two sequence, or when the error message
          // changes; otherwise log at debug.
          const isNewError = message !== lastLoggedError;
          if (shouldLogAttempt(attempt) || isNewError) {
            logger.warn(`[${this.accountId}] Reconnect attempt ${attempt} failed: ${message}`);
            lastLoggedError = message;
          } else {
            logger.debug(
              `[${this.accountId}] Reconnect attempt ${attempt} failed (throttled): ${message}`
            );
          }
          attempt++;
          continue;
        }

        if (!live()) {
          // Superseded (manual reconnect / shutdown) while connecting.
          if (this.currentClient !== client) {
            client.removeAllListeners();
            client.on("error", () => {});
            try {
              client.close();
            } catch {
              // already closed
            }
          }
          return;
        }
        this.markConnected(client);
        logger.info(`[${this.accountId}] Reconnected on attempt ${attempt}`);
        return;
      } catch (err: unknown) {
        const msg = this.recordError(err, "internal error during reconnect");
        logger.error(`[${this.accountId}] Unexpected error in reconnect loop: ${msg}`);
        attempt++;
      } finally {
        onFirstAttempt?.();
        onFirstAttempt = undefined;
      }
    }
  }

  /**
   * Initial connect. On failure:
   *   - Fatal verdict → status `suspended`, return immediately (no sleep,
   *     no first backoff). This is the "initial-connect fatal fast-path"
   *     resolution to RESEARCH Open Question 2.
   *   - Transient → enter the unbounded reconnect loop. `reconnectInFlight`
   *     is set BEFORE the await so a concurrent `close` event cannot spawn
   *     a second loop.
   */
  async connect(): Promise<void> {
    this.status = { kind: "connecting" };
    logger.info(`[${this.accountId}] Connecting...`);

    const client = this.buildClient();
    this.wireListeners(client);
    this.currentClient = client;

    try {
      await this.connectClient(client);
      this.markConnected(client);
      logger.info(`[${this.accountId}] Connected`);
    } catch (err: unknown) {
      // Initial-connect fatal fast-path: classify BEFORE entering the
      // reconnect loop so we skip the first sleep on credentials / TLS
      // failures (RESEARCH Open Question 2).
      const verdict = classifyConnectionError(err);
      const reason = verdict === "fatal" ? humanReason(err) : transientReason(err);
      const message = this.recordError(err, reason);
      logger.warn(`[${this.accountId}] Initial connect failed: ${message}`);

      if (verdict === "fatal") {
        this.status = { kind: "suspended", reason, since: new Date() };
        logger.error(`[${this.accountId}] Account suspended on initial connect: ${reason}`);
        return;
      }

      // Transient — enter the unbounded reconnect loop. beginReconnect sets
      // the race guard so a concurrent `close` event on the failed client
      // cannot spawn a second loop.
      await this.beginReconnect();
    }
  }

  async gracefulClose(): Promise<void> {
    this.isShuttingDown = true;
    this.stopHeartbeat();
    this.abortController.abort();
    logger.info(`[${this.accountId}] Graceful close initiated`);

    const client = this.currentClient;
    if (!client) {
      return;
    }

    try {
      if (client.usable) {
        await client.logout();
      } else {
        client.close();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`[${this.accountId}] Error during graceful close: ${message}`);
    }
  }
}
