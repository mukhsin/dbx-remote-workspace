/**
 * Editor size caps and text-encoding vocabulary (docs/PLAN_M3.md decisions 2/4).
 * One place for the caps: the open guards and the save-lane split both read
 * them here, so the limits cannot drift between layers.
 */

/** First bytes fetched and sniffed before any decode happens. */
export const SNIFF_BYTES = 8 * 1024;

/**
 * Largest file the editor assembles in memory and writes through the inline
 * `sftp/write` lane (the sidecar's inline cap, PLAN_M2 decision #5).
 */
export const INLINE_MAX_BYTES = 1024 * 1024;

/**
 * Largest file the editor opens at all (FR-3.10); larger ones are pointed at
 * raw download / Log Viewer. Settings will override this per user, so the
 * guards take it as a parameter.
 */
export const DEFAULT_EDIT_MAX_BYTES = 5 * 1024 * 1024;

export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "latin-1";

/** What the save dialog hands over; "auto" replays the detected encoding. */
export type EncodingChoice = TextEncoding | "auto";

/** How the bytes on disk were read: which codec, and whether a BOM was present. */
export interface DetectedEncoding {
  encoding: TextEncoding;
  bom: boolean;
}
