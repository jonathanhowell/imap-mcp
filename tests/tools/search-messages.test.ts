import { describe, it, expect, vi } from "vitest";
import { handleSearchMessages } from "../../src/tools/search-messages.js";
import type { ConnectionManager } from "../../src/connections/index.js";
import type { ImapFlow } from "imapflow";
import type { MultiAccountResult, MultiAccountSearchResultItem } from "../../src/types.js";

/** Build a minimal mock ImapFlow client for search tests */
function makeMockClient(overrides: Partial<Record<string, unknown>> = {}): ImapFlow {
  const defaultMessages = [
    {
      uid: 1,
      envelope: {
        from: [{ address: "alice@example.com" }],
        subject: "Invoice #001",
        date: new Date("2024-03-01T10:00:00Z"),
        to: [],
        cc: [],
      },
      flags: new Set<string>(),
      internalDate: new Date("2024-03-01T10:00:00Z"),
    },
  ];

  const mockSearch = vi.fn().mockResolvedValue([1]);
  const mockFetchAll = vi.fn().mockResolvedValue(defaultMessages);
  const mockLock = { release: vi.fn() };
  const mockGetMailboxLock = vi.fn().mockResolvedValue(mockLock);
  const mockList = vi.fn().mockResolvedValue([{ path: "INBOX" }, { path: "Sent" }]);

  return {
    search: mockSearch,
    fetchAll: mockFetchAll,
    getMailboxLock: mockGetMailboxLock,
    list: mockList,
    ...overrides,
  } as unknown as ImapFlow;
}

/** Build a mock ConnectionManager that returns the given client */
function makeManager(client: ImapFlow): ConnectionManager {
  return {
    getClient: vi.fn().mockReturnValue(client),
    getAccountIds: vi.fn().mockReturnValue([]),
  } as unknown as ConnectionManager;
}

/** Build a mock ConnectionManager that returns an error */
function makeErrorManager(message = "account unavailable"): ConnectionManager {
  return {
    getClient: vi.fn().mockReturnValue({ error: message }),
    getAccountIds: vi.fn().mockReturnValue([]),
  } as unknown as ConnectionManager;
}

/**
 * Build a multi-account ConnectionManager.
 * clientMap: { accountId -> ImapFlow | null } where null means getClient returns an error.
 */
function makeMultiManager(clientMap: Record<string, ImapFlow | null>): ConnectionManager {
  const accountIds = Object.keys(clientMap);
  return {
    getAccountIds: vi.fn().mockReturnValue(accountIds),
    getClient: vi.fn().mockImplementation((id: string) => {
      const c = clientMap[id];
      return c === null ? { error: `${id} unavailable` } : c;
    }),
  } as unknown as ConnectionManager;
}

