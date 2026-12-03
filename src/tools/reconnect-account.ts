import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectionManager } from "../connections/index.js";
import type { Poller } from "../polling/poller.js";
import type { ToolResult } from "../types.js";
import { describeAccount } from "./list-accounts.js";

export const RECONNECT_ACCOUNT_TOOL: Tool = {
  name: "reconnect_account",
  description:
    "Force an account to drop its IMAP connection and reconnect immediately. " +
    "Use when list_accounts shows an account stuck in reconnecting or suspended, " +
    "or get_new_mail reports stale: true. Returns the account's status after the first attempt " +
    "(same shape as a list_accounts entry); if that attempt fails transiently, retries continue in the background.",
  inputSchema: {
    type: "object",
    properties: {
      account: { type: "string", description: "Account name from config." },
    },
    required: ["account"],
  },
};

export async function handleReconnectAccount(
  args: { account: string },
  manager: ConnectionManager,
  poller?: Poller
): Promise<ToolResult> {
  const status = await manager.reconnect(args.account);
  if ("error" in status) {
    return { isError: true, content: [{ type: "text", text: `Error: ${status.error}` }] };
  }
  // Refresh the cache in the background — do not make the caller wait for a poll.
  if (status.kind === "connected") void poller?.pollNow(args.account);
  return {
    isError: status.kind !== "connected",
    content: [{ type: "text", text: JSON.stringify(describeAccount(manager, args.account)) }],
  };
}
