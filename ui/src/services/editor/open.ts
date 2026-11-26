/**
 * Open a remote file for the editor: stat guards, binary refusal, paged read
 * up to the edit cap, then decode. Rejections are values, not throws, so the
 * store can show each message verbatim (docs/E2E_M3.md S16 wording lives here).
 */

import { invoke } from "../rpc";
import { sftpRead } from "../sftp";
import { DEFAULT_EDIT_MAX_BYTES, INLINE_MAX_BYTES, SNIFF_BYTES } from "./constants";
import type { DetectedEncoding } from "./constants";
import { decodeEditorBytes } from "./encoding";
import { hasBinaryExtension, looksBinary } from "./sniff";

/**
 * The slice of the SFTP surface the editor needs. Production binds
 * sftpEditorTransport (below); tests inject fakes.
 */
export interface EditorTransport {
  stat(path: string): Promise<{ size: number; kind: string; modifiedAt?: number | null }>;
  read(path: string, offset: number, maxBytes: number): Promise<{ dataBase64: string; truncated: boolean }>;
}

/** Binds the M2 sftp/* RPC surface; the store uses this until settings exist. */
export function sftpEditorTransport(connectionId: string): EditorTransport {
  return {
    stat: (path) => invoke<{ size: number; kind: string; modifiedAt?: number | null }>("sftp/stat", { connectionId, path }),
    read: (path, offset, maxBytes) => sftpRead(connectionId, path, offset, maxBytes),
  };
}

export type OpenRejectionReason = "not-file" | "too-large" | "binary-extension" | "binary-content" | "read-mismatch";

export type OpenResult =
  | {
      ok: true;
      bytes: Uint8Array;
      text: string;
      encoding: DetectedEncoding;
      /** The stat this open captured BEFORE reading: the conflict baseline. */
      stat: { size: number; modifiedAt: number | null };
    }
  | { ok: false; reason: OpenRejectionReason; message: string };

export interface OpenOptions {
  /** Overrides DEFAULT_EDIT_MAX_BYTES once editor settings exist (FR-3.10). */
  editMaxBytes?: number;
}

export async function openRemoteFile(transport: EditorTransport, path: string, options: OpenOptions = {}): Promise<OpenResult> {
  const editMax = options.editMaxBytes ?? DEFAULT_EDIT_MAX_BYTES;
  const stat = await transport.stat(path);
  const name = fileName(path);
  if (stat.kind !== "file") {
    return reject("not-file", `"${path}" is not a regular file.`);
  }
  if (stat.size > editMax) {
    return reject("too-large", `"${name}" is ${mib(stat.size)} MB, above the ${mib(editMax)} MB edit limit. Use raw download or the Log Viewer to view it.`);
  }
  if (hasBinaryExtension(name)) {
    return reject("binary-extension", `"${name}" has a known binary file type, so it was not opened in the editor. Use raw download instead.`);
  }
  const sniff = await transport.read(path, 0, SNIFF_BYTES);
  const head = base64ToBytes(sniff.dataBase64);
  // A UTF-16 BOM declares text: its payload is NUL-ridden by construction, so
  // the raw-byte sniff would reject every UTF-16 file (E2E S15). BOM-less
  // UTF-16 has no such marker and stays binary-content.
  const hasUtf16Bom = hasBom(head, 0xff, 0xfe) || hasBom(head, 0xfe, 0xff);
  if (!hasUtf16Bom && looksBinary(head)) {
    return reject("binary-content", `"${name}" contains binary data, so the editor refused to open it. Use raw download instead.`);
  }
  // The sniff window covers the whole stat'd file: truncated then means the
  // file grew past stat size before the first page.
  if (stat.size <= SNIFF_BYTES && sniff.truncated) {
    return reject("read-mismatch", `"${name}" changed on the server while it was being read. Close it and reopen the file.`);
  }

  // Non-final pages normally report truncated (bytes do exist past their
  // window). Only the last window is clamped to the stat size, so there a
  // truncated flag means bytes appeared past it (file grew); a short total
  // means it shrank.
  const chunks: Uint8Array[] = [head];
  let total = head.byteLength;
  let offset = head.byteLength;
  while (offset < stat.size) {
    const remaining = stat.size - offset;
    const page = await transport.read(path, offset, Math.min(INLINE_MAX_BYTES, remaining));
    if (remaining <= INLINE_MAX_BYTES && page.truncated) {
      return reject("read-mismatch", `"${name}" changed on the server while it was being read. Close it and reopen the file.`);
    }
    const bytes = base64ToBytes(page.dataBase64);
    if (bytes.byteLength === 0) break;
    chunks.push(bytes);
    total += bytes.byteLength;
    offset += bytes.byteLength;
  }
  if (total !== stat.size) {
    return reject("read-mismatch", `"${name}" changed on the server while it was being read. Close it and reopen the file.`);
  }

  const bytes = concat(chunks, total);
  const { text, encoding } = decodeEditorBytes(bytes);
  return { ok: true, bytes, text, encoding, stat: { size: stat.size, modifiedAt: stat.modifiedAt ?? null } };
}

/**
 * Reads up to `maxBytes` in INLINE_MAX_BYTES pages. `truncated` means bytes
 * existed beyond the fetched window, so the caller cannot prove sameness from
 * it (the conflict refinement treats that as changed).
 */
export async function readRemotePaged(transport: EditorTransport, path: string, offset: number, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let at = offset;
  let truncated = false;
  while (total < maxBytes) {
    const wanted = Math.min(INLINE_MAX_BYTES, maxBytes - total);
    const page = await transport.read(path, at, wanted);
    const bytes = base64ToBytes(page.dataBase64);
    if (bytes.byteLength === 0) {
      truncated = page.truncated;
      break;
    }
    chunks.push(bytes);
    total += bytes.byteLength;
    at += bytes.byteLength;
    if (total >= maxBytes) {
      truncated = page.truncated;
      break;
    }
    // The backend clamps a window to the real content: a short page with no
    // truncated flag already proves EOF, so no empty-page probe is needed.
    if (bytes.byteLength < wanted) {
      truncated = page.truncated;
      break;
    }
  }
  return { bytes: concat(chunks, total), truncated };
}

function reject(reason: OpenRejectionReason, message: string): OpenResult {
  return { ok: false, reason, message };
}

function hasBom(bytes: Uint8Array, ...prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function fileName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}
