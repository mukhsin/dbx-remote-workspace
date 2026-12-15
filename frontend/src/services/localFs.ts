import { invoke } from "./rpc";
import type { SftpEntry, SftpEntryKind } from "../lib/types";

/**
 * DesktopLocalFileSystem: the local-pane seam U8 puts over the host bridge,
 * documented for M3+. The DBX host must add these invoke methods (they do not
 * exist in the M1 bridge; until they land the local pane only works under
 * ?mock=1):
 *
 *   local/capabilities {}                          -> { canSaveLocal, downloadsDir }
 *   local/home     {}                              -> { path }
 *   local/roots    {}                              -> { entries: SftpEntry[] }  (Windows drives:
 *                      "C:\".. per existing letter; the single "/" elsewhere)
 *   local/list     { path }                        -> { entries: SftpEntry[] }  (same wire shape as sftp/list)
 *   local/mkdir    { path }                        -> { success }
 *   local/rename   { sourcePath, targetPath }      -> { success }
 *   local/delete   { path, recursive? }            -> { success }
 *   local/read     { path, offset?, length? }      -> { dataBase64, size }  (chunked read for
 *                      pane-driven uploads; the host caps each chunk at 4 MiB)
 *   local/saveFile { name, dataBase64 }            -> { path, success }  (host picks the
 *                      destination, e.g. the Downloads folder; returns where it stored the file)
 *
 * The mock host implements exactly these methods in memory, so the UI service
 * layer is exercised the same way it will run against the real bridge.
 * M2 upload sources arrive as DOM File objects (drag-drop, picker); M5 adds
 * `read` so the local pane's context menu can upload a listed file directly.
 */
export interface DesktopLocalFileSystem {
  home(): Promise<string>;
  /** Top of the "This PC" view: one entry per drive on Windows, the single
   * "/" elsewhere. The pane lands here when the user climbs out of a drive
   * root, so other drives (D:\…) stay reachable from the home directory. */
  roots(): Promise<SftpEntry[]>;
  list(path: string): Promise<SftpEntry[]>;
  mkdir(path: string): Promise<void>;
  rename(sourcePath: string, targetPath: string): Promise<void>;
  delete(path: string, recursive: boolean): Promise<void>;
  /** Reads up to `length` bytes at `offset`. The host caps the chunk so the
   * JSON frame stays small; callers loop until `size` bytes are read. */
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  saveFile(name: string, bytes: Uint8Array): Promise<string>;
}

export function hostLocalFs(): DesktopLocalFileSystem {
  return {
    home: async () => (await invoke<{ path: string }>("local/home", {})).path,
    roots: async () => (await invoke<{ entries: SftpEntry[] }>("local/roots", {})).entries,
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
    read: async (path, offset, length) => {
      const result = await invoke<{ dataBase64: string }>("local/read", { path, offset, length });
      return decodeBase64(result.dataBase64);
    },
    saveFile: async (name, bytes) =>
      (await invoke<{ path: string }>("local/saveFile", { name, dataBase64: encodeBase64(bytes) })).path,
  };
}

// ---- M5 U1: capability probe, resolver, and the browser implementation ----

export interface LocalCapabilities {
  canSaveLocal: boolean;
  downloadsDir: string | null;
}

let probeCache: Promise<LocalCapabilities | undefined> | undefined;

/**
 * One probe per workbench lifecycle. Any failure (bridge missing, sidecar
 * without the method) resolves undefined so the browser fallback wins.
 * Ported from jinpy666/dbx-plugin-ssh frontend/src/composables/
 * useSftpDownload.ts (probeLocalCapabilities). MIT License,
 * Copyright (c) 2026 jinpy.he. Modified: caches the promise and resolves it,
 * no reactive refs (the resolver below owns the decision).
 */
export function probeLocalCapabilities(): Promise<LocalCapabilities | undefined> {
  probeCache ??= invoke<LocalCapabilities>("local/capabilities", {}).catch(() => undefined);
  return probeCache;
}

let resolvedCache: Promise<DesktopLocalFileSystem> | undefined;

