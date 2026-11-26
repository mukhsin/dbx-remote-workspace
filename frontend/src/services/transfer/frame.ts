/**
 * Binary frame codec for the transfer channels, ported from jinpy666/
 * dbx-plugin-ssh (frontend/src/composables/useTransferQueue.ts writeU64
 * usage and the App.vue download frame parser). MIT License,
 * Copyright (c) 2026 jinpy.he.
 * Modified from original: extracted into a pure codec module so the engine
 * and the tests share one definition of the wire shape.
 */

import { UPLOAD_FRAME_HEADER_BYTES } from "./constants";

/** `[offset u64 big-endian | chunk]` — the upload binary frame. */
export function encodeUploadFrame(offset: number, chunk: Uint8Array): Uint8Array {
  const frame = new Uint8Array(UPLOAD_FRAME_HEADER_BYTES + chunk.byteLength);
  writeU64BE(frame, 0, offset);
  frame.set(chunk, UPLOAD_FRAME_HEADER_BYTES);
  return frame;
}

export interface DownloadFrame {
  offset: number;
  data: Uint8Array;
}

/** Splits a `sftp/download/<taskId>` binary payload; null when too short. */
export function decodeDownloadFrame(payload: Uint8Array): DownloadFrame | null {
  if (payload.byteLength < UPLOAD_FRAME_HEADER_BYTES) return null;
  return { offset: readU64BE(payload, 0), data: payload.slice(UPLOAD_FRAME_HEADER_BYTES) };
}

export function writeU64BE(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setBigUint64(offset, BigInt(value), false);
}

export function readU64BE(bytes: Uint8Array, offset: number): number {
  return Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, false));
}
