import { convert } from "html-to-text";
import EmailReplyParser from "email-reply-parser";
import type { Readable } from "stream";
import type { ImapFlow } from "imapflow";
import type { AttachmentMeta, LinkRef } from "../types.js";

/**
 * Minimal shape of imapflow's MessageStructureObject used for BODYSTRUCTURE traversal.
 * Only the fields we access are declared here.
 *
 * Note: imapflow sets `type` as the full content-type string (e.g. "text/plain",
 * "multipart/mixed") and sets `part` to the correct IMAP section number on each node.
 */
export interface MessageStructureObject {
  part?: string;
  type: string;
  childNodes?: MessageStructureObject[];
  disposition?: string;
  dispositionParameters?: { filename?: string };
  parameters?: { [key: string]: string };
  size?: number;
}

/** File extensions for MIME types whose subtype is not itself a usable extension. */
const MIME_EXTENSIONS: Record<string, string> = {
  "application/octet-stream": "bin",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/x-zip-compressed": "zip",
  "application/x-7z-compressed": "7z",
  "application/x-rar-compressed": "rar",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/javascript": "js",
  "application/ics": "ics",
  "application/pkcs7-signature": "p7s",
  "application/x-pkcs7-signature": "p7s",
  "application/pgp-signature": "asc",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "audio/mpeg": "mp3",
  "message/rfc822": "eml",
  "text/plain": "txt",
  "text/calendar": "ics",
  "text/markdown": "md",
};

/**
 * File extension (without the dot) for a MIME type: a known mapping, else the
 * subtype when it is a plain short token (image/png -> png), else "bin".
 */
export function extensionForMime(mimeType: string): string {
  const type = mimeType.toLowerCase().split(";")[0].trim();
  const known = MIME_EXTENSIONS[type];
  if (known) return known;
  const subtype = type.split("/")[1] ?? "";
  return /^[a-z0-9]{1,8}$/.test(subtype) ? subtype : "bin";
}

/**
 * The one place an attachment's filename is derived — used by both the
 * read_message attachment listing and download_attachment, so the two always
 * agree. Order: Content-Disposition filename, Content-Type name, "invite.ics"
 * for text/calendar, then "attachment.<ext>" from the MIME type. The fallback
 * always carries an extension so a saved file is never extensionless.
 */
export function attachmentFilename(
  node: Pick<MessageStructureObject, "type" | "dispositionParameters" | "parameters">
): string {
  const named = node.dispositionParameters?.filename ?? node.parameters?.["name"];
  if (named) return named;
  if (node.type.toLowerCase() === "text/calendar") return "invite.ics";
  return `attachment.${extensionForMime(node.type)}`;
}

/**
 * Find the BODYSTRUCTURE node for an IMAP section number. A single-part root
 * has no `part` field and is section "1".
 */
export function findPart(
  root: MessageStructureObject,
  partId: string
): MessageStructureObject | undefined {
  if ((root.part ?? (root.childNodes?.length ? undefined : "1")) === partId) return root;
  for (const child of root.childNodes ?? []) {
    const found = findPart(child, partId);
    if (found) return found;
  }
  return undefined;
}

export interface ParsedBodyStructure {
  textPartId: string | null;
  htmlPartId: string | null;
  attachments: AttachmentMeta[];
}

/**
 * Traverse a BODYSTRUCTURE tree and extract:
 * - textPartId: first non-attachment text/plain part
 * - htmlPartId: first non-attachment text/html part
 * - attachments: all attachment or non-text/non-multipart parts
 *
 * Uses node.part (set by imapflow) for section numbers.
 * Single-part root with no part field defaults to "1".
 */
export function parseBodyStructure(root: MessageStructureObject): ParsedBodyStructure {
  let textPartId: string | null = null;
  let htmlPartId: string | null = null;
  const attachments: AttachmentMeta[] = [];

  function traverse(node: MessageStructureObject): void {
    if (node.childNodes && node.childNodes.length > 0) {
      // Multipart: recurse into children (each child already has node.part set by imapflow)
      node.childNodes.forEach((child) => traverse(child));
    } else {
      const part = node.part ?? "1"; // single-part root has no part field
      const [mainType, subtype] = node.type.split("/");
      const isAttachment = node.disposition === "attachment";
      const isText = mainType === "text";
      const isMultipart = mainType === "multipart";

      if (!isAttachment && isText && subtype === "calendar") {
        const filename = attachmentFilename(node);
        attachments.push({
          part_id: part,
          filename,
          size: node.size ?? 0,
          mime_type: node.type,
        });
      } else if (!isAttachment && isText && subtype === "plain" && textPartId === null) {
        textPartId = part;
      } else if (!isAttachment && isText && subtype === "html" && htmlPartId === null) {
        htmlPartId = part;
      } else if (isAttachment || (!isText && !isMultipart)) {
        const filename = attachmentFilename(node);
        attachments.push({
          part_id: part,
          filename,
          size: node.size ?? 0,
          mime_type: node.type,
        });
      }
    }
  }

  traverse(root);

  return { textPartId, htmlPartId, attachments };
}

export type BodyFormat = "full" | "clean" | "truncated";

