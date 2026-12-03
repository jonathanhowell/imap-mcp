import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "stream";
import { handleDownloadAttachment } from "../../src/tools/download-attachment.js";
import type { ConnectionManager } from "../../src/connections/index.js";
import {
  parseBodyStructure,
  type MessageStructureObject,
} from "../../src/services/body-service.js";

// Helper to build a mock lock
function makeMockLock() {
  return { release: vi.fn() };
}

// Helper to build a mock ConnectionManager whose client.download() returns a mock stream.
// fetchOne returns a single-part BODYSTRUCTURE matching meta unless one is given.
function makeMockManager(
  downloadResult: {
    meta: { filename?: string; contentType: string; expectedSize: number };
    content: Readable;
  },
  bodyStructure?: MessageStructureObject
): ConnectionManager {
  const { meta } = downloadResult;
  const structure = bodyStructure ?? {
    part: "2",
    type: meta.contentType,
    disposition: "attachment",
    ...(meta.filename !== undefined ? { dispositionParameters: { filename: meta.filename } } : {}),
  };
  const client = {
    getMailboxLock: vi.fn().mockResolvedValue(makeMockLock()),
    fetchOne: vi.fn().mockResolvedValue({ uid: 42, bodyStructure: structure }),
    download: vi.fn().mockResolvedValue(downloadResult),
  };
  return {
    getClient: vi.fn().mockReturnValue(client),
  } as unknown as ConnectionManager;
}

