/**
 * Dual-pane browser store, mirroring the stores/connection.svelte.ts pattern:
 * a $state singleton plus functions. One writer for both pane states; the
 * transfer ledger stays owned by the U7 engine and the remote bytes by the
 * backend. The inline-vs-queue decision lives in exactly one place here
 * (`usesInlineWrite`), per the M2 contract that files over 1 MiB MUST take the
 * chunked queue.
 */

import { SessionState } from "../lib/types";
import type { SftpEntry } from "../lib/types";
import { resolveUploadDir, joinUploadPath } from "../lib/batchUpload";
import {
  buildFolderUploadPlan,
  createFolderUploadProgress,
  advanceFolderUploadDirectories,
  settleFolderUploadFile,
  folderUploadOutcome,
  type FolderUploadProgress,
} from "../lib/folderUpload";
import { collectDropRootEntries, scanDroppedEntries } from "../lib/dropEntries";
import { filesFromClipboard } from "../lib/clipboardFiles";
import { planHostFileDrop } from "../lib/hostFileDrop";
import { usesInlineWrite } from "../services/transfer/constants";
import { saveDownload } from "../services/download";
import { LOCAL_ROOTS, joinLocalPath, normalizeLocalPath } from "../services/localPath";
import { t } from "../lib/i18n";
import { enqueueDownload, enqueueUpload } from "./transfer.svelte";
import { connection } from "./connection.svelte";
import * as sftp from "../services/sftp";
import { resolveLocalFs } from "../services/localFs";

export type PaneSide = "remote" | "local";

export type PaneEditing =
  | { mode: "mkdir"; name: string }
  | { mode: "rename"; uri: string; name: string };

export interface PaneState {
  home: string;
  path: string;
  entries: SftpEntry[];
  loading: boolean;
  error: string;
  /** Selected entry uri ("" = nothing selected). */
  selectedUri: string;
  editing: PaneEditing | null;
}

function emptyPane(): PaneState {
  return { home: "", path: "/", entries: [], loading: false, error: "", selectedUri: "", editing: null };
}

export const panes = $state({
  remote: emptyPane(),
  local: emptyPane(),
  active: "remote" as PaneSide,
  initialized: false,
  /** Folder-upload progress line; null when idle. */
  folderProgress: null as FolderUploadProgress | null,
  /** Last completed-action line (uploads, downloads, failures). */
  notice: "",
});

function paneOf(side: PaneSide): PaneState {
  return side === "remote" ? panes.remote : panes.local;
}

