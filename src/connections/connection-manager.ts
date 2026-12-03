import type { ImapFlow } from "imapflow";
import { logger } from "../logger.js";
import type { AccountConfig, AppConfig } from "../config/types.js";
import { AccountConnection } from "./account-connection.js";
import type { AccountConnectionStatus } from "./account-connection.js";

export class ConnectionManager {
  private readonly connections: Map<string, AccountConnection>;
  private readonly configs: Map<string, AccountConfig>;

  constructor(config: AppConfig) {
    this.connections = new Map();
    this.configs = new Map();
    for (const account of config.accounts) {
      this.connections.set(account.name, new AccountConnection(account.name, account));
      this.configs.set(account.name, account);
    }
  }

  /**
   * Start all account connections concurrently. Individual account failures are
   * caught and logged — connectAll() itself resolves successfully regardless.
   */
  async connectAll(): Promise<void> {
    const entries = Array.from(this.connections.entries());
    const results = await Promise.allSettled(entries.map(([, connection]) => connection.connect()));

    let connected = 0;
    let failed = 0;
    for (const result of results) {
      if (result.status === "fulfilled") {
        connected++;
      } else {
        failed++;
      }
    }

    logger.info(
      `ConnectionManager: connectAll complete — ${connected} connected, ${failed} failed`
    );
  }

  /**
   * Returns the live ImapFlow client for the named account, or a structured
   * error object if the account is unavailable or unknown.
   * Callers check `'error' in result` to detect failure.
   */
  getClient(accountId: string): ImapFlow | { error: string } {
    const connection = this.connections.get(accountId);
    if (!connection) {
      return { error: `account "${accountId}" is not configured` };
    }

    const status = connection.getStatus();
    switch (status.kind) {
      case "connected":
        return status.client;
      case "reconnecting":
        return {
          error: `account "${accountId}" is unavailable (reconnecting, attempt ${status.attempt})`,
        };
      case "suspended":
        // D-01 / Plan 12-04: `failed` is gone; `suspended` is the fatal terminal state.
        // `status.reason` is a stock string from humanReason() — never raw err.message
        // (T-12-09 / V5 ASVS — credentials safety contract).
        return { error: `account "${accountId}" is suspended: ${status.reason}` };
      case "connecting":
        return { error: `account "${accountId}" is connecting` };
    }
  }

  /**
   * Returns the connection status for a named account, or a structured error
   * if the account is unknown. Used by Phase 3 list_accounts tool.
   */
  getStatus(accountId: string): AccountConnectionStatus | { error: string } {
    const connection = this.connections.get(accountId);
    if (!connection) {
      return { error: `account "${accountId}" is not configured` };
    }
    return connection.getStatus();
  }

  /**
   * Phase 13 (HEALTH-02 / HEALTH-03): delegating health accessors. Unknown
   * accounts return null (not { error }) because health fields are
   * Date | null / string | null by design — the tool layer treats null as
   * "no value" uniformly. SECURITY: getLastError exposes the raw err.message;
   * consumers (Plan 13-02 handleListAccounts) must sanitize for the
   * reconnecting branch per T-12-09 / V5 ASVS.
   */
  getLastConnectedAt(accountId: string): Date | null {
    return this.connections.get(accountId)?.getConnectedAt() ?? null;
  }

  getLastError(accountId: string): string | null {
    return this.connections.get(accountId)?.getLastError() ?? null;
  }

  /** Stock (credential-safe) description of the last error — safe to surface. */
  getLastErrorReason(accountId: string): string | null {
    return this.connections.get(accountId)?.getLastErrorReason() ?? null;
  }

  /** Drop a connection believed dead; the normal reconnect loop takes over. */
  kick(accountId: string, reason: string): void {
    this.connections.get(accountId)?.kick(reason);
  }

  /** Manual reconnect from any state. See AccountConnection.forceReconnect. */
  async reconnect(accountId: string): Promise<AccountConnectionStatus | { error: string }> {
    const connection = this.connections.get(accountId);
    if (!connection) {
      return { error: `account "${accountId}" is not configured` };
    }
    return connection.forceReconnect();
  }

  getLastErrorAt(accountId: string): Date | null {
    return this.connections.get(accountId)?.getLastErrorAt() ?? null;
  }

  /**
   * Returns the names of all configured accounts (regardless of connection state).
   * Used by the list_accounts tool to enumerate accounts.
   */
  getAccountIds(): string[] {
    return Array.from(this.connections.keys());
  }

  /**
   * Returns the AccountConfig for the named account, or undefined if the
   * account is not configured. Used by list_accounts to read display_name and email.
   */
  getConfig(accountId: string): AccountConfig | undefined {
    return this.configs.get(accountId);
  }

  /**
   * Gracefully closes all connections. Uses Promise.allSettled so one
   * failed logout does not prevent others from closing.
   */
  async closeAll(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.connections.values()).map((c) => c.gracefulClose())
    );

    const succeeded = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.filter((r) => r.status === "rejected").length;
    logger.info(`ConnectionManager: closeAll complete — ${succeeded} closed, ${failed} errors`);
  }
}
