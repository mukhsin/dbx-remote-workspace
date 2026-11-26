import { invoke } from "./rpc";
import type { SftpEntry, SftpHomeResult, SftpListResult, SftpReadResult } from "../lib/types";

/**
 * Thin wrappers over the M2 sftp/* RPC surface (backend/src/main.rs). Pure
 * helpers live here too so the pane store stays the only stateful layer.
 */

export function sftpHome(connectionId: string): Promise<SftpHomeResult> {
  return invoke<SftpHomeResult>("sftp/home", { connectionId });
}

export function sftpList(connectionId: string, path: string): Promise<SftpListResult> {
  return invoke<SftpListResult>("sftp/list", { connectionId, path });
}

export function sftpMkdir(connectionId: string, path: string): Promise<{ success: boolean }> {
  return invoke("sftp/mkdir", { connectionId, path });
}

export function sftpRename(connectionId: string, sourcePath: string, targetPath: string): Promise<{ success: boolean }> {
  return invoke("sftp/rename", { connectionId, sourcePath, targetPath });
}

export function sftpDelete(connectionId: string, path: string, recursive: boolean): Promise<{ success: boolean }> {
  return invoke("sftp/delete", { connectionId, path, recursive });
}

/** Inline write lane; only for files the `usesInlineWrite` policy admits. */
export function sftpWrite(connectionId: string, path: string, bytes: Uint8Array): Promise<{ success: boolean }> {
  return invoke("sftp/write", { connectionId, path, dataBase64: bytesToBase64(bytes) });
}

export function sftpRead(connectionId: string, path: string, offset = 0, maxBytes?: number): Promise<SftpReadResult> {
  return invoke<SftpReadResult>("sftp/read", maxBytes === undefined ? { connectionId, path, offset } : { connectionId, path, offset, maxBytes });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const blockSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
  }
  return btoa(binary);
}

/** Path of the parent directory ("/a/b" -> "/a", "/a" -> "/"). */
export function parentPath(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const cut = trimmed.lastIndexOf("/");
  if (cut <= 0) return "/";
  return trimmed.slice(0, cut);
}

/** Breadcrumb segments of an absolute path ("/a/b/c" -> ["a","b","c"]). */
export function pathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}

/** Absolute path of a breadcrumb index (0 -> "/"). */
export function pathUpTo(path: string, count: number): string {
  const segments = pathSegments(path);
  if (count <= 0) return "/";
  return `/${segments.slice(0, count).join("/")}`;
}
