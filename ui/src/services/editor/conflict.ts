/**
 * Conflict verdicts for the remote editor (docs/PLAN_M3.md decision 3).
 * Ported from jinpy666/dbx-plugin-ssh backend/src/file_watch.rs — the
 * FileFingerprint shape (L88-93) and classify_change (L164-186). MIT License,
 * Copyright (c) 2026 jinpy.he.
 *
 * Lifted to the remote surface: sftp/stat replaces the local metadata probe,
 * so the fingerprint is {size, modifiedAt} and may lack a timestamp entirely.
 * The reference's sha256 becomes an optional whole-content compare over
 * sftp/read for files up to CONFLICT_HASH_MAX_BYTES. Like the reference's
 * oversized branch, mtime is the decision when no content proof exists; a
 * missing snapshot stays "undeterminable" — ask, never assume.
 */

export interface BaselineSnapshot {
  size: number;
  modifiedAt: number | null;
}

export type BaselineVerdict = "same" | "content-changed" | "undeterminable";

/** Files up to this size get the precise content check before a refused save. */
export const CONFLICT_HASH_MAX_BYTES = 256 * 1024;

export function classifyBaseline(baseline: BaselineSnapshot | null, current: BaselineSnapshot | null): BaselineVerdict {
  // A failed stat is not evidence of sameness (file_watch.rs L168-170).
  if (!baseline || !current) return "undeterminable";
  if (baseline.size !== current.size) return "content-changed";
  if (baseline.modifiedAt !== null && current.modifiedAt !== null && baseline.modifiedAt === current.modifiedAt) {
    return "same";
  }
  // Equal size with a ticked (or unknown) mtime and no hash yet mirrors the
  // oversized branch (file_watch.rs L178-186): mtime IS the decision.
  return "content-changed";
}

export function classifyWithContent(baseline: Uint8Array, current: Uint8Array): "same" | "content-changed" {
  if (baseline.byteLength !== current.byteLength) return "content-changed";
  for (let index = 0; index < baseline.byteLength; index += 1) {
    if (baseline[index] !== current[index]) return "content-changed";
  }
  return "same";
}

export function needsContentCheck(size: number): boolean {
  return size <= CONFLICT_HASH_MAX_BYTES;
}