/**
 * Format a decoded message body string.
 *
 * @param rawText - Decoded body text (plain text, or HTML string if isHtml=true)
 * @param isHtml - True if rawText is HTML and should be converted to plain text
 * @param format - 'full' | 'clean' | 'truncated'
 * @param maxChars - Maximum characters for truncated format (default 2000)
 */
export function extractBody(
  rawText: string,
  isHtml: boolean,
  format: BodyFormat = "full",
  maxChars = 2000
): string {
  let plainText = rawText;

  if (isHtml) {
    plainText = convert(rawText, {
      wordwrap: false,
      selectors: [
        { selector: "a", options: { ignoreHref: true } },
        { selector: "img", format: "skip" },
      ],
    });
  }

  if (format === "clean") {
    plainText = new EmailReplyParser().read(plainText).getVisibleText();
  } else if (format === "truncated") {
    plainText = plainText.slice(0, maxChars);
  }

  return plainText;
}

/** Minimal shape of the htmlparser2 DOM nodes html-to-text hands to formatters. */
interface DomNode {
  type?: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
}

function nodeText(node: DomNode): string {
  if (node.type === "text") return node.data ?? "";
  // An image-only anchor has no text; its alt is the closest thing to a label.
  if (node.name === "img") return node.attribs?.alt ?? "";
  return (node.children ?? []).map(nodeText).join("");
}

/**
 * Extract every `<a href>` from an HTML body as `{ text, url }`, in document
 * order, deduplicated on the (text, url) pair.
 *
 * SECURITY: `url` is the href exactly as authored (after HTML entity decoding,
 * which is what a browser would navigate to). It is never fetched, resolved
 * against a base, unwrapped from a tracking redirect, or normalised — the agent
 * must see the real destination behind the anchor text, which is what exposes
 * a phishing link whose text shows a different URL. Empty and same-page
 * (`#...`) hrefs are skipped.
 */
export function extractLinks(html: string): LinkRef[] {
  const links: LinkRef[] = [];
  const seen = new Set<string>();
  convert(html, {
    wordwrap: false,
    formatters: {
      collectLink: (elem) => {
        const node = elem as unknown as DomNode;
        const url = (node.attribs?.href ?? "").trim();
        if (url === "" || url.startsWith("#")) return;
        const text = nodeText(node).replace(/\s+/g, " ").trim();
        const key = `${text}\u0000${url}`;
        if (seen.has(key)) return;
        seen.add(key);
        links.push({ text, url });
      },
    },
    selectors: [
      { selector: "a", format: "collectLink" },
      { selector: "img", format: "skip" },
    ],
  });
  return links;
}

// format "full" returns the raw RFC 822 source. Cap it so one message with
// large attachments cannot produce a multi-megabyte tool result.
export const MAX_SOURCE_BYTES = 1_000_000;

export interface LoadedBody {
  body: string;
  links: LinkRef[];
  /** Present (true) only when format is "full" and the source exceeded MAX_SOURCE_BYTES. */
  source_truncated?: true;
}

async function downloadPart(client: ImapFlow, uid: number, partId: string): Promise<string> {
  // client.download() decodes Content-Transfer-Encoding (base64,
  // quoted-printable, …) — fetchOne bodyParts returns raw encoded bytes.
  const { content } = await client.download(String(uid), partId, { uid: true });
  const chunks: Buffer[] = [];
  for await (const chunk of content as Readable) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Load a message body in the requested format plus the links of its HTML part.
 *
 * - `clean` / `truncated`: decoded text/plain part (HTML converted to text when
 *   there is no plain part), post-processed by `extractBody`.
 * - `full`: the raw message source — all headers and every MIME part exactly
 *   as transmitted (undecoded), capped at MAX_SOURCE_BYTES.
 *
 * `links` comes from the text/html part whenever one exists — including when
 * the body shown is the text/plain alternative, whose "click here" wording
 * typically carries no URL at all.
 */
export async function loadBody(
  client: ImapFlow,
  uid: number,
  structure: Pick<ParsedBodyStructure, "textPartId" | "htmlPartId">,
  format: BodyFormat,
  maxChars: number
): Promise<LoadedBody> {
  const { textPartId, htmlPartId } = structure;
  const html = htmlPartId !== null ? await downloadPart(client, uid, htmlPartId) : null;
  const links = html !== null ? extractLinks(html) : [];

  if (format === "full") {
    const msg = await client.fetchOne(
      String(uid),
      { uid: true, source: { start: 0, maxLength: MAX_SOURCE_BYTES + 1 } },
      { uid: true }
    );
    const source = (msg && msg.source) || Buffer.alloc(0);
    if (source.length > MAX_SOURCE_BYTES) {
      return {
        body: source.subarray(0, MAX_SOURCE_BYTES).toString("utf-8"),
        links,
        source_truncated: true,
      };
    }
    return { body: source.toString("utf-8"), links };
  }

  if (textPartId !== null) {
    const text = await downloadPart(client, uid, textPartId);
    return { body: extractBody(text, false, format, maxChars), links };
  }
  if (html !== null) {
    return { body: extractBody(html, true, format, maxChars), links };
  }
  return { body: "", links };
}
