/**
 * Transfer queue state machine, ported from jinpy666/dbx-plugin-ssh
 * (frontend/src/composables/useTransferQueue.ts: task ledger, upload loop
 * L438-463, ack-loss ladder L487-533, completion watchdog L246-254, terminal
 * settle L204-212, cancel path L558-586, retention ring L150-199;
 * frontend/src/composables/useSftpDownload.ts download walk). MIT License,
 * Copyright (c) 2026 jinpy.he.
 * Modified from original: framework-free (Vue reactive cut; a Svelte 5 store
 * wrapper mirrors the ledger instead); sessionId -> connectionId; compression
 * lanes, multistream, pause/resume, duplicate-policy precheck, tree/batch
 * lanes, speed sampling and transfer-history cut (M2 contract); the ack-loss
 * ladder re-sends the chunk frame on each rung while the offset is unlanded
 * (reference only polls status) because the M2 sidecar rejects duplicate
 * offsets, so a resend happens only after the poll proves the first frame
 * never landed; cancel checks the cancelled set before every frame send so a
 * cancel racing readChunk cannot push one extra frame; the upload loop sets
 * `running` locally so the ledger is accurate even if progress events are
 * lost; cancelTransfer rethrows backend failures instead of routing to a UI
 * toast.
 */

import {
  COMPLETION_WATCHDOG_MAX_MS,
  COMPLETION_WATCHDOG_STEPS_MS,
  DOWNLOAD_CHUNK_TIMEOUT_MS,
  TERMINAL_TASK_RETENTION_MS,
  TERMINAL_TASK_RING_LIMIT,
  TRANSFER_CHUNK_SIZE,
  UPLOAD_ACK_LADDER_MS,
} from "./constants";
import { encodeUploadFrame, readU64BE } from "./frame";
import {
  cancelledError,
  isTerminalStatus,
  mergeTransferProgress,
  normalizeTransferStatus,
  sortTransferTasks,
  transferCancelReason,
  TRANSFER_TERMINAL_CODE,
} from "./ledger";
import type {
  DownloadNextInfo,
  DownloadRequest,
  DownloadStartInfo,
  TransferHostEvent,
  TransferStatusSnapshot,
  TransferTask,
  TransferTransport,
  UploadRequest,
  UploadStartInfo,
} from "./types";

type Timer = ReturnType<typeof setTimeout>;

interface UploadAckWaiter {
  nextOffset: number;
  frame: Uint8Array;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: Timer;
}

interface CompletionWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  watchdog: Timer;
}

interface DownloadChunkWaiter {
  offset: number;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: Timer;
}

export class TransferEngine {
  readonly #transport: TransferTransport;
  readonly #onChange: () => void;
  readonly #tasks = new Map<string, TransferTask>();
  readonly #ackWaiters = new Map<string, UploadAckWaiter>();
  readonly #completionWaiters = new Map<string, CompletionWaiter>();
  readonly #chunkWaiters = new Map<string, DownloadChunkWaiter>();
  readonly #sweepTimers = new Map<string, Timer>();
  /** Tasks the user cancelled; lets the loops tell a cancel from a failure. */
  readonly #cancelledTasks = new Set<string>();
  #pendingUploadSeq = 0;
  #detach: () => void = () => undefined;

  constructor(transport: TransferTransport, onChange: () => void = () => undefined) {
    this.#transport = transport;
    this.#onChange = onChange;
    this.#detach = transport.onEvent((event) => this.#handleEvent(event));
  }

