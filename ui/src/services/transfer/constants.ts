/**
 * Transfer timing and size constants, ported from jinpy666/dbx-plugin-ssh
 * (frontend/src/composables/useTransferQueue.ts, frontend/src/composables/
 * useSftpDownload.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: values fixed per docs/PLAN_M2.md decision #7;
 * pause/resume and duplicate-policy constants cut (not in the M2 contract).
 */

/**
 * Ack-loss ladder (reference issue #305): when a chunk ack event is missing,
 * the engine polls `sftp/transfer/status` at these delays and re-sends the
 * chunk frame while the offset is still unlanded. The last rung repeats
 * forever (unlimited retries); healthy links never leave rung one because
 * acks arrive sub-second.
 */
export const UPLOAD_ACK_LADDER_MS = [3_000, 8_000, 15_000, 30_000] as const;

/**
 * Completion watchdog (reference issue #305): after `sftp/upload/finish`
 * returns early, the terminal progress event settles the waiter; polling
 * backs off 1s -> 2s -> 4s -> 8s and then stays at the 15s cap (light RPC,
 * no attempt limit).
 */
export const COMPLETION_WATCHDOG_STEPS_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const COMPLETION_WATCHDOG_MAX_MS = 15_000;

/** Terminal rows stay visible for this long, then the ledger sweeps them. */
export const TERMINAL_TASK_RETENTION_MS = 30_000;
/** Hard ledger cap: oldest terminal rows drop first when exceeded. */
export const TERMINAL_TASK_RING_LIMIT = 200;

/** A download chunk that never arrives fails the walk after this long. */
export const DOWNLOAD_CHUNK_TIMEOUT_MS = 30_000;

/** Mirrors the sidecar's TRANSFER_CHUNK_SIZE (backend model.rs). */
export const TRANSFER_CHUNK_SIZE = 256 * 1024;

/** Upload binary frame header: `[offset u64 BE 8B | chunk]`. */
export const UPLOAD_FRAME_HEADER_BYTES = 8;

/**
 * Inline `sftp/write` cap the sidecar enforces (1 MiB, PLAN_M2 decision #5).
 * Files at or under the cap may still go through the inline M1-style write;
 * anything larger MUST go through this chunked queue.
 */
export const INLINE_SFTP_WRITE_MAX_BYTES = 1024 * 1024;

export function usesInlineWrite(size: number): boolean {
  return Number.isFinite(size) && size >= 0 && size <= INLINE_SFTP_WRITE_MAX_BYTES;
}
