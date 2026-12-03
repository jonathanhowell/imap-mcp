import { describe, it, expect, vi } from "vitest";
import { handleReconnectAccount } from "../../src/tools/reconnect-account.js";
import type { ConnectionManager } from "../../src/connections/index.js";
import type { Poller } from "../../src/polling/poller.js";

function makeManager(status: Record<string, unknown>) {
  return {
    reconnect: vi.fn().mockResolvedValue(status),
    getStatus: vi.fn().mockReturnValue(status),
    getConfig: vi.fn().mockReturnValue({ username: "u@example.com" }),
    getLastConnectedAt: vi.fn().mockReturnValue(null),
    getLastErrorReason: vi.fn().mockReturnValue("DNS lookup failed"),
    getLastErrorAt: vi.fn().mockReturnValue(null),
  } as unknown as ConnectionManager;
}

describe("reconnect_account", () => {
  it("returns the connected entry and triggers a cache refresh", async () => {
    const manager = makeManager({ kind: "connected", client: {} });
    const poller = { pollNow: vi.fn().mockResolvedValue(undefined) } as unknown as Poller;
    const result = await handleReconnectAccount({ account: "a" }, manager, poller);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ account: "a", status: "connected" });
    expect(poller.pollNow).toHaveBeenCalledWith("a");
  });

  it("is an error with the stock reason when the first attempt fails", async () => {
    const manager = makeManager({
      kind: "reconnecting",
      attempt: 2,
      nextRetryAt: new Date("2026-12-03T00:00:00Z"),
      lastError: "raw",
    });
    const result = await handleReconnectAccount({ account: "a" }, manager);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: "reconnecting",
      last_error: "DNS lookup failed",
    });
  });

  it("rejects an unknown account", async () => {
    const manager = makeManager({ error: 'account "x" is not configured' });
    const result = await handleReconnectAccount({ account: "x" }, manager);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not configured");
  });
});