  /** Ledger snapshot ordered by the reference's stable live-first rule. */
  tasks(): TransferTask[] {
    return sortTransferTasks([...this.#tasks.values()]);
  }

  task(taskId: string): TransferTask | undefined {
    return this.#tasks.get(taskId);
  }

  /** Stops event subscription and clears every pending timer. */
  dispose(): void {
    this.#detach();
    this.#detach = () => undefined;
    for (const timer of this.#sweepTimers.values()) clearTimeout(timer);
    for (const waiter of this.#ackWaiters.values()) clearTimeout(waiter.timer);
    for (const waiter of this.#completionWaiters.values()) clearTimeout(waiter.watchdog);
    for (const waiter of this.#chunkWaiters.values()) clearTimeout(waiter.timer);
    this.#sweepTimers.clear();
    this.#ackWaiters.clear();
    this.#completionWaiters.clear();
    this.#chunkWaiters.clear();
  }

  // ---- event intake ----

  #handleEvent(event: TransferHostEvent): void {
    if (event.kind === "binary") {
      this.#handleBinary(event.channel, event.data);
      return;
    }
    const { method, params } = event;
    if (method === "sftp/transfer/progress") {
      this.#applyProgress(params);
      return;
    }
    if (method === "sftp/upload/ack") {
      const taskId = String(params.taskId ?? "");
      const waiter = this.#ackWaiters.get(taskId);
      if (waiter && Number(params.nextOffset) === waiter.nextOffset) {
        clearTimeout(waiter.timer);
        this.#settleAck(waiter, taskId, "resolve");
      }
      return;
    }
    if (method === "sftp/upload/error") {
      const taskId = String(params.taskId ?? "");
      const waiter = this.#ackWaiters.get(taskId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.#settleAck(waiter, taskId, "reject", Object.assign(new Error(String(params.error || "upload rejected")), { code: "upload-append-failed" }));
      }
    }
  }

  /** Binary download chunk: resolves the pending chunk waiter; frames whose
   * offset does not match the expected cursor are refused, never spliced. */
  #handleBinary(channel: string, data: Uint8Array): void {
    const prefix = "sftp/download/";
    if (!channel.startsWith(prefix)) return;
    const waiter = this.#chunkWaiters.get(channel.slice(prefix.length));
    if (!waiter) return;
    if (data.byteLength < 8 || readU64BE(data, 0) !== waiter.offset) return;
    clearTimeout(waiter.timer);
    this.#chunkWaiters.delete(channel.slice(prefix.length));
    waiter.resolve(data.slice(8));
  }

  // ---- ledger merge ----

  #applyProgress(params: Record<string, unknown>): void {
    const taskId = String(params.taskId ?? "");
    if (!taskId) return;
    const existing = this.#tasks.get(taskId);
    const status = normalizeTransferStatus(params.status, existing?.status ?? "running");
    const progress = mergeTransferProgress(existing, params);
    const row: TransferTask = {
      taskId,
      connectionId: typeof params.connectionId === "string" && params.connectionId ? params.connectionId : existing?.connectionId ?? "",
      direction: params.direction === "download" ? "download" : existing?.direction ?? "upload",
      fileName: typeof params.fileName === "string" && params.fileName ? params.fileName : existing?.fileName ?? "",
      size: progress.size,
      transferred: progress.transferred,
      staged: progress.staged,
      phase: progress.phase,
      status,
      error: typeof params.error === "string" && params.error ? params.error : existing?.error,
      joinedAt: existing?.joinedAt ?? Date.now(),
      ackLagging: existing?.ackLagging,
    };
    this.#tasks.set(taskId, row);
    this.#settleCompletion(taskId, status);
    if (isTerminalStatus(status)) this.#scheduleTerminalSweep(taskId);
    this.#onChange();
  }

  /** Backend status snapshots settle waiters too (reference review H-1):
   * writing the row directly would bypass settle and hang the queue. */
  #applyStatusSnapshot(taskId: string, snapshot: TransferStatusSnapshot): boolean {
    const task = this.#tasks.get(taskId);
    if (!task) return true;
    const status = normalizeTransferStatus(snapshot.status, task.status);
    if (!isTerminalStatus(status)) return false;
    task.status = status;
    if (snapshot.error != null) task.error = String(snapshot.error);
    if (snapshot.transferred != null) {
      const transferred = Number(snapshot.transferred);
      // staging counts spool bytes, not the real push counter (issue #60).
      if (String(snapshot.phase) === "staging") task.staged = transferred;
      else if (Number.isFinite(transferred)) task.transferred = transferred;
    }
    this.#settleCompletion(taskId, status);
    this.#scheduleTerminalSweep(taskId);
    this.#onChange();
    return true;
  }

  async #pollStatus(taskId: string): Promise<boolean> {
    try {
      const snapshot = await this.#transport.invoke<TransferStatusSnapshot>("sftp/transfer/status", { taskId });
      return this.#applyStatusSnapshot(taskId, snapshot);
    } catch {
      // Query failure (sidecar restarting, task swept) is not a terminal state.
      return false;
    }
  }

  // ---- completion watchdog ----

