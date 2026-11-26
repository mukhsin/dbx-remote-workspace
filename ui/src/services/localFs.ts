import { invoke } from "./rpc";
import type { SftpEntry } from "../lib/types";

/**
 * DesktopLocalFileSystem: the local-pane seam U8 puts over the host bridge,
 * documented for M3+. The DBX host must add these invoke methods (they do not
 * exist in the M1 bridge; until they land the local pane only works under
 * ?mock=1):
 *
 *   local/home     {}                              -> { path }
 *   local/list     { path }                        -> { entries: SftpEntry[] }  (same wire shape as sftp/list)
 *   local/mkdir    { path }                        -> { success }
 *   local/rename   { sourcePath, targetPath }      -> { success }
 *   local/delete   { path, recursive? }            -> { success }
 *   local/saveFile { name, dataBase64 }            -> { path, success }  (host picks the
 *                      destination, e.g. the Downloads folder; returns where it stored the file)
 *
 * The mock host implements exactly these methods in memory, so the UI service
 * layer is exercised the same way it will run against the real bridge.
 * Local file reads for uploads are NOT part of this seam in M2: upload sources
 * arrive as DOM File objects (drag-drop, picker), never through the pane.
 */
export interface DesktopLocalFileSystem {
  home(): Promise<string>;
  list(path: string): Promise<SftpEntry[]>;
  mkdir(path: string): Promise<void>;
  rename(sourcePath: string, targetPath: string): Promise<void>;
  delete(path: string, recursive: boolean): Promise<void>;
  saveFile(name: string, bytes: Uint8Array): Promise<string>;
}

export function hostLocalFs(): DesktopLocalFileSystem {
  return {
    home: async () => (await invoke<{ path: string }>("local/home", {})).path,
    list: async (path) => (await invoke<{ entries: SftpEntry[] }>("local/list", { path })).entries,
    mkdir: async (path) => {
      await invoke("local/mkdir", { path });
    },
    rename: async (sourcePath, targetPath) => {
      await invoke("local/rename", { sourcePath, targetPath });
    },
    delete: async (path, recursive) => {
      await invoke("local/delete", { path, recursive });
    },
    saveFile: async (name, bytes) =>
      (await invoke<{ path: string }>("local/saveFile", { name, dataBase64: encodeBase64(bytes) })).path,
  };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const blockSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
  }
  return btoa(binary);
}
