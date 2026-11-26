/**
 * Download/save sink ladder (PLAN_M5 decision 2). Ported from
 * jinpy666/dbx-plugin-ssh frontend/src/composables/useSftpDownload.ts
 * (downloadEntry's sink selection + saveHostFile). MIT License,
 * Copyright (c) 2026 jinpy.he. Modified: bytes arrive fully in memory from
 * the transfer engine, so the ladder writes them out instead of pumping
 * sftp/download/next; the sidecar lane only takes the 4 MiB inline cap
 * (backend LOCAL_SAVE_MAX_BYTES); cancellation is one module-level active
 * run, not a transfer-task registry.
 *
 * Ladder, evaluated in order:
 *   sidecar      capabilities.canSaveLocal and <= 4 MiB -> local/saveFile
 *                (lands in the host's Downloads dir)
 *   fileTransfer window.dbxPlugin.fileTransfer          -> chunked bridge
 *                write, 256 KiB slices, no size cap
 *   hostSave     window.dbxPlugin.saveFile              -> single-shot host
 *                save, capped at 512 MiB
 *   browser      otherwise -> File System Access picker, or <a download>
 */

import type { DbxPluginFileTransferApi } from "../lib/types";
import { createBrowserLocalFs, hostLocalFs, probeLocalCapabilities } from "./localFs";
import { TRANSFER_CHUNK_SIZE } from "./transfer/constants";

/** The sidecar's local/saveFile inline cap (backend LOCAL_SAVE_MAX_BYTES);
 * larger downloads must ride a chunked lane. */
export const SIDECAR_SAVE_MAX_BYTES = 4 * 1024 * 1024;

/** Host single-shot save cap (the bridge's own MAX_BRIDGE_SAVE_BYTES); on
 * the memory-backed lanes it doubles as the large-download warning. */
export const HOST_SAVE_MAX_BYTES = 512 * 1024 * 1024;

export type DownloadSink = "sidecar" | "fileTransfer" | "hostSave" | "browser";

export interface SinkOutcome {
  sink: DownloadSink;
  /** Where the bytes landed, when the sink reports a path. */
  path?: string;
}

/** The one in-flight fileTransfer run, so cancelDownload() can find it. */
let activeBridgeRun: {
  fileTransfer: DbxPluginFileTransferApi;
  handleId: string;
  cancelled: boolean;
} | undefined;

/** Abort the in-flight fileTransfer write loop and let the host drop the
 * partial file. No-op when no bridge download is running. */
export function cancelDownload(): void {
  const run = activeBridgeRun;
  if (!run) return;
  run.cancelled = true;
  void run.fileTransfer.cancel(run.handleId).catch(() => undefined);
}

/** Test seam: drop the module state (mirrors resetLocalFs). */
export function resetDownload(): void {
  activeBridgeRun = undefined;
}

export async function saveDownload(name: string, bytes: Uint8Array): Promise<SinkOutcome> {
  const capabilities = await probeLocalCapabilities();
  if (capabilities?.canSaveLocal && bytes.byteLength <= SIDECAR_SAVE_MAX_BYTES) {
    const path = await hostLocalFs().saveFile(name, bytes);
    return { sink: "sidecar", path };
  }

  const fileTransfer = window.dbxPlugin?.fileTransfer;
  if (fileTransfer) return saveViaFileTransfer(fileTransfer, name, bytes);

  const api = window.dbxPlugin;
  if (api?.saveFile) {
    rejectOverHostCap(name, bytes.byteLength);
    const saved = await api.saveFile(
      { fileName: name, contentType: "application/octet-stream" },
      bytes,
    );
    if (!saved) throw new Error("Save cancelled in the host dialog");
    return { sink: "hostSave", path: saved.path };
  }

  rejectOverHostCap(name, bytes.byteLength);
  const path = await createBrowserLocalFs().saveFile(name, bytes);
  return { sink: "browser", path };
}

/** Failure here surfaces through the store's download-failed notice, which
 * is the documented user-visible warning for the memory-backed lanes. */
function rejectOverHostCap(name: string, size: number): void {
  if (size <= HOST_SAVE_MAX_BYTES) return;
  const mib = (value: number): string => `${Math.round(value / (1024 * 1024))} MiB`;
  throw new Error(
    `Cannot save ${name} (${mib(size)}): the browser save path caps at ${mib(HOST_SAVE_MAX_BYTES)}`,
  );
}

async function saveViaFileTransfer(
  fileTransfer: DbxPluginFileTransferApi,
  name: string,
  bytes: Uint8Array,
): Promise<SinkOutcome> {
  // beginSave opens the host's native save dialog; null is the user
  // cancelling it, which aborts the whole download (reference behavior).
  const target = await fileTransfer.beginSave({ name, size: bytes.byteLength });
  if (!target) throw new Error("Save cancelled in the host dialog");
  const run = { fileTransfer, handleId: target.handleId, cancelled: false };
  activeBridgeRun = run;
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      if (run.cancelled) throw new Error("Download cancelled");
      // slice() hands the bridge a standalone buffer: postMessage's transfer
      // list rejects Uint8Array views (reference standaloneBuffer.ts).
      const payload = bytes.slice(offset, offset + TRANSFER_CHUNK_SIZE);
      const write = await fileTransfer.write(target.handleId, offset, payload.buffer);
      offset = write.nextOffset;
    }
    await fileTransfer.finish(target.handleId);
    return { sink: "fileTransfer" };
  } catch (cause) {
    // Never leave a partial host file behind (reference cancels the handle
    // on every failure path).
    await fileTransfer.cancel(target.handleId).catch(() => undefined);
    throw cause;
  } finally {
    if (activeBridgeRun === run) activeBridgeRun = undefined;
  }
}
