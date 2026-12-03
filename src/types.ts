/**
 * A reference to a specific message in a specific account.
 * Always use this type — never pass bare UIDs.
 * account_id matches the `name` field in config.
 */
export interface MessageRef {
  account_id: string;
  uid: number;
}

/**
 * A reference to a named account.
 * account_id matches the `name` field in config.
 */
export interface AccountRef {
  account_id: string;
}

// --- Phase 3 response types ---

/**
 * A mailbox folder entry returned by list_folders.
 */
export interface FolderEntry {
  name: string;
  total: number;
  unread: number;
  special_use: "Inbox" | "Sent" | "Trash" | "Spam" | "Drafts" | null;
}

/**
 * A message header entry returned by list_messages (no body fields).
 */
export interface MessageHeader {
  uid: number;
  from: string;
  subject: string;
  date: string;
  unread: boolean;
  to: string[];
  cc: string[];
  keywords?: string[]; // Custom IMAP keywords set on the message
}

/**
 * A search result item — extends MessageHeader with folder context.
 */
export interface SearchResultItem extends MessageHeader {
  folder: string;
}

/**
 * Metadata about a single email attachment part.
 */
export interface AttachmentMeta {
  part_id: string;
  filename: string;
  size: number;
  mime_type: string;
}

/**
 * Full message body returned by read_message.
 */
/**
 * A hyperlink from a message's text/html part. `url` is the href verbatim —
 * never followed, resolved, or unwrapped from tracking redirects.
 */
export interface LinkRef {
  text: string;
  url: string;
}

export interface MessageBody {
  uid: number;
  from: string;
  subject: string;
  date: string;
  body: string;
  /** Links of the text/html part, deduplicated, in document order. [] when there is no HTML part. */
  links: LinkRef[];
  /** True only when format is "full" and the raw source was cut at the size cap. */
  source_truncated?: true;
  attachments: AttachmentMeta[];
  keywords: string[]; // Custom IMAP keywords set on the message (e.g. ClaudeProcessed)
}

/**
 * Downloaded attachment content returned by download_attachment.
 * content is base64-encoded binary data.
 */
export interface AttachmentDownload {
  filename: string;
  mime_type: string;
  size: number;
  content: string;
}

/**
 * download_attachment result when `save_path` is given: the decoded bytes are
 * on disk at `saved_to` and are NOT returned inline. `size` is bytes written.
 */
export interface AttachmentSaved {
  filename: string;
  mime_type: string;
  size: number;
  saved_to: string;
}

/**
 * Structured tool result matching the MCP SDK CallToolResult shape.
 * Used throughout Phase 2 and Phase 3 handlers.
 */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

// --- Phase 4 multi-account types ---

/**
 * A message header enriched with its source account.
 * Returned in multi-account list_messages results.
 */
export interface MultiAccountMessageHeader extends MessageHeader {
  account: string;
}

/**
 * A search result item enriched with its source account.
 * Returned in multi-account search_messages results.
 */
export interface MultiAccountSearchResultItem extends SearchResultItem {
  account: string;
}

/**
 * A folder entry enriched with its source account.
 * Returned in multi-account list_folders results.
 */
export interface MultiAccountFolderEntry extends FolderEntry {
  account: string;
}

/**
 * Wrapper returned by multi-account tool calls (when account param is omitted).
 * errors is omitted when empty — callers check `if (response.errors)`.
 */
export interface MultiAccountResult<T> {
  results: T[];
  errors?: Record<string, string>;
}

/**
 * Phase 13 (D-08 / D-09 / D-10): per-account cache freshness for get_new_mail.
 * `last_polled_at`: ISO 8601 string of the last successful poll for the account,
 *   or null when the account has never been polled.
 * `cache_age_seconds`: server-computed `Math.floor((Date.now() - lastPolledAt) / 1000)`,
 *   or null when last_polled_at is null. Avoids client/agent clock-skew.
 */
export interface AccountFreshness {
  last_polled_at: string | null;
  cache_age_seconds: number | null;
  /** "cold" until this account's first successful poll — its results are absent, not empty. */
  cache_state: "cold" | "warm";
  /**
   * True when the last successful poll is older than 3× the poll interval (or
   * the account has never been polled and the poller has been up that long).
   * Cached results for a stale account may be missing recent mail — fall back
   * to search_messages.
   */
  stale: boolean;
  /** Stock description of why polling is failing/stale, or null when healthy. */
  poller_error: string | null;
}

/**
 * Phase 13 (D-08): get_new_mail return shape. Extends MultiAccountResult with
 * a REQUIRED freshness map keyed by account_id. `freshness` is always present
 * (even when empty) so agents handle a single shape — never an absent key.
 */
export interface GetNewMailResult extends MultiAccountResult<MultiAccountMessageHeader> {
  freshness: Record<string, AccountFreshness>;
  /**
   * "cold" when ANY account in scope has never been polled — `results` is
   * incomplete and an empty array does NOT mean "no new mail". Always present.
   */
  cache_state: "cold" | "warm";
  /** True when ANY account in scope is stale. Always present. */
  stale: boolean;
}
