/**
 * In-browser mock local desktop FS for ?mock=1, behind the same `local/*`
 * invoke methods the DesktopLocalFileSystem seam documents for the real host
 * bridge (services/localFs.ts). POSIX-style paths keep the mock tree readable;
 * the real host will use desktop-native paths (M3+). Documented limit: the
 * store keeps at most MOCK_LOCAL_MAX_BYTES of file bytes (64 MiB) and rejects
 * writes past it, so runaway downloads fail loudly instead of eating the tab.
 *
 * M5 U1: the mock also answers `local/capabilities`. Desktop flavor (default)
 * reports a local sink; `?mock=web` simulates a Web/Docker deployment
 * (canSaveLocal false) so the resolver picks the browser implementation.
 */

import { MockFsTree } from "./mockFsTree";

export const MOCK_LOCAL_MAX_BYTES = 64 * 1024 * 1024;
/** Matches the backend `local/read` chunk cap so both lanes behave alike. */
export const MOCK_LOCAL_READ_MAX_BYTES = 4 * 1024 * 1024;
const HOME = "/Users/mock";

/** Read the same way mockDbxHost.ts reads its flags. */
function wantsWebMode(): boolean {
  const search = typeof location === "undefined" ? "" : location.search;
  return new URLSearchParams(search).get("mock") === "web";
}

export function createMockLocalFs() {
  const webMode = wantsWebMode();
  const tree = new MockFsTree(HOME);
  // A desktop-shaped tree: the remote mock seeds a project tree, the local
  // mock seeds user folders plus one file.
  tree.mkdir(`${HOME}/Desktop`);
  tree.mkdir(`${HOME}/Documents`);
  tree.mkdir(`${HOME}/Downloads`);
  tree.write(`${HOME}/notes.txt`, new TextEncoder().encode("Local mock notes.\n"));

  const invoke = async (method: string, payload?: unknown): Promise<unknown> => {
    const params = (payload ?? {}) as Record<string, unknown>;

    if (method === "local/capabilities") {
      return webMode
        ? { canSaveLocal: false, downloadsDir: "" }
        : { canSaveLocal: true, downloadsDir: HOME };
    }
    if (method === "local/home") return { path: HOME };
    if (method === "local/roots") return { entries: [{ name: "/", uri: "/", kind: "directory" }] };
    if (method === "local/list") return { entries: tree.list(String(params.path ?? HOME)) };
    if (method === "local/mkdir") {
      tree.mkdir(String(params.path ?? ""));
      return { success: true };
    }
    if (method === "local/rename") {
      tree.rename(String(params.sourcePath ?? ""), String(params.targetPath ?? ""));
      return { success: true };
    }
    if (method === "local/delete") {
      tree.delete(String(params.path ?? ""), params.recursive === true);
      return { success: true };
    }
    if (method === "local/read") {
      const offset = Number(params.offset ?? 0);
      const length = Math.min(Number(params.length ?? MOCK_LOCAL_READ_MAX_BYTES), MOCK_LOCAL_READ_MAX_BYTES);
      const result = tree.read(String(params.path ?? ""), offset, length);
      return { dataBase64: encodeBase64(result.bytes), size: result.bytes.byteLength };
    }
    if (method === "local/saveFile") {
      const bytes = decodeBase64(String(params.dataBase64 ?? ""));
      if (tree.totalBytes() + bytes.byteLength > MOCK_LOCAL_MAX_BYTES) {
        throw new Error(`Mock local store limit (${MOCK_LOCAL_MAX_BYTES} bytes) exceeded`);
      }
      const path = `${HOME}/${String(params.name ?? "file.bin").replace(/^\/+/, "")}`;
      tree.write(path, bytes);
      return { path, success: true };
    }

    throw new Error(`[mockLocalFs] unimplemented method: ${method}`);
  };

  return { invoke, tree, HOME };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const blockSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
  }
  return btoa(binary);
}