describe("download_attachment", () => {
  it("READ-05: returns base64-encoded content string", async () => {
    const content = Readable.from([Buffer.from("hello world")]);
    const manager = makeMockManager({
      meta: { filename: "test.txt", contentType: "text/plain", expectedSize: 11 },
      content,
    });

    const result = await handleDownloadAttachment(
      { account: "test", uid: 42, part_id: "2" },
      manager
    );
    expect(result.isError).toBe(false);
    const data = JSON.parse(result.content[0].text);
    expect(data.content).toBe(Buffer.from("hello world").toString("base64"));
  });

  it("returns filename and mime_type from attachment metadata", async () => {
    const content = Readable.from([Buffer.from("pdf content")]);
    const manager = makeMockManager({
      meta: { filename: "report.pdf", contentType: "application/pdf", expectedSize: 100 },
      content,
    });

    const result = await handleDownloadAttachment(
      { account: "test", uid: 10, part_id: "2" },
      manager
    );
    expect(result.isError).toBe(false);
    const data = JSON.parse(result.content[0].text);
    expect(data.filename).toBe("report.pdf");
    expect(data.mime_type).toBe("application/pdf");
    expect(data.size).toBe(100);
  });

  it("returns error ToolResult when account unavailable", async () => {
    const manager = {
      getClient: vi.fn().mockReturnValue({ error: "account not found" }),
    } as unknown as ConnectionManager;

    const result = await handleDownloadAttachment(
      { account: "nonexistent", uid: 1, part_id: "2" },
      manager
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("account not found");
  });

  it("returns error ToolResult when part_id not found", async () => {
    const client = {
      getMailboxLock: vi.fn().mockResolvedValue(makeMockLock()),
      fetchOne: vi.fn().mockResolvedValue(undefined),
      download: vi.fn().mockRejectedValue(new Error("part not found")),
    };
    const manager = {
      getClient: vi.fn().mockReturnValue(client),
    } as unknown as ConnectionManager;

    const result = await handleDownloadAttachment(
      { account: "test", uid: 42, part_id: "99" },
      manager
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("part not found");
  });

  describe("ATCH-01: filename-based attachment lookup", () => {
    it("neither part_id nor filename → isError:true with validation message", async () => {
      const manager = {
        getClient: vi.fn().mockReturnValue({
          getMailboxLock: vi.fn(),
          download: vi.fn(),
        }),
      } as unknown as ConnectionManager;

      const result = await handleDownloadAttachment({ account: "test", uid: 42 }, manager);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error: either part_id or filename must be provided");
      // getClient should not have been called (guard fires before client resolution)
      expect(manager.getClient).not.toHaveBeenCalled();
    });

    it("part_id provided → uses it directly, no bodyStructure fetch", async () => {
      const content = Readable.from([Buffer.from("pdf bytes")]);
      const manager = makeMockManager({
        meta: { filename: "doc.pdf", contentType: "application/pdf", expectedSize: 9 },
        content,
      });
      // Cast to access mock
      const client = (manager.getClient as ReturnType<typeof vi.fn>).mock.results[0]?.value;

      const result = await handleDownloadAttachment(
        { account: "test", uid: 10, part_id: "2" },
        manager
      );

      expect(result.isError).toBe(false);
      // If client was obtained, verify fetchAll was NOT called for bodyStructure
      // (makeMockManager's client does not have fetchAll — calling it would throw)
      void client;
    });

    it("filename provided → resolves part_id from bodyStructure and returns content", async () => {
      const mockLock = makeMockLock();
      const attachmentContent = Readable.from([Buffer.from("attachment data")]);
      const client = {
        getMailboxLock: vi.fn().mockResolvedValue(mockLock),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 42,
            bodyStructure: {
              type: "multipart/mixed",
              childNodes: [
                { part: "1", type: "text/plain" },
                {
                  part: "2",
                  type: "application/pdf",
                  disposition: "attachment",
                  dispositionParameters: { filename: "invoice.pdf" },
                  size: 1024,
                },
              ],
            },
          },
        ]),
        download: vi.fn().mockResolvedValue({
          meta: { filename: "invoice.pdf", contentType: "application/pdf", expectedSize: 1024 },
          content: attachmentContent,
        }),
      };
      const manager = {
        getClient: vi.fn().mockReturnValue(client),
      } as unknown as ConnectionManager;

      const result = await handleDownloadAttachment(
        { account: "test", uid: 42, filename: "invoice.pdf" },
        manager
      );

      expect(result.isError).toBe(false);
      // fetchAll called with bodyStructure: true
      expect(client.fetchAll).toHaveBeenCalledWith([42], { bodyStructure: true }, { uid: true });
      // download called with the resolved part_id "2"
      expect(client.download).toHaveBeenCalledWith(expect.anything(), "2", expect.anything());
      // lock released before download
      expect(mockLock.release).toHaveBeenCalled();
    });

    it("filename case-insensitive: 'Report.PDF' param matches attachment filename 'report.pdf'", async () => {
      const mockLock = makeMockLock();
      const attachmentContent = Readable.from([Buffer.from("data")]);
      const client = {
        getMailboxLock: vi.fn().mockResolvedValue(mockLock),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 10,
            bodyStructure: {
              type: "multipart/mixed",
              childNodes: [
                {
                  part: "2",
                  type: "application/pdf",
                  disposition: "attachment",
                  dispositionParameters: { filename: "report.pdf" },
                  size: 500,
                },
              ],
            },
          },
        ]),
        download: vi.fn().mockResolvedValue({
          meta: { filename: "report.pdf", contentType: "application/pdf", expectedSize: 500 },
          content: attachmentContent,
        }),
      };
      const manager = {
        getClient: vi.fn().mockReturnValue(client),
      } as unknown as ConnectionManager;

      const result = await handleDownloadAttachment(
        { account: "test", uid: 10, filename: "Report.PDF" },
        manager
      );

      expect(result.isError).toBe(false);
      // The case-insensitive match resolved to part_id "2"
      expect(client.download).toHaveBeenCalledWith(expect.anything(), "2", expect.anything());
    });

    it("filename not found → isError:true with descriptive message naming filename and UID", async () => {
      const mockLock = makeMockLock();
      const client = {
        getMailboxLock: vi.fn().mockResolvedValue(mockLock),
        fetchAll: vi.fn().mockResolvedValue([
          {
            uid: 42,
            bodyStructure: {
              type: "multipart/mixed",
              childNodes: [
                {
                  part: "2",
                  type: "application/pdf",
                  disposition: "attachment",
                  dispositionParameters: { filename: "other.pdf" },
                  size: 100,
                },
              ],
            },
          },
        ]),
        download: vi.fn(),
      };
      const manager = {
        getClient: vi.fn().mockReturnValue(client),
      } as unknown as ConnectionManager;

      const result = await handleDownloadAttachment(
        { account: "test", uid: 42, filename: "invoice.pdf" },
        manager
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "No attachment with filename 'invoice.pdf' found in message 42"
      );
      // lock must still be released even on error path
      expect(mockLock.release).toHaveBeenCalled();
      // download must NOT have been called
      expect(client.download).not.toHaveBeenCalled();
    });
  });
});