  #settleCompletion(taskId: string, status: TransferTask["status"]): void {
    const waiter = this.#completionWaiters.get(taskId);
    if (!waiter || !isTerminalStatus(status)) return;
    this.#completionWaiters.delete(taskId);
    clearTimeout(waiter.watchdog);
    const message = this.#tasks.get(taskId)?.error || `Transfer ${status}`;
    if (status === "completed") waiter.resolve();
    else if (status === "cancelled") waiter.reject(cancelledError(message));
    else waiter.reject(Object.assign(new Error(message), { code: TRANSFER_TERMINAL_CODE }));
    this.#onChange();
  }

  #armCompletionWatchdog(taskId: string, step = 0): Timer {
    const delay = step < COMPLETION_WATCHDOG_STEPS_MS.length ? COMPLETION_WATCHDOG_STEPS_MS[step]! : COMPLETION_WATCHDOG_MAX_MS;
    return setTimeout(async () => {
      if (!this.#completionWaiters.has(taskId)) return;
      if (await this.#pollStatus(taskId)) return;
      const waiter = this.#completionWaiters.get(taskId);
      if (waiter) waiter.watchdog = this.#armCompletionWatchdog(taskId, step + 1);
    }, delay);
  }

  /** Resolves on the terminal progress event; the watchdog polls
   * `sftp/transfer/status` as the loss backstop. */
  #waitForCompletion(taskId: string): Promise<void> {
    const existing = this.#tasks.get(taskId);
    if (existing && isTerminalStatus(existing.status)) {
      return existing.status === "completed" ? Promise.resolve() : this.#rejectTerminal(existing);
    }
    return new Promise<void>((resolve, reject) => {
      this.#completionWaiters.set(taskId, { resolve, reject, watchdog: this.#armCompletionWatchdog(taskId) });
    });
  }

  #rejectTerminal(task: TransferTask): Promise<never> {
    const message = task.error || `Transfer ${task.status}`;
    return Promise.reject(task.status === "cancelled" ? cancelledError(message) : Object.assign(new Error(message), { code: TRANSFER_TERMINAL_CODE }));
  }

  // ---- ack-loss ladder ----

  #settleAck(waiter: UploadAckWaiter, taskId: string, outcome: "resolve" | "reject", error?: Error): void {
    const task = this.#tasks.get(taskId);
    if (task?.ackLagging) delete task.ackLagging;
    this.#ackWaiters.delete(taskId);
    if (outcome === "resolve") waiter.resolve();
    else waiter.reject(error ?? cancelledError());
    this.#onChange();
  }

  /**
   * Waits for the ack of the chunk ending at `nextOffset`. Each ladder rung
   * polls `sftp/transfer/status`: if the backend already holds the bytes the
   * ack was simply lost and the waiter settles; a terminal status rejects;
   * otherwise the chunk frame is re-sent (safe: the backend rejects offsets
   * it already consumed, so a landed frame would have settled above) and the
   * next rung arms. The last rung repeats forever.
   */
  #waitForUploadAck(taskId: string, nextOffset: number, frame: Uint8Array): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: UploadAckWaiter = { nextOffset, frame, resolve, reject, timer: undefined as unknown as Timer };
      const arm = (step: number): void => {
        const delay = UPLOAD_ACK_LADDER_MS[Math.min(step, UPLOAD_ACK_LADDER_MS.length - 1)]!;
        waiter.timer = setTimeout(() => {
          if (this.#ackWaiters.get(taskId) !== waiter) return;
          const task = this.#tasks.get(taskId);
          if (task) task.ackLagging = true;
          void this.#rung(taskId, waiter).then((settled) => {
            if (settled) return;
            arm(step + 1);
          });
        }, delay);
        this.#ackWaiters.set(taskId, waiter);
      };
      arm(0);
    });
  }

  async #rung(taskId: string, waiter: UploadAckWaiter): Promise<boolean> {
    let snapshot: TransferStatusSnapshot | undefined;
    try {
      snapshot = await this.#transport.invoke<TransferStatusSnapshot>("sftp/transfer/status", { taskId });
    } catch {
      return false;
    }
    if (this.#ackWaiters.get(taskId) !== waiter) return true;
    // Merge terminal truth into the ledger even when the event was lost.
    this.#applyStatusSnapshot(taskId, snapshot);
    const status = normalizeTransferStatus(snapshot.status, "running");
    const transferred = Number(snapshot.transferred);
    if (!isTerminalStatus(status) && Number.isFinite(transferred) && transferred >= waiter.nextOffset) {
      clearTimeout(waiter.timer);
      this.#settleAck(waiter, taskId, "resolve");
      return true;
    }
    if (isTerminalStatus(status)) {
      clearTimeout(waiter.timer);
      const message = this.#tasks.get(taskId)?.error || `Transfer ${status}`;
      this.#settleAck(waiter, taskId, "reject", status === "cancelled" ? cancelledError(message) : Object.assign(new Error(message), { code: TRANSFER_TERMINAL_CODE }));
      return true;
    }
    await this.#transport.sendBinary(`sftp/upload/${taskId}`, waiter.frame).catch(() => undefined);
    return false;
  }

  // ---- upload pipeline ----

  /**
   * File -> 256 KiB chunks -> binary frames -> ack tracking -> finish ->
   * completion event/watchdog. The source is spooled chunk by chunk through
   * `req.readChunk`; nothing is buffered whole. Files over the inline 1 MiB
   * cap MUST use this lane.
   */
  async enqueueUpload(req: UploadRequest): Promise<void> {
    const pendingKey = `pending-upload-${++this.#pendingUploadSeq}`;
    const joinedAt = Date.now();
    this.#tasks.set(pendingKey, {
      taskId: pendingKey,
      connectionId: req.connectionId,
      direction: "upload",
      fileName: req.fileName,
      size: req.size,
      transferred: 0,
      status: "queued",
      joinedAt,
    });
    this.#onChange();
    let info: UploadStartInfo;
    try {
      info = await this.#transport.invoke<UploadStartInfo>("sftp/upload/start", {
        connectionId: req.connectionId,
        remotePath: req.remotePath,
        size: req.size,
        resumeTaskId: req.resumeTaskId,
      });
    } catch (cause) {
      // start never landed: the placeholder has no real task behind it.
      this.#tasks.delete(pendingKey);
      this.#onChange();
      throw cause;
    }
    const startOffset = info.resumeOffset ?? 0;
    this.#tasks.delete(pendingKey);
    this.#tasks.set(info.taskId, {
      taskId: info.taskId,
      connectionId: req.connectionId,
      direction: "upload",
      fileName: req.fileName,
      size: req.size,
      transferred: startOffset,
      status: startOffset > 0 ? "running" : "queued",
      joinedAt,
    });
    const chunkSize = Number.isFinite(info.chunkSize) && info.chunkSize > 0 ? info.chunkSize : TRANSFER_CHUNK_SIZE;
    try {
      const row = this.#tasks.get(info.taskId);
      if (row) row.status = "running";
      let offset = startOffset;
      while (offset < req.size) {
        if (this.#cancelledTasks.has(info.taskId)) throw cancelledError();
        let chunk: Uint8Array;
        try {
          chunk = await req.readChunk(offset, chunkSize);
        } catch (cause) {
          throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { code: "upload-read-failed" });
        }
        if (!chunk.byteLength) throw new Error("Local file ended before the promised size (short read)");
        if (this.#cancelledTasks.has(info.taskId)) throw cancelledError();
        const nextOffset = offset + chunk.byteLength;
        const frame = encodeUploadFrame(offset, chunk);
        const ack = this.#waitForUploadAck(info.taskId, nextOffset, frame);
        await this.#transport.sendBinary(`sftp/upload/${info.taskId}`, frame);
        await ack;
        offset = nextOffset;
      }
      // finish returns early; the sidecar pushes to the remote in the
      // background and the terminal progress event (or watchdog) settles us.
      try {
        await this.#transport.invoke("sftp/upload/finish", { taskId: info.taskId });
      } catch (cause) {
        throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { code: "upload-start-failed" });
      }
      await this.#waitForCompletion(info.taskId);
    } catch (cause) {
      void this.#transport.invoke("sftp/transfer/cancel", { taskId: info.taskId, reason: transferCancelReason(cause) }).catch(() => undefined);
      throw cause;
    } finally {
      this.#onChange();
    }
  }

  // ---- download pipeline ----

  /** next/eof walk with in-memory byte assembly; resolves the whole file. */
  async enqueueDownload(req: DownloadRequest): Promise<Uint8Array> {
    const info = await this.#transport.invoke<DownloadStartInfo>("sftp/download/start", {
      connectionId: req.connectionId,
      remotePath: req.remotePath,
      offset: req.offset,
    });
    const offset0 = req.offset ?? 0;
    this.#tasks.set(info.taskId, {
      taskId: info.taskId,
      connectionId: req.connectionId,
      direction: "download",
      fileName: info.fileName || req.fileName,
      size: info.size,
      transferred: offset0,
      status: offset0 > 0 ? "running" : "queued",
      joinedAt: Date.now(),
    });
    this.#onChange();
    const chunks: Uint8Array[] = [];
    try {
      const row = this.#tasks.get(info.taskId);
      if (row) row.status = "running";
      let offset = offset0;
      while (offset < info.size) {
        const chunkPromise = this.#waitForDownloadChunk(info.taskId, offset);
        const nextPromise = this.#transport.invoke<DownloadNextInfo>("sftp/download/next", { taskId: info.taskId, offset });
        // Cancellation interrupts via the chunk waiter; swallow the in-flight
        // next rejection so it cannot become an unhandled rejection.
        nextPromise.catch(() => undefined);
        const result = await nextPromise;
        const chunk = await chunkPromise;
        if (chunk.byteLength !== result.length) throw new Error("Download chunk length mismatch");
        if (!result.eof && result.length === 0) throw new Error("Download returned an empty chunk before eof");
        chunks.push(chunk);
        offset += chunk.byteLength;
        const current = this.#tasks.get(info.taskId);
        if (current) {
          current.status = "running";
          current.transferred = offset;
        }
        this.#onChange();
        if (result.eof) break;
      }
      await this.#transport.invoke("sftp/download/finish", { taskId: info.taskId });
      const finished = this.#tasks.get(info.taskId);
      if (finished) {
        finished.status = "completed";
        finished.transferred = info.size;
      }
      this.#scheduleTerminalSweep(info.taskId);
      return concat(chunks);
    } catch (cause) {
      const waiter = this.#chunkWaiters.get(info.taskId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.#chunkWaiters.delete(info.taskId);
      }
      void this.#transport.invoke("sftp/transfer/cancel", { taskId: info.taskId, reason: transferCancelReason(cause) }).catch(() => undefined);
      throw cause;
    } finally {
      this.#onChange();
    }
  }

  #waitForDownloadChunk(taskId: string, offset: number): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#chunkWaiters.delete(taskId);
        reject(new Error(`Download chunk at offset ${offset} timed out`));
      }, DOWNLOAD_CHUNK_TIMEOUT_MS);
      this.#chunkWaiters.set(taskId, { offset, resolve, reject, timer });
    });
  }

  // ---- cancel ----

  /** User cancel, both directions: free the pending waiter immediately so the
   * loop exits now instead of on its timeout, remember the cancel, then tell
   * the backend. Rethrows backend failures for the UI to surface. */
  async cancelTransfer(taskId: string, reason = "user"): Promise<void> {
    this.#cancelledTasks.add(taskId);
    const task = this.#tasks.get(taskId);
    if (!task || task.direction === "download") {
      const waiter = this.#chunkWaiters.get(taskId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.#chunkWaiters.delete(taskId);
        waiter.reject(cancelledError());
      }
    } else {
      const waiter = this.#ackWaiters.get(taskId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.#settleAck(waiter, taskId, "reject", cancelledError());
      }
    }
    try {
      await this.#transport.invoke("sftp/transfer/cancel", { taskId, reason });
    } finally {
      this.#onChange();
    }
  }

  // ---- terminal retention ring ----

  #scheduleTerminalSweep(taskId: string): void {
    if (this.#sweepTimers.has(taskId)) return;
    this.#sweepTimers.set(
      taskId,
      setTimeout(() => {
        this.#sweepTimers.delete(taskId);
        this.#dropRecord(taskId);
      }, TERMINAL_TASK_RETENTION_MS),
    );
    this.#enforceRing();
  }

  #dropRecord(taskId: string): void {
    const timer = this.#sweepTimers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#sweepTimers.delete(taskId);
    }
    this.#tasks.delete(taskId);
    this.#cancelledTasks.delete(taskId);
    this.#onChange();
  }

  /** Hard ledger cap; oldest terminal rows go first. Live rows never sweep. */
  #enforceRing(): void {
    let overflow = this.#tasks.size - TERMINAL_TASK_RING_LIMIT;
    if (overflow <= 0) return;
    const sweepable = [...this.#tasks.values()]
      .filter((task) => isTerminalStatus(task.status) && this.#sweepTimers.has(task.taskId))
      .sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0));
    for (const task of sweepable) {
      if (overflow <= 0) break;
      this.#dropRecord(task.taskId);
      overflow -= 1;
    }
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
