/**
 * Folder upload orchestration pure-function layer, vendored from jinpy666/
 * dbx-plugin-ssh (frontend/src/lib/folderUpload.ts). MIT License,
 * Copyright (c) 2026 jinpy.he.
 * Modified from original: the conflict-policy lane is cut (M2 uploads
 * overwrite and has no per-file precheck), dropping FolderUploadConflictMode
 * and folderUploadConflictAction. Kept: the `<input type="file"
 * webkitdirectory>` FileList planner (each File carries the non-standard
 * `webkitRelativePath`), which turns a selection into an upload plan: the
 * remote directory set (deduplicated, sorted by depth so parents come first)
 * plus per-file relative paths. Progress aggregation is also pure here. Zero
 * UI / zero sidecar dependencies.
 */

export interface FolderUploadFile {
  /** The browser's file name (last segment). */
  name: string;
  /** Path relative to the picked directory, `/` separated (includes the name); defaults to name. */
  relativePath: string;
  size: number;
}

export interface FolderUploadPlan<Source = unknown> {
  /**
   * Remote directories to ensure, relative to the picked root, depth
   * ascending (parents before children); deduplicated. Call createDirectory
   * in order and skip failures that mean "already exists".
   */
  directories: string[];
  /**
   * Files to upload (empty path segments skipped); relativePath points inside
   * the picked root. `source` preserves the original input entry: files are a
   * filtered subset of the entries and may be shorter, so consumers must get
   * attachments like readChunk back through `source`; pairing by array index
   * misaligns the whole plan after the first skip (A's bytes under B's name).
   */
  files: Array<{ name: string; relativePath: string; size: number; source: Source }>;
  /** Total bytes (progress denominator). */
  totalBytes: number;
}

export interface FolderUploadProgress {
  /** Remote directories ensured so far (created or already present). */
  directoriesDone: number;
  directoriesTotal: number;
  /** Files finished (or skipped) so far. */
  filesDone: number;
  filesTotal: number;
  /** Byte total of finished files (failed items excluded). */
  bytesDone: number;
  totalBytes: number;
  /** Relative path of the file currently transferring (progress line). */
  currentFile: string;
}

export function createFolderUploadProgress(plan: FolderUploadPlan): FolderUploadProgress {
  return {
    directoriesDone: 0,
    directoriesTotal: plan.directories.length,
    filesDone: 0,
    filesTotal: plan.files.length,
    bytesDone: 0,
    totalBytes: plan.totalBytes,
    currentFile: "",
  };
}

/** Returns new state (pure): advance one directory. */
export function advanceFolderUploadDirectories(state: FolderUploadProgress): FolderUploadProgress {
  return { ...state, directoriesDone: Math.min(state.directoriesDone + 1, state.directoriesTotal) };
}

/** Returns new state (pure): one file finished (bytes count) or skipped (they do not). */
export function settleFolderUploadFile(state: FolderUploadProgress, update: { file: FolderUploadFile; ok: boolean }): FolderUploadProgress {
  return {
    ...state,
    filesDone: Math.min(state.filesDone + 1, state.filesTotal),
    bytesDone: state.bytesDone + (update.ok ? Math.max(0, update.file.size) : 0),
  };
}

export function folderUploadPercent(state: FolderUploadProgress): number {
  const steps = state.directoriesTotal + state.filesTotal;
  if (steps <= 0) return 0;
  const done = Math.min(state.directoriesDone + state.filesDone, steps);
  return Math.round((done / steps) * 100);
}

/**
 * Builds an upload plan from the FileList of `<input webkitdirectory>`.
 * - Missing `webkitRelativePath` falls back to `webkitdirectory-root/<name>`
 *   (should not happen, but the degraded path still uploads, no file lost);
 * - Windows backslashes normalize to `/`;
 * - Empty segments (`a//b`) and `.` skip; `..` pops one segment
 *   (stack resolution, ignored when the stack is empty);
 * - The first segment is the picked root name: the directory set INCLUDES the
 *   root segment (the remote keeps a `<rootname>/...` tree, same semantics as
 *   directory downloads: the tree lands under one layer named after the
 *   picked directory).
 * - Every intermediate directory derived from a file's relative path joins
 *   the directories set (deduplicated, depth ascending).
 */
export function buildFolderUploadPlan<Source extends { name: string; relativePath: string; size: number }>(entries: readonly Source[]): FolderUploadPlan<Source> {
  const directorySet = new Set<string>();
  const files: Array<{ name: string; relativePath: string; size: number; source: Source }> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const name = String(entry.name || "").trim();
    if (!name) continue;
    const segments = normalizeRelativeSegments(entry.relativePath);
    // The last segment must be the file name itself; entries whose normalized
    // path disagrees (malformed input) are skipped.
    if (!segments.length || segments[segments.length - 1] !== name) continue;
    const dirSegments = segments.slice(0, -1);
    for (let depth = 1; depth <= dirSegments.length; depth += 1) {
      directorySet.add(dirSegments.slice(0, depth).join("/"));
    }
    files.push({ name, relativePath: segments.join("/"), size: Number.isFinite(entry.size) && entry.size > 0 ? Math.floor(entry.size) : 0, source: entry });
    totalBytes += Math.max(0, Math.floor(Number(entry.size) || 0));
  }
  return { directories: sortDirectoryPaths(directorySet), files, totalBytes };
}

/** Relative path -> legal segment sequence; empty and `.` skip, `..` pops (ignored on empty stack). */
function normalizeRelativeSegments(relativePath: string): string[] {
  const raw = String(relativePath || "").trim();
  if (!raw) return [];
  // webkitdirectory on Windows yields backslash-separated relative paths; normalize first.
  const segments: string[] = [];
  for (const segment of raw.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

/** Depth ascending (parents before children), then lexicographic for deterministic, testable output. */
function sortDirectoryPaths(paths: Iterable<string>): string[] {
  return [...paths].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    return depth !== 0 ? depth : left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Completion summary -> numbers for the status line. A run with skips or
 * failures still counts as completed (same semantics as directory download
 * outcomes); failed/skipped counts ride along in the trailing note.
 */
export interface FolderUploadOutcome {
  fileCount: number;
  uploaded: number;
  skipped: number;
  failed: number;
  directories: number;
}

export function folderUploadOutcome(state: FolderUploadProgress, skipped: number, failed: number): FolderUploadOutcome {
  return {
    fileCount: state.filesTotal,
    uploaded: Math.max(0, state.filesDone - skipped - failed),
    skipped: Math.max(0, skipped),
    failed: Math.max(0, failed),
    directories: state.directoriesDone,
  };
}
