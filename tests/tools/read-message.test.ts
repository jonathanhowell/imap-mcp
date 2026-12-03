import { Readable } from "stream";
import { describe, it, expect, vi } from "vitest";
import { handleReadMessage } from "../../src/tools/read-message.js";
import type { ConnectionManager } from "../../src/connections/index.js";

// Shared mock lock factory
function makeMockLock() {
  return { release: vi.fn() };
}

// Minimal mock envelope
function makeEnvelope(from: string, subject: string, date: Date) {
  return {
    from: [{ address: from }],
    subject,
    date,
  };
}

// Simple single-part text/plain body structure (imapflow sets type as full content-type string)
const plainTextBodyStructure = {
  type: "text/plain",
  size: 50,
};

// Create a mock download response — content is a Readable stream of decoded bytes
function makeDownloadResponse(text: string) {
  return { content: Readable.from([Buffer.from(text, "utf-8")]) };
}

// Helper to build a mock ConnectionManager with both fetchOne and download mocked
function makeMockManager(clientOverrides: Record<string, unknown> = {}): ConnectionManager {
  const client = {
    getMailboxLock: vi.fn().mockResolvedValue(makeMockLock()),
    fetchOne: vi.fn(),
    download: vi.fn(),
    ...clientOverrides,
  };
  return {
    getClient: vi.fn().mockReturnValue(client),
  } as unknown as ConnectionManager;
}