function connectionId(): string {
  if (!connection.connectionId) throw new Error("Not connected");
  return connection.connectionId;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setEditing(side: PaneSide, editing: PaneEditing | null): void {
  paneOf(side).editing = editing;
}

// ---- listing ----

/** Side-aware path resolution: the remote lane stays POSIX (the U1
 * normalizer), the local lane speaks desktop paths ("D:\Code") so Windows
 * drives survive; empty input is the local roots view. */
function resolvePaneDir(side: PaneSide, raw: string): string {
  return side === "remote" ? resolveUploadDir(raw, paneOf(side).home || undefined) : normalizeLocalPath(raw);
}

async function listLocalPane(resolved: string): Promise<SftpEntry[]> {
  const localFs = await resolveLocalFs();
  return resolved === LOCAL_ROOTS ? localFs.roots() : localFs.list(resolved);
}

async function loadDir(side: PaneSide, path: string): Promise<void> {
  const pane = paneOf(side);
  const resolved = resolvePaneDir(side, path);
  pane.loading = true;
  pane.error = "";
  try {
    const entries =
      side === "remote" ? (await sftp.sftpList(connectionId(), resolved)).entries : await listLocalPane(resolved);
    pane.path = resolved;
    pane.entries = entries;
    pane.selectedUri = "";
  } catch (error) {
    pane.error = messageOf(error);
  } finally {
    pane.loading = false;
  }
}

export async function initPanes(): Promise<void> {
  if (panes.initialized) return;
  panes.initialized = true;
  try {
    const home = (await sftp.sftpHome(connectionId())).path;
    panes.remote.home = home;
    await loadDir("remote", home);
  } catch (error) {
    panes.remote.error = messageOf(error);
  }
  try {
    const home = await (await resolveLocalFs()).home();
    panes.local.home = home;
    await loadDir("local", home);
  } catch (error) {
    panes.local.error = messageOf(error);
  }
}

export function activate(side: PaneSide): void {
  panes.active = side;
}

export function navigate(side: PaneSide, rawPath: string): Promise<void> {
  return loadDir(side, rawPath);
}

export function refreshPane(side: PaneSide): Promise<void> {
  return loadDir(side, paneOf(side).path);
}

export function selectEntry(side: PaneSide, uri: string): void {
  const pane = paneOf(side);
  pane.selectedUri = pane.selectedUri === uri ? "" : uri;
}

/** Double-click: directories open, remote plain files go to the editor
 * opener (FR-2.2) or download when none is installed; symlinks and the
 * local pane keep the download behavior. Context-menu download is routed
 * separately in FileBrowser and is unaffected. */
export function openEntry(side: PaneSide, entry: SftpEntry): void {
  if (entry.kind === "directory") {
    void navigate(side, entry.uri);
    return;
  }
  if (side !== "remote") return;
  if (entry.kind === "file" && remoteFileOpener) {
    remoteFileOpener(entry);
    return;
  }
  void downloadEntry(entry);
}

let remoteFileOpener: ((entry: SftpEntry) => void) | undefined;

export function setRemoteFileOpener(fn: (entry: SftpEntry) => void): void {
  remoteFileOpener = fn;
}

// ---- entry operations ----

export function startMkdir(side: PaneSide): void {
  setEditing(side, { mode: "mkdir", name: "" });
}

export function startRename(side: PaneSide, entry: SftpEntry): void {
  setEditing(side, { mode: "rename", uri: entry.uri, name: entry.name });
}

export function cancelEditing(side: PaneSide): void {
  setEditing(side, null);
}

export async function commitEditing(side: PaneSide): Promise<void> {
  const pane = paneOf(side);
  const editing = pane.editing;
  if (!editing) return;
  const name = editing.name.trim();
  if (!name || name.includes("/")) return;
  const parent = resolvePaneDir(side, pane.path);
  if (side === "local" && parent === LOCAL_ROOTS) {
    pane.error = t("browser.error.noDirectory");
    return;
  }
  try {
    if (editing.mode === "mkdir") {
      const path = side === "remote" ? joinUploadPath(parent, name) : joinLocalPath(parent, name);
      if (side === "remote") await sftp.sftpMkdir(connectionId(), path);
      else await (await resolveLocalFs()).mkdir(path);
    } else {
      const source = editing.uri;
      const target = side === "remote" ? joinUploadPath(parent, name) : joinLocalPath(parent, name);
      if (side === "remote") await sftp.sftpRename(connectionId(), source, target);
      else await (await resolveLocalFs()).rename(source, target);
    }
    setEditing(side, null);
    await refreshPane(side);
  } catch (error) {
    pane.error = messageOf(error);
  }
}

export async function deleteEntry(side: PaneSide, entry: SftpEntry): Promise<void> {
  const pane = paneOf(side);
  try {
    if (side === "remote") await sftp.sftpDelete(connectionId(), entry.uri, entry.kind === "directory");
    else await (await resolveLocalFs()).delete(entry.uri, entry.kind === "directory");
    pane.selectedUri = "";
    await refreshPane(side);
  } catch (error) {
    pane.error = messageOf(error);
  }
}

export function copyPath(entry: SftpEntry): void {
  panes.notice = entry.uri;
  void navigator.clipboard?.writeText(entry.uri).catch(() => undefined);
}

// ---- transfers ----

/**
 * The single policy decision point: at or under the 1 MiB inline cap a file
 * goes through plain `sftp/write` (the M1-style lane); anything larger MUST
 * go through the U7 chunked queue.
 */
async function uploadOne(id: string, file: File, remotePath: string): Promise<void> {
  if (usesInlineWrite(file.size)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await sftp.sftpWrite(id, remotePath, bytes);
    return;
  }
  await enqueueUpload({
    connectionId: id,
    fileName: file.name,
    remotePath,
    size: file.size,
    readChunk: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  });
}

/** Flat file set (picker or drop) into the remote cwd. */
export async function uploadFiles(files: File[]): Promise<void> {
  if (!files.length) return;
  const id = connectionId();
  const failed: string[] = [];
  for (const file of files) {
    try {
      await uploadOne(id, file, joinUploadPath(panes.remote.path, file.name));
    } catch (error) {
      failed.push(`${file.name}: ${messageOf(error)}`);
    }
  }
  await refreshPane("remote");
  panes.notice = failed.length ? `${failed.length} upload(s) failed: ${failed[0]}` : `Uploaded ${files.length} file(s)`;
}

/** Context-menu upload of a file listed in the local pane (left side): the
 * bytes come through the local seam, since the pane has no DOM File for it.
 * Small files take the inline write; larger ones ride the chunked queue. */
export async function uploadLocalEntry(entry: SftpEntry): Promise<void> {
  if (entry.kind !== "file") return;
  panes.notice = "";
  try {
    const id = connectionId();
    const localFs = await resolveLocalFs();
    const size = entry.size ?? 0;
    const remotePath = joinUploadPath(panes.remote.path, entry.name);
    if (usesInlineWrite(size)) {
      const bytes = await localFs.read(entry.uri, 0, size);
      await sftp.sftpWrite(id, remotePath, bytes);
    } else {
      await enqueueUpload({
        connectionId: id,
        fileName: entry.name,
        remotePath,
        size,
        readChunk: (offset, length) => localFs.read(entry.uri, offset, length),
      });
    }
    await refreshPane("remote");
    panes.notice = `Uploaded ${entry.name}`;
  } catch (error) {
    panes.notice = `Upload failed: ${entry.name}: ${messageOf(error)}`;
  }
}

interface UploadSource {
  file: File;
  relativePath: string;
}

/** Folder pipeline: mkdir the plan's directories in depth order, then per-file uploads. */
async function runFolderUpload(id: string, sources: UploadSource[]): Promise<void> {
  const plan = buildFolderUploadPlan(
    sources.map((source) => ({ name: source.file.name, relativePath: source.relativePath, size: source.file.size, file: source.file })),
  );
  if (!plan.files.length && !plan.directories.length) return;
  const root = panes.remote.path;
  let failed = 0;
  panes.folderProgress = createFolderUploadProgress(plan);
  try {
    for (const dir of plan.directories) {
      try {
        await sftp.sftpMkdir(id, joinUploadPath(root, dir));
      } catch (error) {
        // "already exists" is the plan's idempotent no-op; anything else aborts.
        if (!/exists/i.test(messageOf(error))) throw error;
      }
      panes.folderProgress = advanceFolderUploadDirectories(panes.folderProgress!);
    }
    for (const entry of plan.files) {
      panes.folderProgress!.currentFile = entry.relativePath;
      try {
        await uploadOne(id, entry.source.file, joinUploadPath(root, entry.relativePath));
        panes.folderProgress = settleFolderUploadFile(panes.folderProgress!, { file: entry, ok: true });
      } catch {
        failed += 1;
        panes.folderProgress = settleFolderUploadFile(panes.folderProgress!, { file: entry, ok: false });
      }
    }
    const outcome = folderUploadOutcome(panes.folderProgress!, 0, failed);
    panes.notice = failed
      ? `Folder upload finished with ${failed} failure(s) of ${outcome.fileCount}`
      : `Folder uploaded: ${outcome.uploaded} file(s), ${outcome.directories} directorie(s)`;
  } catch (error) {
    panes.notice = `Folder upload failed: ${messageOf(error)}`;
  } finally {
    panes.folderProgress = null;
    await refreshPane("remote");
  }
}

/** Folder picker: FileList entries carry webkitRelativePath. */
export function uploadPickedFolder(files: File[]): void {
  if (!files.length) return;
  void runFolderUpload(
    connectionId(),
    files.map((file) => ({ file, relativePath: file.webkitRelativePath || `webkitdirectory-root/${file.name}` })),
  );
}

export async function downloadEntry(entry: SftpEntry): Promise<void> {
  panes.notice = "";
  try {
    const bytes = await enqueueDownload({
      connectionId: connectionId(),
      fileName: entry.name,
      remotePath: entry.uri,
    });
    const outcome = await saveDownload(entry.name, bytes);
    panes.notice =
      outcome.sink === "sidecar"
        ? `Downloaded ${entry.name} -> ${outcome.path}`
        : outcome.sink === "fileTransfer"
          ? `Downloaded ${entry.name} via host bridge`
          : `Downloaded ${entry.name} (browser save)`;
    await refreshPane("local");
  } catch (error) {
    panes.notice = `Download failed: ${entry.name}: ${messageOf(error)}`;
  }
}

// ---- drag-drop and paste intake ----

export function handlePaneDrop(side: PaneSide, event: DragEvent): void {
  event.preventDefault();
  activate(side);
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (side === "local") {
    // The mock local store takes flat OS file drops; folders are skipped.
    void saveFilesToLocal(files);
    return;
  }
  const decision = planHostFileDrop({
    files: files.length,
    connected: connection.state === SessionState.Connected,
    canWrite: true,
  });
  if (decision.kind === "ignore") return;
  const roots = collectDropRootEntries(event.dataTransfer?.items);
  if (roots === null) {
    void uploadFiles(files);
    return;
  }
  void scanDroppedEntries(roots).then((scan) => {
    if (scan.entries.length === 0) {
      // Synthetic drops (test drivers) and some hosts hand out entries whose
      // file() never resolves; the plain files list is the honest fallback.
      if (files.length) void uploadFiles(files);
      return;
    }
    if (scan.directories > 0) {
      void runFolderUpload(
        connectionId(),
        scan.entries.map((entry) => ({ file: entry.file, relativePath: entry.relativePath })),
      );
    } else {
      void uploadFiles(scan.entries.map((entry) => entry.file));
    }
  });
}

async function saveFilesToLocal(files: File[]): Promise<void> {
  if (!files.length) return;
  const failed: string[] = [];
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await (await resolveLocalFs()).saveFile(file.name, bytes);
    } catch (error) {
      failed.push(`${file.name}: ${messageOf(error)}`);
    }
  }
  await refreshPane("local");
  panes.notice = failed.length ? `${failed.length} save(s) failed: ${failed[0]}` : `Saved ${files.length} file(s) locally`;
}

export function handlePanePaste(event: ClipboardEvent): void {
  const files = filesFromClipboard(event.clipboardData);
  if (files.length) void uploadFiles(files);
}