/**
 * The sidecar lane when it can save locally (Desktop), the browser lane
 * otherwise (Web/Docker mode). The Web degradation — no path input, picker
 * instead of the home tree — is the documented platform limitation
 * (NFR-1), not a bug.
 */
export function resolveLocalFs(): Promise<DesktopLocalFileSystem> {
  resolvedCache ??= probeLocalCapabilities().then((capabilities) =>
    capabilities?.canSaveLocal ? hostLocalFs() : createBrowserLocalFs(),
  );
  return resolvedCache;
}

/** Test seam: drop both caches so the next call re-probes. */
export function resetLocalFs(): void {
  probeCache = undefined;
  resolvedCache = undefined;
}

/**
 * Minimal structural slice of the File System Access API surface this
 * implementation needs, so tests can fake handles without a browser.
 */
export interface PickedDirectoryHandle {
  kind: "directory";
  name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<PickedDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<PickedFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<PickedDirectoryHandle | PickedFileHandle>;
}

export interface PickedFileHandle {
  kind: "file";
  name: string;
  getFile(): Promise<PickedFile>;
  createWritable?(options?: { keepExistingData?: boolean }): Promise<PickedWritable>;
}

export interface PickedFile {
  size: number;
  lastModified: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PickedWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

interface PickerWindow {
  showDirectoryPicker?(options?: { mode?: "read" | "readwrite" }): Promise<PickedDirectoryHandle>;
}

const BROWSE_UNAVAILABLE = "local browse is not available in this browser";

function pathSegments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function childUri(base: string, name: string): string {
  return `${base.endsWith("/") ? base : `${base}/`}${name}`;
}

function parentUri(path: string): string {
  const segments = pathSegments(path);
  return segments.length <= 1 ? "/" : `/${segments.slice(0, -1).join("/")}`;
}

function lastName(path: string): string {
  const segments = pathSegments(path);
  return segments[segments.length - 1] ?? "";
}

function sortEntriesDirsFirst(entries: SftpEntry[]): void {
  entries.sort(
    (left, right) =>
      Number(right.kind === "directory") - Number(left.kind === "directory") ||
      left.name.toLowerCase().localeCompare(right.name.toLowerCase()),
  );
}

async function entryExists(dir: PickedDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

/** True when any entry (file or directory) holds the name. */
async function nameTaken(dir: PickedDirectoryHandle, name: string): Promise<boolean> {
  if (await entryExists(dir, name)) return true;
  try {
    await dir.getDirectoryHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function writeThrough(handle: PickedFileHandle, bytes: Uint8Array): Promise<void> {
  const writable = await handle.createWritable?.();
  if (!writable) throw new Error("This browser cannot write into the picked directory");
  await writable.write(bytes);
  await writable.close();
}

/** Browser twin of the sidecar's uniquify: "stem (n).ext" on collision. */
async function writeUnique(
  dir: PickedDirectoryHandle,
  name: string,
  bytes: Uint8Array,
): Promise<PickedFileHandle> {
  let finalName = name;
  if (await entryExists(dir, name)) {
    const stemEnd = Math.max(name.lastIndexOf("."), 0);
    for (let index = 1; index < 1000; index += 1) {
      const candidate = `${name.slice(0, stemEnd)} (${index})${name.slice(stemEnd)}`;
      if (!(await entryExists(dir, candidate))) {
        finalName = candidate;
        break;
      }
    }
    if (finalName === name) throw new Error(`Too many conflicting names for ${name}`);
  }
  const handle = await dir.getFileHandle(finalName, { create: true });
  await writeThrough(handle, bytes);
  return handle;
}

/** The last download rung: the browser names the file and picks its own
 * download directory; nothing else is reachable in that mode. */
function anchorDownload(name: string, bytes: Uint8Array): string {
  // slice() hands Blob a standalone ArrayBuffer copy (BlobPart typing).
  const url = URL.createObjectURL(new Blob([bytes.slice()]));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url));
  return name;
}

/**
 * BrowserLocalFileSystem for Web/Docker mode: a picked root directory
 * (File System Access API) addressed with pseudo-paths ("/name/child"),
 * or a plain `<a download>` when even the picker is missing. Paths are
 * pane-relative; home() is always "/" so the pane still renders.
 */
export function createBrowserLocalFs(): DesktopLocalFileSystem {
  let root: Promise<PickedDirectoryHandle> | undefined;

  const pickRoot = (): Promise<PickedDirectoryHandle> => {
    const picker = (window as unknown as PickerWindow).showDirectoryPicker;
    if (!picker) return Promise.reject(new Error(BROWSE_UNAVAILABLE));
    // Cache the handle only on success: a cancelled picker must not wedge
    // every later call onto a permanently rejected promise.
    root ??= picker.call(window, { mode: "readwrite" }).catch((error: unknown) => {
      root = undefined;
      throw error;
    });
    return root;
  };

  const directoryAt = async (
    path: string,
    create: boolean,
  ): Promise<PickedDirectoryHandle> => {
    let dir = await pickRoot();
    for (const segment of pathSegments(path)) {
      dir = await dir.getDirectoryHandle(segment, { create });
    }
    return dir;
  };

  return {
    home: async () => "/",
    roots: async () => [{ name: "/", uri: "/", kind: "directory" as const }],
    list: async (path) => {
      const dir = await directoryAt(path, false);
      const entries: SftpEntry[] = [];
      for await (const handle of dir.values()) {
        const entry: SftpEntry = {
          name: handle.name,
          uri: childUri(path, handle.name),
          kind: handle.kind === "directory" ? "directory" : "file",
        };
        if (handle.kind === "file") {
          const file = await (handle as PickedFileHandle).getFile();
          entry.size = file.size;
          entry.modifiedAt = Math.floor(file.lastModified / 1000);
        }
        entries.push(entry);
      }
      sortEntriesDirsFirst(entries);
      return entries;
    },
    mkdir: async (path) => {
      await directoryAt(path, true);
    },
    rename: async (sourcePath, targetPath) => {
      if (!pathSegments(sourcePath).length || !pathSegments(targetPath).length) {
        throw new Error("Cannot rename the picked root directory");
      }
      const sourceParent = await directoryAt(parentUri(sourcePath), false);
      const sourceName = lastName(sourcePath);
      let file: PickedFileHandle;
      try {
        file = await sourceParent.getFileHandle(sourceName);
      } catch {
        // The API has no directory move; only the file lane is portable
        // (NFR-1 limitation, same as the Web path-input boundary).
        throw new Error("directory rename is not available in this browser");
      }
      const targetParent = await directoryAt(parentUri(targetPath), false);
      const targetName = lastName(targetPath);
      if (await nameTaken(targetParent, targetName)) {
        throw new Error(`Target already exists: ${targetPath}`);
      }
      const data = new Uint8Array(await (await file.getFile()).arrayBuffer());
      const target = await targetParent.getFileHandle(targetName, { create: true });
      await writeThrough(target, data);
      await sourceParent.removeEntry(sourceName, { recursive: true });
    },
    delete: async (path, recursive) => {
      if (!pathSegments(path).length) throw new Error("Cannot delete the picked root directory");
      const parent = await directoryAt(parentUri(path), false);
      await parent.removeEntry(lastName(path), { recursive });
    },
    read: async (path, offset, length) => {
      if (!pathSegments(path).length) throw new Error("Cannot read the picked root directory");
      const parent = await directoryAt(parentUri(path), false);
      const handle = await parent.getFileHandle(lastName(path));
      const buffer = await (await handle.getFile()).arrayBuffer();
      const start = Math.min(Math.max(offset, 0), buffer.byteLength);
      const end = Math.min(start + Math.max(length, 0), buffer.byteLength);
      return new Uint8Array(buffer.slice(start, end));
    },
    saveFile: async (name, bytes) => {
      if (!(window as unknown as PickerWindow).showDirectoryPicker) {
        return anchorDownload(name, bytes);
      }
      const base = await pickRoot();
      const handle = await writeUnique(base, name, bytes);
      return `/${handle.name}`;
    },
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

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
