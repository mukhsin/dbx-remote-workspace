/**
 * Save-side encoding and lane split (docs/PLAN_M3.md decisions 2/4/5). Pure:
 * the store performs the actual write (inline sftp/write, or the M2 transfer
 * engine with an in-memory readChunk slicing the returned bytes). The draft
 * string keeps whatever line endings it holds (preserve-as-is); the explicit
 * LF<->CRLF converter belongs to the UI unit, not here.
 */

import { DEFAULT_EDIT_MAX_BYTES, INLINE_MAX_BYTES } from "./constants";
import type { DetectedEncoding, EncodingChoice } from "./constants";
import { encodeEditorText } from "./encoding";

export type SaveLane = "inline" | "chunked";

/** Total over size; the reject case is a value so the store can message it. */
export function resolveSaveLane(byteLength: number, editMaxBytes: number = DEFAULT_EDIT_MAX_BYTES): SaveLane | { reject: true } {
  if (byteLength <= INLINE_MAX_BYTES) return "inline";
  if (byteLength <= editMaxBytes) return "chunked";
  return { reject: true };
}

export function encodeForSave(text: string, choice: EncodingChoice, detected: DetectedEncoding, editMaxBytes: number = DEFAULT_EDIT_MAX_BYTES): { lane: SaveLane; bytes: Uint8Array } {
  const bytes = encodeEditorText(text, choice, detected);
  const lane = resolveSaveLane(bytes.byteLength, editMaxBytes);
  if (typeof lane !== "string") {
    // An explicit encoding can inflate the payload past the cap (e.g. UTF-16
    // doubling a 3 MiB draft); the store surfaces this before any write.
    throw new Error(`Encoded content is ${bytes.byteLength} bytes, above the ${editMaxBytes} byte edit cap.`);
  }
  return { lane, bytes };
}
