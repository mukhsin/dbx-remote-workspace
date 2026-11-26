/**
 * Decoder for the logs/tail/<streamId> binary channel: every frame is an
 * 8-byte big-endian file offset, the full UTF-8 line, and a newline
 * (backend tail.rs emit_line). The bridge may deliver frames split across
 * events, so the parser keeps the trailing partial frame and callers feed
 * it back in. Pure module, shared by the store and its tests.
 */

import { readU64BE } from "../transfer/frame";
import type { TailLine } from "./types";

export const TAIL_FRAME_HEADER_BYTES = 8;

export interface TailFrameResult {
  lines: TailLine[];
  /** Bytes of the trailing incomplete frame, to prepend to the next event. */
  rest: Uint8Array;
}

export function decodeTailFrames(payload: Uint8Array, carry: Uint8Array): TailFrameResult {
  const data = carry.byteLength > 0 ? concat(carry, payload) : payload;
  const lines: TailLine[] = [];
  let start = 0;
  while (true) {
    const newline = indexOfNewline(data, start);
    if (newline === -1) break;
    if (newline - start > TAIL_FRAME_HEADER_BYTES) {
      lines.push({ offset: readU64BE(data, start), text: decodeUtf8(data, start + TAIL_FRAME_HEADER_BYTES, newline) });
    }
    start = newline + 1;
  }
  return { lines, rest: data.slice(start) };
}

function indexOfNewline(data: Uint8Array, from: number): number {
  for (let index = from; index < data.byteLength; index += 1) {
    if (data[index] === 0x0a) return index;
  }
  return -1;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left, 0);
  joined.set(right, left.byteLength);
  return joined;
}

let decoder: TextDecoder | undefined;

function decodeUtf8(data: Uint8Array, start: number, end: number): string {
  decoder ??= new TextDecoder("utf-8");
  return decoder.decode(data.slice(start, end));
}
