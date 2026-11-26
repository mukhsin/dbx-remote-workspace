/**
 * Drag-drop entry traversal (web/DOM lane), vendored from jinpy666/dbx-plugin-ssh
 * (frontend/src/lib/dropEntries.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: header rewritten; logic identical. `dataTransfer.items`
 * walked through `webkitGetAsEntry` collects files recursively (folder trees
 * included) into a manifest with relative paths; the consumer feeds it to the
 * folder-upload pipeline. Zero UI / zero sidecar dependencies.
 *
 * Two hard constraints:
 * - `webkitGetAsEntry()` must be called synchronously inside the drop handler
 *   (the DataTransferItemList dies once the event yields), so root collection
 *   (collectDropRootEntries) and traversal (scanDroppedEntries) split into a
 *   sync and an async step;
 * - `webkitGetAsEntry` is a Chromium-family extension; when it is missing
 *   (old engines / partial hosts) collectDropRootEntries returns null and the
 *   caller falls back to `dataTransfer.files`.
 */

export interface DroppedFileEntry {
  file: File;
  /** Path relative to the drop root (`/` separated, including the file name). */
  relativePath: string;
}

export interface DroppedScan {
  entries: DroppedFileEntry[];
  /** Directory count among the dropped items (>0 means folder semantics). */
  directories: number;
}

// Traversal guards (same magnitude as the backend tree scan; collection stops
// at the limits and continues with what it has).
const MAX_FILES = 50_000;
const MAX_DEPTH = 64;

/** Minimal structural face of a DOM FileSystemEntry (the test-double shape). */
export interface DropRootEntry {
  isFile: boolean;
  isDirectory: boolean;
  fullPath: string;
  name: string;
  file?: (success: (file: File) => void, failure?: (error: unknown) => void) => void;
  createReader?: () => { readEntries: (success: (entries: DropRootEntry[]) => void, failure?: (error: unknown) => void) => void };
}

/** Minimal structural face of a DataTransferItem (kind + webkitGetAsEntry only). */
export interface DropEntryItem {
  kind: string;
  webkitGetAsEntry?: () => DropRootEntry | null;
}

/**
 * Collects drop root entries synchronously inside the event handler. Returns
 * null = the environment has no webkitGetAsEntry (caller falls back to the
 * files lane); an empty array = the API exists but no file items (plain
 * text/element drag).
 */
export function collectDropRootEntries(items: ArrayLike<DropEntryItem> | null | undefined): DropRootEntry[] | null {
  if (!items) return null;
  const roots: DropRootEntry[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== "file") continue;
    const getEntry = item.webkitGetAsEntry;
    if (typeof getEntry !== "function") return null;
    const entry = getEntry.call(item);
    if (entry) roots.push(entry);
  }
  return roots;
}

/** Walks the drop roots into a file manifest (folder members keep full relative paths). */
export async function scanDroppedEntries(roots: readonly DropRootEntry[]): Promise<DroppedScan> {
  const entries: DroppedFileEntry[] = [];
  let directories = 0;
  for (const root of roots) {
    if (root.isDirectory) directories += 1;
    await collectEntry(root, entries);
  }
  return { entries, directories };
}

/** Chromium convention: fullPath starts with `/`; strip it for the relative path. */
function relativePathOf(entry: DropRootEntry): string {
  return entry.fullPath.replace(/^\//, "");
}

async function collectEntry(entry: DropRootEntry, out: DroppedFileEntry[], depth = 0): Promise<void> {
  if (out.length >= MAX_FILES) return;
  if (entry.isFile) {
    const read = entry.file;
    if (typeof read !== "function") return;
    try {
      const file = await new Promise<File | null>((resolve) => {
        read.call(entry, (file) => resolve(file), () => resolve(null));
      });
      if (file) out.push({ file, relativePath: relativePathOf(entry) || entry.name });
    } catch {
      // One unreadable entry must not block the batch (each upload reports its own error).
    }
    return;
  }
  if (!entry.isDirectory || typeof entry.createReader !== "function") return;
  if (depth >= MAX_DEPTH) return;
  const reader = entry.createReader();
  // readEntries returns at most 100 per call; an empty batch ends the directory.
  for (;;) {
    if (out.length >= MAX_FILES) return;
    const batch = await new Promise<DropRootEntry[]>((resolve) => {
      reader.readEntries((entries) => resolve(entries), () => resolve([]));
    });
    if (!batch.length) return;
    for (const child of batch) {
      await collectEntry(child, out, depth + 1);
    }
  }
}
