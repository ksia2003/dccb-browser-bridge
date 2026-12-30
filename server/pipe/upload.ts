/**
 * `DOM.setFileInputFiles` on a person's Chrome. Chrome refuses it to an extension that may not read local files, and the paths an
 * engine names are on this server, not on the person's PC. So the relay, which runs here under the account that gave the command, reads
 * those files and hands their bytes to the page, where the field gets them as if they had been chosen.
 */
import { open, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";

/** One piece. Small enough that a slow line carries it between two heartbeats. */
const PIECE_BYTES = 1024 * 1024;

/** What Chrome itself says of these files; many sites look at it before they take one. Others have none, as with Chrome. */
const TYPES: Record<string, string> = {
  avif: "image/avif", bmp: "image/bmp", csv: "text/csv", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", gif: "image/gif", gz: "application/gzip", heic: "image/heic",
  htm: "text/html", html: "text/html", ico: "image/x-icon", jpeg: "image/jpeg", jpg: "image/jpeg", json: "application/json", m4a: "audio/x-m4a",
  md: "text/markdown", mov: "video/quicktime", mp3: "audio/mpeg", mp4: "video/mp4", ogg: "audio/ogg", pdf: "application/pdf", png: "image/png",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", rtf: "application/rtf",
  svg: "image/svg+xml", txt: "text/plain", wav: "audio/wav", webm: "video/webm", webp: "image/webp", xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xml: "text/xml", zip: "application/x-zip-compressed",
};

// Run in the page, each with the field as `this`. What has arrived is held in an object only this relay has a hold of.
const BEGIN = `function (count) {
  if (this.tagName !== "INPUT" || this.type !== "file") throw new Error("this element takes no files: name the file field itself (input type=file), which may be hidden");
  if (count > 1 && !this.multiple) throw new Error("this field takes one file at a time");
  return { files: [], parts: [] };
}`;
const PIECE = `function (held, data) {
  const text = atob(data), bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) bytes[at] = text.charCodeAt(at);
  held.parts.push(new Blob([bytes]));
}`;
const FILE = `function (held, name, type, lastModified) {
  held.files.push(new File(held.parts, name, { type, lastModified }));
  held.parts = [];
}`;
const CHOOSE = `function (held) {
  const chosen = new DataTransfer();
  for (const file of held.files) chosen.items.add(file);
  this.files = chosen.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;
interface Evaluated { result?: { objectId?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }

/** Sends the files of a `DOM.setFileInputFiles` into its element. `send` is the session's own way to the tab (or frame). */
export async function setFiles(send: Send, params: Record<string, unknown>, onSent: (bytes: number, all: number) => void): Promise<void> {
  const paths = (Array.isArray(params.files) ? params.files : []).map(String);
  const files: { path: string; handle: FileHandle; size: number; at: number }[] = [];
  const held: string[] = [];
  try {
    // All are opened before the page is touched, so that a wrong name changes nothing there.
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`give the full path of the file on this server: ${path}`);
      const handle = await open(path, "r").catch((error: NodeJS.ErrnoException) => { throw new Error(error.code === "ENOENT" ? `no such file on this server: ${path}` : `${path} cannot be read: ${error.message}`); });
      const about = await handle.stat();
      files.push({ path, handle, size: about.size, at: about.mtimeMs });
      if (!about.isFile()) throw new Error(`${path} is not a file`);
    }
    let field = params.objectId as string | undefined;
    if (!field) {
      const { object } = await send("DOM.resolveNode", params.backendNodeId === undefined ? { nodeId: params.nodeId } : { backendNodeId: params.backendNodeId }) as { object?: { objectId?: string } };
      field = object?.objectId;
      if (!field) throw new Error("the file field is no longer in the page");
      held.push(field);
    }
    const call = async (functionDeclaration: string, ...args: unknown[]): Promise<string | undefined> => {
      const answer = await send("Runtime.callFunctionOn", { objectId: field, functionDeclaration, arguments: args }) as Evaluated;
      if (answer.exceptionDetails) throw new Error((answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? "the page refused the file").split("\n")[0].replace(/^Error: /, ""));
      return answer.result?.objectId;
    };
    const objectId = await call(BEGIN, { value: files.length });
    if (!objectId) throw new Error("the page gave no place for the files");
    held.push(objectId);
    const all = files.reduce((sum, file) => sum + file.size, 0), piece = Buffer.alloc(PIECE_BYTES);
    let sent = 0;
    onSent(sent, all);
    for (const { path, handle, size, at } of files) {
      let read = 0;
      for (let got; (got = (await handle.read(piece, 0, PIECE_BYTES, read)).bytesRead) > 0;) {
        await call(PIECE, { objectId }, { value: piece.toString("base64", 0, got) });
        read += got;
        onSent(sent += got, all);
      }
      if (read !== size) throw new Error(`${path} changed while it was being sent; nothing was put into the field`);
      await call(FILE, { objectId }, { value: basename(path) }, { value: TYPES[extname(path).slice(1).toLowerCase()] ?? "" }, { value: Math.round(at) });
    }
    await call(CHOOSE, { objectId });
  } finally {
    // Closed or gone with its page already: there is nothing to let go of then.
    for (const { handle } of files) await handle.close().catch(() => undefined);
    for (const objectId of held) void send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}
