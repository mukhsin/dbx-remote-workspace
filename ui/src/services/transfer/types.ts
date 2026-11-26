/**
 * Transfer queue domain types, adapted from jinpy666/dbx-plugin-ssh
 * (frontend/src/lib/transferQueue.ts, frontend/src/env.d.ts). MIT License,
 * Copyright (c) 2026 jinpy.he.
 * Modified from original: sessionId -> connectionId (M2 dispatch contract);
 * compression fields (gzip/lzpack), batchId, fileCount/currentFile (tree
 * downloads) and saveToLocal/localPath lanes cut (M2 contract);
 * TransferQueueStatus/paused scheduling types cut (concurrency scheduler is
 * not part of the M2 queue unit).
 */

export type TransferDirection = "upload" | "download";

/** Task lifecycle: queued -> running -> one terminal state. */
export type TransferStatus = "queued" | "running" | "completed" | "cancelled" | "failed";

/** Upload phases per the M2 progress contract: staging | uploading. */
export type TransferPhase = "staging" | "uploading";

/** One ledger row: the merge product of progress events and local transitions. */
export interface TransferTask {
  taskId: string;
  connectionId: string;
  direction: TransferDirection;
  fileName: string;
  size: number;
  transferred: number;
  status: TransferStatus;
  error?: string;
  /** Upload counts two counters (reference issue #60): staged = bytes buffered
   * into the local spool during `staging`; transferred only reflects the real
   * network push in `uploading`. */
  staged?: number;
  phase?: TransferPhase;
  /** First time this workbench saw the task (stable ordering anchor). */
  joinedAt?: number;
  /** Ack event is missing and the fallback ladder is polling (issue #237). */
  ackLagging?: boolean;
}

/** Raw `sftp/transfer/progress` event params (values untrusted until merged). */
export interface TransferProgressPayload {
  taskId?: unknown;
  connectionId?: unknown;
  direction?: unknown;
  fileName?: unknown;
  transferred?: unknown;
  size?: unknown;
  phase?: unknown;
  status?: unknown;
  error?: unknown;
}

/** Shape of `sftp/transfer/status` snapshots used by the watchdogs. */
export interface TransferStatusSnapshot {
  transferred?: unknown;
  status?: unknown;
  phase?: unknown;
  error?: unknown;
}

export interface UploadStartInfo {
  taskId: string;
  chunkSize: number;
  resumeOffset?: number;
}

export interface DownloadStartInfo {
  taskId: string;
  fileName: string;
  size: number;
}

/** `sftp/download/next` JSON envelope; bytes arrive on the binary channel. */
export interface DownloadNextInfo {
  taskId: string;
  offset: number;
  length: number;
  eof: boolean;
  fileName: string;
}

export interface UploadRequest {
  connectionId: string;
  fileName: string;
  remotePath: string;
  size: number;
  /** Reads the local source at offset; the engine spools it into 256 KiB frames. */
  readChunk: (offset: number, length: number) => Promise<Uint8Array>;
  /** Resume: backend validates the spool meta and continues after this prefix. */
  resumeTaskId?: string;
}

export interface DownloadRequest {
  connectionId: string;
  fileName: string;
  remotePath: string;
  /** Resume: start past the first `offset` bytes (backend stat-validates). */
  offset?: number;
}

/**
 * The transport the engine drives: JSON RPC, the upload binary channel, and
 * backend/binary event subscription. Tests inject fakes; production binds
 * the M1 plugin bridge (services/transfer/host.ts).
 */
export interface TransferTransport {
  invoke<T = unknown>(method: string, params?: unknown): Promise<T>;
  sendBinary(channel: string, data: Uint8Array): Promise<void>;
  /** Returns an unsubscribe function. */
  onEvent(listener: (event: TransferHostEvent) => void): () => void;
}

export type TransferHostEvent =
  | { kind: "event"; method: string; params: Record<string, unknown> }
  | { kind: "binary"; channel: string; data: Uint8Array };
