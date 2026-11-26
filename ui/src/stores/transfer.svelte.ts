/**
 * Svelte 5 store over the transfer queue engine, mirroring the
 * stores/connection.svelte.ts pattern: a $state singleton plus functions.
 * The engine is framework-free; this file is the only reactive surface.
 */

import { TransferEngine } from "../services/transfer/engine";
import { pluginTransport } from "../services/transfer/host";
import type { DownloadRequest, TransferTask, UploadRequest } from "../services/transfer/types";

export const transferQueue = $state({
  tasks: [] as TransferTask[],
});

let engine: TransferEngine | undefined;

export function transferEngine(): TransferEngine {
  if (!engine) {
    engine = new TransferEngine(pluginTransport(), sync);
  }
  return engine;
}

function sync(): void {
  if (engine) transferQueue.tasks = engine.tasks();
}

export function enqueueUpload(req: UploadRequest): Promise<void> {
  return transferEngine().enqueueUpload(req);
}

export function enqueueDownload(req: DownloadRequest): Promise<Uint8Array> {
  return transferEngine().enqueueDownload(req);
}

export function cancelTransfer(taskId: string, reason?: string): Promise<void> {
  return transferEngine().cancelTransfer(taskId, reason);
}
