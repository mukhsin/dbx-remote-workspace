/**
 * Batch upload pure-function layer, vendored from jinpy666/dbx-plugin-ssh
 * (frontend/src/lib/batchUpload.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: the multi-target session lane is cut (M2 uploads
 * into the one connected session), dropping BatchUploadRow/Summary,
 * summarizeBatchUploadRows, shouldAutoDismissBatchUpload, the
 * selectableUploadTargets filter and the BatchUploadPolicy conflict type (M2
 * uploads overwrite, matching the sidecar's no-precheck contract). Kept: the
 * remote-directory normalizer, path join and the local selection-set helpers
 * the file picker uses.
 */

export interface BatchUploadFile {
  /** List key (the same file can be picked twice; name alone is not a key). */
  id: string;
  name: string;
  size: number;
  file: File;
}

/**
 * Normalizes an upload target directory: the sidecar's normalize_remote_path
 * only accepts absolute paths (a bare `~` would become a literal directory
 * name), so common spellings become absolute on the UI side:
 *   ""/"~"      -> the remote home directory (falls back to / when unknown)
 *   "~/sub"     -> <home>/sub
 *   "tmp"       -> /tmp (no leading slash resolves relative to the root)
 * Trailing slashes go (except on the root); runs of inner slashes collapse.
 */
export function resolveUploadDir(raw: string, home?: string): string {
  const root = (home ?? "").trim() || "/";
  let value = (raw ?? "").trim();
  if (!value) value = root;
  if (value === "~") value = root;
  else if (value.startsWith("~/")) value = `${root === "/" ? "" : root.replace(/\/+$/, "")}/${value.slice(2)}`;
  else if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/\/{2,}/g, "/");
  return value === "/" ? value : value.replace(/\/+$/, "");
}

/** Directory + file name -> remote path (the directory is already absolute, see resolveUploadDir). */
export function joinUploadPath(dir: string, name: string): string {
  const base = dir === "/" ? "" : dir.replace(/\/+$/, "");
  return `${base}/${name.replace(/^\/+/, "")}`;
}

/** Append selection: same name and size means the same file (re-picking produces no duplicate rows). */
export function addBatchUploadFiles(existing: BatchUploadFile[], incoming: BatchUploadFile[]): BatchUploadFile[] {
  const seen = new Set(existing.map((entry) => `${entry.name}\u0000${entry.size}`));
  const merged = [...existing];
  for (const entry of incoming) {
    const key = `${entry.name}\u0000${entry.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

export function removeBatchUploadFile(files: BatchUploadFile[], id: string): BatchUploadFile[] {
  return files.filter((entry) => entry.id !== id);
}

/** Total bytes of the selected files (status line; 0 means nothing selected). */
export function batchUploadTotalBytes(files: BatchUploadFile[]): number {
  return files.reduce((total, entry) => total + (Number.isFinite(entry.size) ? entry.size : 0), 0);
}
