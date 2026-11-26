/**
 * Ledger state helpers, ported from jinpy666/dbx-plugin-ssh
 * (frontend/src/lib/transferProgress.ts, frontend/src/lib/transferHistory.ts,
 * frontend/src/lib/transferOrder.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: compression phases (compressing/fetching/
 * decompressing/ready/transferring) cut to the M2 phases staging|uploading;
 * history-disk helpers cut; status text falls back to plain wording because
 * i18n stays at the UI layer.
 */

import type { TransferPhase, TransferStatus, TransferTask } from "./types";

const STATUSES: readonly TransferStatus[] = ["queued", "running", "completed", "cancelled", "failed"];

export function normalizeTransferStatus(value: unknown, fallback: TransferStatus = "running"): TransferStatus {
  return STATUSES.includes(String(value) as TransferStatus) ? (String(value) as TransferStatus) : fallback;
}

export function isLiveTransferStatus(status: TransferStatus): boolean {
  return status === "queued" || status === "running";
}

export function isTerminalStatus(status: TransferStatus): boolean {
  return !isLiveTransferStatus(status);
}

export function normalizeTransferPhase(value: unknown): TransferPhase | undefined {
  return value === "staging" || value === "uploading" ? value : undefined;
}

export interface TransferProgressEvent {
  transferred?: unknown;
  size?: unknown;
  phase?: unknown;
  status?: unknown;
}

export interface TransferProgressState {
  transferred: number;
  staged?: number;
  size: number;
  phase?: TransferPhase;
}

function count(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Merge one progress event into the ledger state (reference issue #60):
 * staging events only advance `staged`; within the uploading phase the
 * counter is monotonic so stray or reordered events cannot move the bar
 * backwards; events without a phase keep the original monotonic merge.
 */
export function mergeTransferProgress(existing: TransferProgressState | undefined, event: TransferProgressEvent): TransferProgressState {
  const size = count(event.size, existing?.size ?? 0);
  const incoming = count(event.transferred);
  const phase = normalizeTransferPhase(event.phase) ?? existing?.phase;
  if (phase === "staging") {
    return { transferred: existing?.transferred ?? 0, staged: incoming, size, phase };
  }
  if (phase === "uploading") {
    const transferred = existing?.phase === phase ? Math.max(existing.transferred, incoming) : incoming;
    return { transferred, staged: existing?.staged ?? 0, size, phase };
  }
  if (String(event.status) === "completed") {
    return { transferred: size > 0 ? size : incoming, staged: existing?.staged ?? 0, size };
  }
  return { transferred: Math.max(existing?.transferred ?? 0, incoming), staged: existing?.staged ?? 0, size };
}

/**
 * Reason slug sent with `sftp/transfer/cancel` so the backend ledger can tell
 * a user cancel from an exceptional cleanup (reference issue #60).
 */
export function transferCancelReason(cause: unknown): string {
  const code = (cause as { code?: unknown } | undefined)?.code;
  switch (code) {
    case "transfer-cancelled":
    case "transfer-terminal":
      return "user";
    case "upload-read-failed":
      return "local-read-error";
    case "upload-append-failed":
      return "append-failed";
    case "upload-start-failed":
      return "start-failed";
    default:
      return "client-error";
  }
}

/** User-cancel error code; the queue distinguishes it from real failures. */
export const TRANSFER_CANCELLED_CODE = "transfer-cancelled";
/** Non-cancel terminal error code (backend reported failed). */
export const TRANSFER_TERMINAL_CODE = "transfer-terminal";

export function cancelledError(message = "Transfer cancelled"): Error {
  return Object.assign(new Error(message), { code: TRANSFER_CANCELLED_CODE });
}

export function transferPercent(task: Pick<TransferTask, "size" | "transferred" | "status">): number {
  return task.size > 0 ? Math.min(100, Math.round((task.transferred / task.size) * 100)) : task.status === "completed" ? 100 : 0;
}

// Stable task ordering (reference issue #18): live rows first ascending by
// start/join time, terminal rows after descending (newest first), taskId as
// the final tiebreak so any input yields one order.

interface TransferOrderInput {
  taskId: string;
  status: string;
  joinedAt?: number;
}

function orderKey(task: TransferOrderInput): number {
  return typeof task.joinedAt === "number" && Number.isFinite(task.joinedAt) ? task.joinedAt : Number.MAX_SAFE_INTEGER;
}

export function compareTransferTasks(left: TransferOrderInput, right: TransferOrderInput): number {
  const leftLive = isLiveTransferStatus(normalizeTransferStatus(left.status, "queued"));
  const rightLive = isLiveTransferStatus(normalizeTransferStatus(right.status, "queued"));
  if (leftLive !== rightLive) return leftLive ? -1 : 1;
  let result = orderKey(left) - orderKey(right);
  if (!leftLive) result = -result;
  if (result !== 0) return result;
  if (left.taskId === right.taskId) return 0;
  return left.taskId < right.taskId ? -1 : 1;
}

export function sortTransferTasks<T extends TransferOrderInput>(tasks: readonly T[]): T[] {
  return [...tasks].sort(compareTransferTasks);
}