describe("search_messages", () => {
  it("SRCH-01: from param is passed to IMAP search", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", from: "alice@example.com" }, manager);

    expect(client.search).toHaveBeenCalledWith(
      expect.objectContaining({ from: "alice@example.com" }),
      { uid: true }
    );
  });

  it("SRCH-02: subject param is passed to IMAP search", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", subject: "invoice" }, manager);

    expect(client.search).toHaveBeenCalledWith(expect.objectContaining({ subject: "invoice" }), {
      uid: true,
    });
  });

  it("SRCH-03: since param is converted to Date object in search criteria", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", since: "2024-01-01" }, manager);

    const searchCall = (client.search as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(searchCall.since).toBeInstanceOf(Date);
    expect(searchCall.since.getFullYear()).toBe(2024);
  });

  it("SRCH-03: before param is converted to Date object in search criteria", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", before: "2024-12-31" }, manager);

    const searchCall = (client.search as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(searchCall.before).toBeInstanceOf(Date);
  });

  it("SRCH-04: unread=true maps to seen: false in search criteria", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", unread: true }, manager);

    expect(client.search).toHaveBeenCalledWith(expect.objectContaining({ seen: false }), {
      uid: true,
    });
  });

  it("SRCH-04: unread=false maps to seen: true in search criteria", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal", unread: false }, manager);

    expect(client.search).toHaveBeenCalledWith(expect.objectContaining({ seen: true }), {
      uid: true,
    });
  });

  it("defaults folder to INBOX when folder param omitted", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    await handleSearchMessages({ account: "personal" }, manager);

    expect(client.getMailboxLock).toHaveBeenCalledWith("INBOX", { readOnly: true });
  });

  it("caps results at max_results (default 50)", async () => {
    // Mock 100 UIDs returned from search, but max_results=5
    const manyUids = Array.from({ length: 100 }, (_, i) => i + 1);
    const manyMessages = Array.from({ length: 5 }, (_, i) => ({
      uid: i + 1,
      envelope: {
        from: [{ address: `user${i}@example.com` }],
        subject: `Message ${i}`,
        date: new Date("2024-01-01"),
        to: [],
        cc: [],
      },
      flags: new Set<string>(),
      internalDate: new Date("2024-01-01"),
    }));

    const client = makeMockClient({
      search: vi.fn().mockResolvedValue(manyUids),
      fetchAll: vi.fn().mockResolvedValue(manyMessages),
    });
    const manager = makeManager(client);

    const result = await handleSearchMessages({ account: "personal", max_results: 5 }, manager);

    const parsed = JSON.parse(result.content[0].text) as unknown[];
    expect(parsed).toHaveLength(5);

    // fetchAll should have been called with only 5 UIDs
    const fetchAllCall = (client.fetchAll as ReturnType<typeof vi.fn>).mock.calls[0][0] as number[];
    expect(fetchAllCall).toHaveLength(5);
  });

  it("each result includes folder field", async () => {
    const client = makeMockClient();
    const manager = makeManager(client);

    const result = await handleSearchMessages({ account: "personal", folder: "INBOX" }, manager);
    const parsed = JSON.parse(result.content[0].text) as Array<{ folder: string }>;

    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty("folder", "INBOX");
  });

  it("returns error ToolResult when account unavailable", async () => {
    const manager = makeErrorManager("account unavailable");

    const result = await handleSearchMessages({ account: "missing" }, manager);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("account unavailable");
  });

  describe("200-result hard cap", () => {
    it("single-account: max_results=300 clamps to at most 200 results", async () => {
      // 300 UIDs, each returning a message — cap should fire at 200
      const manyUids = Array.from({ length: 300 }, (_, i) => i + 1);
      const manyMessages = Array.from({ length: 300 }, (_, i) => ({
        uid: i + 1,
        envelope: {
          from: [{ address: `user${i}@example.com` }],
          subject: `Message ${i}`,
          date: new Date("2024-01-01"),
          to: [],
          cc: [],
        },
        flags: new Set<string>(),
        internalDate: new Date("2024-01-01"),
      }));

      const client = makeMockClient({
        search: vi.fn().mockResolvedValue(manyUids),
        fetchAll: vi
          .fn()
          .mockImplementation((pageUids: number[]) =>
            Promise.resolve(manyMessages.filter((m) => pageUids.includes(m.uid)))
          ),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages({ account: "personal", max_results: 300 }, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as unknown[];
      expect(parsed.length).toBeLessThanOrEqual(200);
    });

    it("single-account: max_results=10 (below cap) returns at most 10 results — cap does not lower", async () => {
      const manyUids = Array.from({ length: 300 }, (_, i) => i + 1);
      const tenMessages = Array.from({ length: 10 }, (_, i) => ({
        uid: i + 1,
        envelope: {
          from: [{ address: `user${i}@example.com` }],
          subject: `Message ${i}`,
          date: new Date("2024-01-01"),
          to: [],
          cc: [],
        },
        flags: new Set<string>(),
        internalDate: new Date("2024-01-01"),
      }));

      const client = makeMockClient({
        search: vi.fn().mockResolvedValue(manyUids),
        fetchAll: vi.fn().mockResolvedValue(tenMessages),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages({ account: "personal", max_results: 10 }, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as unknown[];
      expect(parsed).toHaveLength(10);
    });

    it("multi-account: max_results=300 clamps merged results to at most 200", async () => {
      // Two accounts each returning 200 messages → merged cap should still be 200
      const makeCapClient = (count: number) => {
        const uids = Array.from({ length: count }, (_, i) => i + 1);
        const msgs = uids.map((uid) => ({
          uid,
          envelope: {
            from: [{ address: `user${uid}@example.com` }],
            subject: `Message ${uid}`,
            date: new Date("2024-01-01"),
            to: [],
            cc: [],
          },
          flags: new Set<string>(),
          internalDate: new Date("2024-01-01"),
        }));
        return makeMockClient({
          search: vi.fn().mockResolvedValue(uids),
          fetchAll: vi
            .fn()
            .mockImplementation((pageUids: number[]) =>
              Promise.resolve(msgs.filter((m) => pageUids.includes(m.uid)))
            ),
        });
      };

      const manager = makeMultiManager({
        acct_a: makeCapClient(200),
        acct_b: makeCapClient(200),
      });

      const result = await handleSearchMessages({ max_results: 300 }, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(
        result.content[0].text
      ) as MultiAccountResult<MultiAccountSearchResultItem>;
      expect(parsed.results.length).toBeLessThanOrEqual(200);
    });
  });

  describe("multi-account (account omitted)", () => {
    it("SRCH-MA-01: two accounts succeed → merged array with account field, sorted newest-first", async () => {
      const clientA = makeMockClient({
        search: vi.fn().mockResolvedValue([1]),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 1,
            envelope: {
              from: [{ address: "alice@example.com" }],
              subject: "Older message",
              date: new Date("2024-01-01T09:00:00Z"),
              to: [],
              cc: [],
            },
            flags: new Set<string>(),
            internalDate: new Date("2024-01-01T09:00:00Z"),
          },
        ]),
      });
      const clientB = makeMockClient({
        search: vi.fn().mockResolvedValue([2]),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 2,
            envelope: {
              from: [{ address: "bob@example.com" }],
              subject: "Newer message",
              date: new Date("2024-06-15T12:00:00Z"),
              to: [],
              cc: [],
            },
            flags: new Set<string>(),
            internalDate: new Date("2024-06-15T12:00:00Z"),
          },
        ]),
      });

      const manager = makeMultiManager({ acct_a: clientA, acct_b: clientB });
      // account omitted → multi-account mode
      const result = await handleSearchMessages({}, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(
        result.content[0].text
      ) as MultiAccountResult<MultiAccountSearchResultItem>;
      expect(parsed).toHaveProperty("results");
      expect(parsed.results).toHaveLength(2);
      // sorted newest-first
      expect(parsed.results[0].subject).toBe("Newer message");
      expect(parsed.results[1].subject).toBe("Older message");
      // account field present
      expect(parsed.results[0]).toHaveProperty("account", "acct_b");
      expect(parsed.results[1]).toHaveProperty("account", "acct_a");
      // no errors key
      expect(parsed.errors).toBeUndefined();
    });

    it("SRCH-MA-02: one account fails → partial result with errors key, isError: false", async () => {
      const clientA = makeMockClient({
        search: vi.fn().mockResolvedValue([1]),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 1,
            envelope: {
              from: [{ address: "alice@example.com" }],
              subject: "Good message",
              date: new Date("2024-03-01T10:00:00Z"),
              to: [],
              cc: [],
            },
            flags: new Set<string>(),
            internalDate: new Date("2024-03-01T10:00:00Z"),
          },
        ]),
      });

      const manager = makeMultiManager({ acct_ok: clientA, acct_bad: null });
      const result = await handleSearchMessages({}, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(
        result.content[0].text
      ) as MultiAccountResult<MultiAccountSearchResultItem>;
      expect(parsed.results).toHaveLength(1);
      expect(parsed.results[0]).toHaveProperty("account", "acct_ok");
      expect(parsed.errors).toBeDefined();
      expect(parsed.errors).toHaveProperty("acct_bad");
    });

    it("SRCH-MA-03: all accounts fail → isError: true", async () => {
      const manager = makeMultiManager({ acct1: null, acct2: null });
      const result = await handleSearchMessages({}, manager);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("All accounts failed");
    });

    it("SRCH-MA-04: single-account path unchanged when account provided", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      const result = await handleSearchMessages({ account: "personal" }, manager);

      // Single-account path returns flat array, not wrapped
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as unknown[];
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBeGreaterThan(0);
    });
  });

  describe("SRCH-05: body parameter for body text search", () => {
    it("single-account: body param is passed as criteria.body to IMAP search", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      await handleSearchMessages({ account: "personal", body: "invoice" }, manager);

      expect(client.search).toHaveBeenCalledWith(expect.objectContaining({ body: "invoice" }), {
        uid: true,
      });
    });

    it("single-account: omitting body does not include body key in criteria", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      await handleSearchMessages({ account: "personal", from: "alice@example.com" }, manager);

      const searchCall = (client.search as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(searchCall).not.toHaveProperty("body");
    });

    it("multi-account: body param threads through fan-out to each account's client.search", async () => {
      const clientA = makeMockClient();
      const clientB = makeMockClient();
      const manager = makeMultiManager({ acct_a: clientA, acct_b: clientB });

      await handleSearchMessages({ body: "report" }, manager);

      expect(clientA.search).toHaveBeenCalledWith(expect.objectContaining({ body: "report" }), {
        uid: true,
      });
      expect(clientB.search).toHaveBeenCalledWith(expect.objectContaining({ body: "report" }), {
        uid: true,
      });
    });
  });

  describe("exclude_keywords filtering (KFLAG-02)", () => {
    it("never sends unKeyword to the server (iCloud ignores custom keywords in SEARCH)", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      const result = await handleSearchMessages(
        { account: "test", exclude_keywords: ["ClaudeProcessed"] },
        manager
      );

      const mockSearch = client.search as ReturnType<typeof vi.fn>;
      const searchCriteria = mockSearch.mock.calls[0][0] as Record<string, unknown>;
      expect(searchCriteria).not.toHaveProperty("unKeyword");
      expect(result.isError).toBe(false);
    });

    it("does not include unKeyword in criteria when exclude_keywords is omitted", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      await handleSearchMessages({ account: "test" }, manager);

      const mockSearch = client.search as ReturnType<typeof vi.fn>;
      const searchCriteria = mockSearch.mock.calls[0][0] as Record<string, unknown>;
      expect(searchCriteria).not.toHaveProperty("unKeyword");
    });

    it("excludes flagged messages when the server returns every UID (iCloud behavior)", async () => {
      const mockMessages = [
        {
          uid: 1,
          envelope: { from: [{ address: "a@b.com" }], subject: "Done", to: [], cc: [] },
          flags: new Set<string>(["\\Seen", "AgentProcessed"]),
          internalDate: new Date("2024-01-01"),
        },
        {
          uid: 2,
          envelope: { from: [{ address: "b@c.com" }], subject: "New", to: [], cc: [] },
          flags: new Set<string>(["\\Seen"]),
          internalDate: new Date("2024-01-02"),
        },
      ];
      const client = makeMockClient({
        search: vi.fn().mockResolvedValue([1, 2]),
        fetchAll: vi
          .fn()
          .mockImplementation((uids: number[]) =>
            Promise.resolve(mockMessages.filter((m) => uids.includes(m.uid)))
          ),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages(
        { account: "test", exclude_keywords: ["agentprocessed"] },
        manager
      );

      const parsed = JSON.parse(result.content[0].text) as Array<{ uid: number }>;
      expect(parsed.map((m) => m.uid)).toEqual([2]);
    });

    it("post-filters additional exclude_keywords beyond the first", async () => {
      // Client-side filter should remove uid 2 (ClaudeReplied), leaving only uid 3
      const mockMessages = [
        {
          uid: 2,
          envelope: { from: [{ address: "b@c.com" }], subject: "Replied", to: [], cc: [] },
          flags: new Set<string>(["ClaudeReplied"]),
          internalDate: new Date("2024-01-02"),
        },
        {
          uid: 3,
          envelope: { from: [{ address: "c@d.com" }], subject: "Clean", to: [], cc: [] },
          flags: new Set<string>(),
          internalDate: new Date("2024-01-03"),
        },
      ];
      const client = makeMockClient({
        search: vi.fn().mockResolvedValue([2, 3]),
        fetchAll: vi
          .fn()
          .mockImplementation((uids: number[]) =>
            Promise.resolve(mockMessages.filter((m) => uids.includes(m.uid)))
          ),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages(
        { account: "test", exclude_keywords: ["ClaudeProcessed", "ClaudeReplied"] },
        manager
      );

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as Array<{ uid: number }>;
      const uids = parsed.map((m) => m.uid);
      expect(uids).not.toContain(2);
      expect(uids).toContain(3);
    });
  });

  describe("include_keywords filtering (KFLAG-02)", () => {
    it("never sends keyword or or to the server", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      await handleSearchMessages(
        { account: "test", include_keywords: ["ClaudeNeedsFollowup", "ClaudeDeferred"] },
        manager
      );

      const mockSearch = client.search as ReturnType<typeof vi.fn>;
      const searchCriteria = mockSearch.mock.calls[0][0] as Record<string, unknown>;
      expect(searchCriteria).not.toHaveProperty("keyword");
      expect(searchCriteria).not.toHaveProperty("or");
    });

    it("applies max_results after keyword filtering, not before", async () => {
      // 100 messages; only the last 3 carry the keyword. Paging first would return [].
      const all = Array.from({ length: 100 }, (_, i) => ({
        uid: i + 1,
        envelope: { from: [{ address: "a@b.com" }], subject: `m${i + 1}`, to: [], cc: [] },
        flags: new Set<string>(i >= 97 ? ["AgentProcessed"] : []),
        internalDate: new Date("2024-01-01"),
      }));
      const client = makeMockClient({
        search: vi.fn().mockResolvedValue(all.map((m) => m.uid)),
        fetchAll: vi
          .fn()
          .mockImplementation((uids: number[]) =>
            Promise.resolve(all.filter((m) => uids.includes(m.uid)))
          ),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages(
        { account: "test", include_keywords: ["AgentProcessed"], max_results: 2 },
        manager
      );

      const parsed = JSON.parse(result.content[0].text) as Array<{ uid: number }>;
      expect(parsed.map((m) => m.uid)).toEqual([98, 99]);
    });

    it("does not include keyword or or in criteria when include_keywords is omitted", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      await handleSearchMessages({ account: "test" }, manager);

      const mockSearch = client.search as ReturnType<typeof vi.fn>;
      const searchCriteria = mockSearch.mock.calls[0][0] as Record<string, unknown>;
      expect(searchCriteria).not.toHaveProperty("keyword");
      expect(searchCriteria).not.toHaveProperty("or");
    });

    it("post-filters results to only messages matching at least one include keyword (in-memory gate)", async () => {
      // Keyword filtering is client-side only
      const mockMessages = [
        {
          uid: 1,
          envelope: { from: [{ address: "a@b.com" }], subject: "Tagged followup", to: [], cc: [] },
          flags: new Set<string>(["ClaudeNeedsFollowup"]),
          internalDate: new Date("2024-01-01"),
        },
        {
          uid: 2,
          envelope: { from: [{ address: "b@c.com" }], subject: "Tagged deferred", to: [], cc: [] },
          flags: new Set<string>(["ClaudeDeferred"]),
          internalDate: new Date("2024-01-02"),
        },
        {
          uid: 3,
          envelope: { from: [{ address: "c@d.com" }], subject: "No keyword", to: [], cc: [] },
          flags: new Set<string>(),
          internalDate: new Date("2024-01-03"),
        },
      ];
      const client = makeMockClient({
        search: vi.fn().mockResolvedValue([1, 2, 3]),
        fetchAll: vi
          .fn()
          .mockImplementation((uids: number[]) =>
            Promise.resolve(mockMessages.filter((m) => uids.includes(m.uid)))
          ),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages(
        { account: "test", include_keywords: ["ClaudeNeedsFollowup", "ClaudeDeferred"] },
        manager
      );

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as Array<{ uid: number }>;
      const uids = parsed.map((m) => m.uid);
      expect(uids).toContain(1);
      expect(uids).toContain(2);
      expect(uids).not.toContain(3);
    });
  });

  describe("HDR-02: to and cc fields on search_messages response", () => {
    it("message with recipients: to and cc arrays contain formatted strings", async () => {
      const client = makeMockClient({
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 1,
            envelope: {
              from: [{ address: "alice@example.com", name: "Alice Smith" }],
              subject: "Test",
              to: [{ address: "bob@example.com", name: "Bob Jones" }],
              cc: [{ address: "carol@example.com" }],
            },
            flags: new Set<string>(),
            internalDate: new Date("2024-03-01T10:00:00Z"),
          },
        ]),
      });
      const manager = makeManager(client);

      const result = await handleSearchMessages({ account: "personal" }, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as Array<{
        to: string[];
        cc: string[];
        from: string;
      }>;
      expect(parsed[0].to).toEqual(["Bob Jones <bob@example.com>"]);
      expect(parsed[0].cc).toEqual(["carol@example.com"]);
      expect(parsed[0].from).toBe("Alice Smith <alice@example.com>");
    });

    it("message with no recipients: to and cc are empty arrays, not absent", async () => {
      const client = makeMockClient();
      const manager = makeManager(client);

      const result = await handleSearchMessages({ account: "personal" }, manager);

      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as Array<{ to: unknown; cc: unknown }>;
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed[0]).toHaveProperty("to");
      expect(parsed[0]).toHaveProperty("cc");
      expect(parsed[0].to).toEqual([]);
      expect(parsed[0].cc).toEqual([]);
    });
  });
});
