import type { ImapFlow } from "imapflow";
import type { SearchResultItem } from "../types.js";

export interface SearchParams {
  from?: string;
  subject?: string;
  since?: string;
  before?: string;
  unread?: boolean;
  body?: string;
  folder?: string;
  maxResults?: number;
  excludeKeywords?: string[];
  includeKeywords?: string[];
}

/**
 * Searches messages in the specified folder using IMAP SEARCH criteria.
 *
 * When folder is "all", every mailbox in the account is searched sequentially.
 * WARNING: folder="all" may be slow on large mailboxes — it iterates every folder
 * and issues an IMAP SEARCH command in each one.
 *
 * @param client  Live ImapFlow client
 * @param params  Search parameters; folder defaults to "INBOX", maxResults defaults to 50
 */
export async function searchMessages(
  client: ImapFlow,
  params: SearchParams
): Promise<SearchResultItem[]> {
  const {
    from,
    subject,
    since,
    before,
    unread,
    body,
    folder = "INBOX",
    maxResults = 50,
    excludeKeywords,
    includeKeywords,
  } = params;

  // Build IMAP SearchObject — only include fields that are defined
  const criteria: Record<string, unknown> = {};
  if (from !== undefined) criteria.from = from;
  if (subject !== undefined) criteria.subject = subject;
  if (since !== undefined) criteria.since = new Date(since);
  if (before !== undefined) criteria.before = new Date(before);
  if (unread === true) criteria.seen = false;
  else if (unread === false) criteria.seen = true;
  // unread=undefined → seen not included
  if (body !== undefined) criteria.body = body;
  // Keyword filters are applied client-side against fetched FLAGS, never as
  // SEARCH KEYWORD / UNKEYWORD terms. Server-side keyword search is unreliable:
  // iCloud matches nothing for custom keywords (KEYWORD -> empty, UNKEYWORD -> all),
  // and imapflow silently drops the term when the mailbox is opened read-only on
  // servers that report empty PERMANENTFLAGS for EXAMINE (e.g. Gmail).
  const lower = (list?: string[]) => (list ?? []).map((k) => k.toLowerCase());
  const include = lower(includeKeywords);
  const exclude = lower(excludeKeywords);
  const keywordFilter: KeywordFilter | undefined =
    include.length === 0 && exclude.length === 0
      ? undefined
      : (flags) => {
          const have = new Set([...flags].map((f) => f.toLowerCase()));
          if (exclude.some((k) => have.has(k))) return false;
          return include.length === 0 || include.some((k) => have.has(k));
        };

  if (folder !== "all") {
    return searchFolder(client, folder, criteria, maxResults, keywordFilter);
  }

  // Multi-folder mode: iterate all folders sequentially
  const folderList = await client.list();
  const results: SearchResultItem[] = [];

  for (const folderEntry of folderList) {
    if (results.length >= maxResults) break;
    const remaining = maxResults - results.length;
    try {
      const folderResults = await searchFolder(
        client,
        folderEntry.path,
        criteria,
        remaining,
        keywordFilter
      );
      results.push(...folderResults);
    } catch {
      // Skip folders that cannot be searched (e.g. \Noselect folders)
    }
  }

  return results;
}

type KeywordFilter = (flags: Set<string>) => boolean;

function formatAddress(entry: { name?: string; address?: string }): string {
  if (entry.name && entry.address) return `${entry.name} <${entry.address}>`;
  return entry.address ?? "";
}

async function searchFolder(
  client: ImapFlow,
  folder: string,
  criteria: Record<string, unknown>,
  maxResults: number,
  keywordFilter?: KeywordFilter
): Promise<SearchResultItem[]> {
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    let uids = (await client.search(criteria, { uid: true })) || [];
    if (keywordFilter && uids.length > 0) {
      // Filter before paging so maxResults counts only matching messages.
      const flagged = await client.fetchAll(uids, { uid: true, flags: true }, { uid: true });
      const matching = new Set(
        flagged.filter((m) => keywordFilter(m.flags ?? new Set<string>())).map((m) => m.uid)
      );
      uids = uids.filter((uid) => matching.has(uid));
    }
    const pageUids = uids.slice(0, maxResults);
    if (pageUids.length === 0) return [];
    const messages = await client.fetchAll(
      pageUids,
      { uid: true, envelope: true, flags: true, internalDate: true },
      { uid: true }
    );
    return messages.map((msg) => ({
      uid: msg.uid,
      from: formatAddress(msg.envelope?.from?.[0] ?? {}),
      subject: msg.envelope?.subject ?? "",
      date:
        msg.internalDate instanceof Date
          ? msg.internalDate.toISOString()
          : String(msg.internalDate ?? ""),
      unread: !msg.flags?.has("\\Seen"),
      folder,
      to: (msg.envelope?.to ?? [])
        .filter((e): e is { name?: string; address: string } => e.address !== undefined)
        .map(formatAddress),
      cc: (msg.envelope?.cc ?? [])
        .filter((e): e is { name?: string; address: string } => e.address !== undefined)
        .map(formatAddress),
      keywords: [...(msg.flags ?? new Set<string>())].filter((f: string) => !f.startsWith("\\")),
    }));
  } finally {
    lock.release();
  }
}
