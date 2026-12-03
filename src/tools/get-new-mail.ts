import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../types.js";
import type { Poller } from "../polling/poller.js";

export interface GetNewMailParams {
  since: string;
  account?: string;
  exclude_keywords?: string[];
}

// Upper bound on how long a call blocks waiting for an account's first poll.
const COLD_CACHE_WAIT_MS = 15_000;

export const GET_NEW_MAIL_TOOL: Tool = {
  name: "get_new_mail",
  description:
    "Query messages that have arrived since a given timestamp. " +
    "Results are served from the in-memory cache — no IMAP round-trip. " +
    "Cache is populated within seconds of server start and refreshed on the configured polling interval. " +
    'Check cache_state first: "cold" means at least one account has not been polled yet ' +
    "(see freshness[account].cache_state and errors) — results are incomplete and an empty list does NOT mean no new mail; " +
    "retry shortly or use search_messages. A call on a cold cache waits up to 15s for the first poll. " +
    "The response carries stale: true (top-level and per account under freshness) when an account's last successful poll " +
    "is older than 3x the polling interval; freshness[account].poller_error says why. " +
    "When stale, use search_messages for a live result or reconnect_account to recover.",
  inputSchema: {
    type: "object",
    properties: {
      since: {
        type: "string",
        description:
          "ISO 8601 timestamp — return messages with internalDate after this time (e.g. 2024-01-15T10:00:00Z).",
      },
      account: {
        type: "string",
        description: "Account name from config. Omit to query all accounts.",
      },
      exclude_keywords: {
        type: "array",
        items: { type: "string" },
        description:
          "Exclude messages that have any of these custom IMAP keywords set (e.g. ['ClaudeProcessed', 'ClaudeReplied']). " +
          "Filters cached results in-memory.",
      },
    },
    required: ["since"],
  },
};

/**
 * Handle the get_new_mail MCP tool call.
 *
 * Cache-only: delegates to `poller.query()` and never touches IMAP. The
 * returned shape is `GetNewMailResult` which always includes a
 * `freshness:{}` block and may include `errors:{}` per account. Cold-
 * cache, reconnecting, and suspended accounts surface as entries in
 * `errors:{}` with stable D-14 stock-string prefixes — the handler
 * returns isError: false in all such cases (D-15 partial-results
 * policy). Agents distinguish the three modes by matching on the
 * leading prefix of each errors entry.
 */
export async function handleGetNewMail(
  params: GetNewMailParams,
  poller: Poller
): Promise<ToolResult> {
  // Cold start: rather than answer from an empty cache, run (or join) the first
  // poll and wait a bounded time for it.
  await poller.warm(params.account, COLD_CACHE_WAIT_MS);
  const result = poller.query(params.since, params.account, params.exclude_keywords);
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify(result) }],
  };
}