describe("read_message", () => {
  it("READ-01: format=clean returns plain text body", async () => {
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: plainTextBodyStructure,
      envelope: makeEnvelope("test@example.com", "Test Subject", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse("Hello plain text"));

    const result = await handleReadMessage({ account: "test", uid: 42, format: "clean" }, manager);
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.body).toBe("Hello plain text");
    expect(body.uid).toBe(42);
    expect(body.from).toBe("test@example.com");
    expect(body.subject).toBe("Test Subject");
    expect(Array.isArray(body.attachments)).toBe(true);
  });

  it("READ-01: format=clean falls back to HTML-stripped body when no text/plain part", async () => {
    const htmlBodyStructure = { type: "text/html", size: 100 };
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: htmlBodyStructure,
      envelope: makeEnvelope("test@example.com", "HTML Message", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse("<p>Hello <b>HTML</b></p>"));

    const result = await handleReadMessage({ account: "test", uid: 43, format: "clean" }, manager);
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.body).toContain("Hello");
    expect(body.body).toContain("HTML");
    expect(body.body).not.toContain("<p>");
  });

  it("READ-02: format=truncated returns at most max_chars characters", async () => {
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: plainTextBodyStructure,
      envelope: makeEnvelope("test@example.com", "Long Message", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse("x".repeat(5000)));

    const result = await handleReadMessage(
      { account: "test", uid: 44, format: "truncated", max_chars: 100 },
      manager
    );
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.body.length).toBe(100);
  });

  it("READ-02: format=truncated defaults to 2000 chars when max_chars omitted", async () => {
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: plainTextBodyStructure,
      envelope: makeEnvelope("test@example.com", "Long Default", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse("y".repeat(5000)));

    const result = await handleReadMessage(
      { account: "test", uid: 45, format: "truncated" },
      manager
    );
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.body.length).toBe(2000);
  });

  it("default format is clean when format parameter omitted", async () => {
    const textWithQuote = [
      "Hello there.",
      "",
      "On Mon Jan 1 2024, Sender wrote:",
      "> Original message here",
    ].join("\n");
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: plainTextBodyStructure,
      envelope: makeEnvelope("sender@example.com", "Re: Test", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse(textWithQuote));

    // No format specified — should default to 'clean'
    const result = await handleReadMessage({ account: "test", uid: 46 }, manager);
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.body).toContain("Hello there.");
  });

  it("response always includes attachments array", async () => {
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce({
      bodyStructure: plainTextBodyStructure,
      envelope: makeEnvelope("a@b.com", "Subject", new Date("2024-01-01")),
      flags: new Set(),
    });
    client.download.mockResolvedValueOnce(makeDownloadResponse("Simple message"));

    const result = await handleReadMessage({ account: "test", uid: 47, format: "full" }, manager);
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(Array.isArray(body.attachments)).toBe(true);
  });

  it("returns error ToolResult when message not found", async () => {
    const manager = makeMockManager();
    const client = (manager.getClient as ReturnType<typeof vi.fn>)();
    client.fetchOne.mockResolvedValueOnce(null);

    const result = await handleReadMessage({ account: "test", uid: 999, format: "full" }, manager);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("returns error ToolResult when account unavailable", async () => {
    const manager = {
      getClient: vi.fn().mockReturnValue({ error: "account not found" }),
    } as unknown as ConnectionManager;

    const result = await handleReadMessage(
      { account: "nonexistent", uid: 1, format: "full" },
      manager
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("account not found");
  });

  describe("links + raw source", () => {
    const alternative = {
      type: "multipart/alternative",
      childNodes: [
        { type: "text/plain", part: "1", size: 50 },
        { type: "text/html", part: "2", size: 200 },
      ],
    };
    const html =
      '<p>Check repair progress online by <a href="https://track.example.com/r?u=abc&amp;id=7">clicking here</a>.</p>';

    function setup(structure: unknown, parts: Record<string, string>, source?: Buffer) {
      const manager = makeMockManager();
      const client = (manager.getClient as ReturnType<typeof vi.fn>)();
      client.fetchOne.mockImplementation((_uid: string, query: { source?: unknown }) =>
        Promise.resolve(
          query.source
            ? { source }
            : {
                bodyStructure: structure,
                envelope: makeEnvelope("test@example.com", "Repair", new Date("2024-01-01")),
                flags: new Set(),
              }
        )
      );
      client.download.mockImplementation((_uid: string, part: string) =>
        Promise.resolve(makeDownloadResponse(parts[part]))
      );
      return { manager, client };
    }

    it("returns links from the HTML part even when the body shown is the text/plain alternative", async () => {
      const { manager } = setup(alternative, {
        "1": "Check repair progress online by clicking here.",
        "2": html,
      });
      const result = await handleReadMessage({ account: "test", uid: 1 }, manager);
      const body = JSON.parse(result.content[0].text);
      expect(body.body).toBe("Check repair progress online by clicking here.");
      expect(body.links).toEqual([
        { text: "clicking here", url: "https://track.example.com/r?u=abc&id=7" },
      ]);
    });

    it("links is [] for a message with no HTML part", async () => {
      const { manager } = setup(plainTextBodyStructure, { "1": "see https://example.com" });
      const result = await handleReadMessage({ account: "test", uid: 1 }, manager);
      expect(JSON.parse(result.content[0].text).links).toEqual([]);
    });

    it("format=full returns the raw source (headers + undecoded parts), not the decoded text", async () => {
      const raw =
        "From: a@example.com\r\nSubject: Repair\r\nContent-Transfer-Encoding: base64\r\n\r\nSGVsbG8=\r\n";
      const { manager, client } = setup(alternative, { "1": "Hello", "2": html }, Buffer.from(raw));
      const full = JSON.parse(
        (await handleReadMessage({ account: "test", uid: 1, format: "full" }, manager)).content[0]
          .text
      );
      expect(full.body).toBe(raw);
      expect(full.source_truncated).toBeUndefined();
      expect(full.links).toHaveLength(1);
      expect(client.fetchOne).toHaveBeenCalledWith(
        "1",
        expect.objectContaining({ source: expect.anything() }),
        { uid: true }
      );

      const clean = JSON.parse(
        (await handleReadMessage({ account: "test", uid: 1, format: "clean" }, manager)).content[0]
          .text
      );
      expect(clean.body).toBe("Hello");
      expect(clean.body).not.toBe(full.body);
    });

    it("format=full flags a source cut at the 1 MB cap", async () => {
      const { manager } = setup(plainTextBodyStructure, {}, Buffer.alloc(1_000_001, "a"));
      const full = JSON.parse(
        (await handleReadMessage({ account: "test", uid: 1, format: "full" }, manager)).content[0]
          .text
      );
      expect(full.source_truncated).toBe(true);
      expect(full.body.length).toBe(1_000_000);
    });
  });
});