describe("download_attachment save_path", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "imap-mcp-att-")));
    root = join(base, "attachments");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10]);
  async function run(save_path: string, filename = "report.docx", dir: string | undefined = root) {
    const result = await handleDownloadAttachment(
      { account: "test", uid: 42, part_id: "2", save_path },
      makeMockManager({
        meta: { filename, contentType: "application/octet-stream", expectedSize: 999 },
        content: Readable.from([bytes]),
      }),
      dir
    );
    return { result, text: result.content[0].text };
  }

  it("writes decoded bytes inside attachments_dir and returns saved_to instead of content", async () => {
    const { result, text } = await run("out.docx");
    expect(result.isError).toBe(false);
    expect(JSON.parse(text)).toEqual({
      filename: "report.docx",
      mime_type: "application/octet-stream",
      size: bytes.length,
      saved_to: join(root, "out.docx"),
    });
    expect((await readFile(join(root, "out.docx"))).equals(bytes)).toBe(true);
  });

  it("'.' and a trailing-slash subfolder save under the attachment filename; subfolders are created", async () => {
    expect(JSON.parse((await run(".")).text).saved_to).toBe(join(root, "report.docx"));
    expect(JSON.parse((await run("a/b/")).text).saved_to).toBe(join(root, "a", "b", "report.docx"));
  });

  it("accepts an absolute path only when it is inside attachments_dir", async () => {
    expect((await run(join(root, "abs.bin"))).result.isError).toBe(false);
    const outside = await run(join(base, "outside.bin"));
    expect(outside.result.isError).toBe(true);
    expect(outside.text).toContain("inside the attachments directory");
    await expect(stat(join(base, "outside.bin"))).rejects.toThrow();
  });

  it("rejects ../ traversal and sibling-prefix directories", async () => {
    for (const p of ["../escape.bin", "a/../../escape.bin", "../attachments-evil/x.bin"]) {
      const { result, text } = await run(p);
      expect(result.isError).toBe(true);
      expect(text).toContain("inside the attachments directory");
    }
    await expect(stat(join(base, "escape.bin"))).rejects.toThrow();
  });

  it("rejects a symlink inside attachments_dir that points outside it", async () => {
    await mkdir(root, { recursive: true });
    const elsewhere = join(base, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, join(root, "link"));
    const { result } = await run("link/new/pwn.bin");
    expect(result.isError).toBe(true);
    await expect(stat(join(elsewhere, "new"))).rejects.toThrow();
  });

  it("a hostile attachment filename cannot escape the directory", async () => {
    const { text } = await run(".", "../../../evil.sh");
    expect(JSON.parse(text).saved_to).toBe(join(root, "evil.sh"));
  });

  it("never overwrites an existing file", async () => {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "keep.txt"), "original");
    const { result, text } = await run("keep.txt");
    expect(result.isError).toBe(true);
    expect(text).toContain("already exists");
    expect(await readFile(join(root, "keep.txt"), "utf-8")).toBe("original");
  });

  it("is disabled when attachments_dir is not configured", async () => {
    const result = await handleDownloadAttachment(
      { account: "test", uid: 42, part_id: "2", save_path: "x.bin" },
      makeMockManager({
        meta: { filename: "x.bin", contentType: "text/plain", expectedSize: 1 },
        content: Readable.from([bytes]),
      })
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("attachments_dir");
  });
});

describe("download_attachment filename matches read_message listing", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "imap-mcp-name-")));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  // Forwarded Outlook invite: inline text/calendar with no disposition filename;
  // imapflow's download meta carries no filename either.
  const inviteStructure: MessageStructureObject = {
    type: "multipart/mixed",
    childNodes: [
      { part: "1", type: "text/plain" },
      { part: "2", type: "text/calendar", parameters: { method: "REQUEST" }, size: 7 },
    ],
  };

  it("text/calendar part without a filename: same name as listing, saved file ends in .ics", async () => {
    const listed = parseBodyStructure(inviteStructure).attachments;
    expect(listed).toHaveLength(1);
    const manager = makeMockManager(
      {
        meta: { contentType: "text/calendar", expectedSize: 7 },
        content: Readable.from([Buffer.from("BEGIN:V")]),
      },
      inviteStructure
    );

    const result = await handleDownloadAttachment(
      {
        account: "personal",
        uid: 228424,
        part_id: listed[0].part_id,
        save_path: "personal/228424/",
      },
      manager,
      base
    );

    expect(result.isError).toBe(false);
    const data = JSON.parse(result.content[0].text);
    expect(data.filename).toBe(listed[0].filename);
    expect(data.filename).toBe("invite.ics");
    expect(data.saved_to).toBe(join(base, "personal", "228424", "invite.ics"));
    expect(data.saved_to.endsWith(".ics")).toBe(true);
  });

  it("non-calendar part with only a Content-Type name: same name as listing", async () => {
    const structure: MessageStructureObject = {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain" },
        { part: "2", type: "application/pdf", parameters: { name: "statement.pdf" }, size: 3 },
      ],
    };
    const listed = parseBodyStructure(structure).attachments;
    const manager = makeMockManager(
      {
        meta: { contentType: "application/pdf", expectedSize: 3 },
        content: Readable.from([Buffer.from("%PD")]),
      },
      structure
    );

    const result = await handleDownloadAttachment(
      { account: "test", uid: 7, part_id: "2" },
      manager
    );

    expect(result.isError).toBe(false);
    const data = JSON.parse(result.content[0].text);
    expect(listed[0].filename).toBe("statement.pdf");
    expect(data.filename).toBe(listed[0].filename);
  });

  it("nameless part falls back to attachment.<ext> from the MIME type", async () => {
    const structure: MessageStructureObject = {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain" },
        { part: "2", type: "application/pdf", disposition: "attachment", size: 3 },
      ],
    };
    const result = await handleDownloadAttachment(
      { account: "test", uid: 7, part_id: "2" },
      makeMockManager(
        {
          meta: { contentType: "application/pdf", expectedSize: 3 },
          content: Readable.from([Buffer.from("%PD")]),
        },
        structure
      )
    );
    expect(JSON.parse(result.content[0].text).filename).toBe("attachment.pdf");
    expect(parseBodyStructure(structure).attachments[0].filename).toBe("attachment.pdf");
  });
});
