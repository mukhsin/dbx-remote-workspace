/**
 * Heuristic binary sniff for the remote editor: a known-binary extension or
 * garbage-decoding content must never reach the text pane.
 * Adapted from jinpy666/dbx-plugin-ssh (frontend/src/lib/textSniff.ts, and the
 * BINARY_PREVIEW_EXTENSIONS set from frontend/src/composables/useFilePreview.ts).
 * MIT License, Copyright (c) 2026 jinpy.he. Behavior kept identical.
 */

/** Any NUL byte, or a replacement/control share above this ratio, marks binary. */
const REPLACEMENT_OR_CONTROL_RATIO = 0.1;

export function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  if (bytes.includes(0)) return true;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (decoded.length === 0) return false;
  let suspicious = 0;
  for (let index = 0; index < decoded.length; index += 1) {
    const code = decoded.charCodeAt(index);
    if (code === 0xfffd) suspicious += 1;
    // Allow tab/newline/CR/VT/FF and ESC (ANSI logs); flag the rest of C0.
    else if (code < 9 || (code > 13 && code < 32 && code !== 27)) suspicious += 1;
  }
  return suspicious / decoded.length > REPLACEMENT_OR_CONTROL_RATIO;
}

/** Identical to the reference set (29 entries, useFilePreview.ts L33). */
export const BINARY_PREVIEW_EXTENSIONS = new Set(["7z", "bin", "bz2", "class", "dll", "dmg", "dylib", "exe", "gz", "iso", "jar", "lz4", "o", "obj", "otf", "pdf", "pyc", "rar", "so", "tar", "tif", "tiff", "ttf", "war", "woff", "woff2", "xz", "zip", "zst"]);

export function hasBinaryExtension(name: string): boolean {
  return BINARY_PREVIEW_EXTENSIONS.has(fileExtension(name));
}

function fileExtension(name: string): string {
  return name.includes(".") ? name.split(".").pop()?.toLowerCase() || "" : "";
}
