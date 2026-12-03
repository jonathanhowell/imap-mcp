import type { ImapFlow } from "imapflow";
import { Readable } from "stream";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { AttachmentDownload, AttachmentSaved } from "../types.js";
import { attachmentFilename, findPart, type MessageStructureObject } from "./body-service.js";

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve where an attachment is written. Every save lands inside `root`
 * (config `attachments_dir`) — nowhere else, whatever the caller passes.
 *
 * - `savePath` is relative to `root`; an absolute (or `~/`) path is accepted
 *   only if it already points inside `root`.
 * - `root` itself, an existing directory, or a path ending in a separator
 *   means "save in here under the attachment's own filename".
 *
 * SECURITY: both `savePath` (chosen by an agent that may be acting on a
 * prompt-injected email) and the attachment filename (set by the sender) are
 * untrusted. Containment is checked twice: lexically, so `../` cannot climb
 * out, and on the real path of the deepest existing directory, so a symlink
 * inside `root` cannot redirect the write elsewhere. Only the basename of the
 * attachment filename is ever used.
 */
export async function resolveSavePath(
  root: string,
  savePath: string,
  attachmentName: string
): Promise<string> {
  const rootPath = resolve(expandHome(root));
  await mkdir(rootPath, { recursive: true });
  const realRoot = await realpath(rootPath);

  const expanded = expandHome(savePath);
  const candidate = resolve(rootPath, expanded);
  if (!isInside(rootPath, candidate)) {
    throw new Error(`save_path must be inside the attachments directory (${rootPath})`);
  }

  const asDirectory =
    candidate === rootPath ||
    /[\\/]$/.test(expanded) ||
    (await stat(candidate).then(
      (st) => st.isDirectory(),
      () => false
    ));
  let target = candidate;
  if (asDirectory) {
    const safeName = basename(attachmentName.replace(/\\/g, "/")).replace(/\0/g, "");
    if (safeName === "" || safeName === "." || safeName === "..") {
      throw new Error("attachment has no usable filename — give a file name in save_path");
    }
    target = join(candidate, safeName);
  }

  // Symlink check BEFORE creating anything: resolve the deepest directory that
  // already exists on the way to the target and require it to be inside root.
  let existing = dirname(target);
  while (
    !(await stat(existing).then(
      () => true,
      () => false
    ))
  ) {
    existing = dirname(existing);
  }
  if (!isInside(realRoot, await realpath(existing))) {
    throw new Error(`save_path must be inside the attachments directory (${rootPath})`);
  }
  return target;
}

/**
 * Download a single attachment from an IMAP message. Returns it as
 * base64-encoded content, or — when `save` is given — writes the decoded
 * bytes to disk and returns `saved_to` instead of `content`.
 *
 * The filename comes from the part's BODYSTRUCTURE node via the same helper
 * the read_message listing uses, so both report the same name. Pass
 * `structure` when the caller already fetched it; otherwise it is fetched here.
 *
 * Acquires a mailbox lock for the specified folder, downloads the body part,
 * buffers the readable stream, and always releases the lock in a finally block.
 */
export async function downloadAttachment(
  client: ImapFlow,
  folder: string,
  uid: number,
  partId: string,
  save?: { root: string; path: string },
  structure?: MessageStructureObject
): Promise<AttachmentDownload | AttachmentSaved> {
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    if (structure === undefined) {
      const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
      structure = (msg && msg.bodyStructure) || undefined;
    }
    const node = structure !== undefined ? findPart(structure, partId) : undefined;
    const { meta, content } = await client.download(uid, partId, { uid: true });
    const chunks: Buffer[] = [];
    for await (const chunk of content as Readable) {
      chunks.push(chunk as Buffer);
    }
    const data = Buffer.concat(chunks);
    // No matching node (unexpected): fall back to imapflow's header-derived
    // name, still through the helper so the result always has an extension.
    const filename = node
      ? attachmentFilename(node)
      : (meta.filename ?? attachmentFilename({ type: meta.contentType }));

    if (save !== undefined) {
      const target = await resolveSavePath(save.root, save.path, filename);
      await mkdir(dirname(target), { recursive: true });
      try {
        // "wx": never overwrite. Attachment bytes are untrusted; replacing an
        // existing file with them must be a deliberate act by the user.
        await writeFile(target, data, { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as { code?: string }).code === "EEXIST") {
          throw new Error(`file already exists, not overwriting: ${target}`, { cause: err });
        }
        throw err;
      }
      // size is the decoded byte count actually written.
      return { filename, mime_type: meta.contentType, size: data.length, saved_to: target };
    }

    return {
      filename,
      mime_type: meta.contentType,
      size: meta.expectedSize,
      content: data.toString("base64"),
    };
  } finally {
    lock.release();
  }
}
