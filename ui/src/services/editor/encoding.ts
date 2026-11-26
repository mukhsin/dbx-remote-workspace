/**
 * Byte <-> editor-text codecs with BOM handling (docs/PLAN_M3.md decision 4).
 * The invariant that shapes everything: decode -> encodeEditorText("auto")
 * must reproduce the exact input bytes, so a save without any explicit
 * encoding choice never mutates a file (E2E S15). UTF-16 is manual because
 * TextEncoder is UTF-8-only.
 */

import type { DetectedEncoding, EncodingChoice, TextEncoding } from "./constants";

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

export function decodeEditorBytes(bytes: Uint8Array): { text: string; encoding: DetectedEncoding } {
  if (hasBom(bytes, 0xef, 0xbb, 0xbf)) {
    return { text: decodeUtf8(bytes.subarray(3)), encoding: { encoding: "utf-8", bom: true } };
  }
  if (hasBom(bytes, 0xff, 0xfe)) {
    return { text: decodeUtf16(bytes.subarray(2), true), encoding: { encoding: "utf-16le", bom: true } };
  }
  if (hasBom(bytes, 0xfe, 0xff)) {
    return { text: decodeUtf16(bytes.subarray(2), false), encoding: { encoding: "utf-16be", bom: true } };
  }
  if (isStrictUtf8(bytes)) {
    return { text: decodeUtf8(bytes), encoding: { encoding: "utf-8", bom: false } };
  }
  // Arbitrary non-UTF-8 bytes still map 1:1 to U+00nn, so "auto" round-trips
  // anything the strict probe rejected.
  return { text: decodeLatin1(bytes), encoding: { encoding: "latin-1", bom: false } };
}

export function encodeEditorText(text: string, choice: EncodingChoice, detected: DetectedEncoding): Uint8Array {
  const encoding: TextEncoding = choice === "auto" ? detected.encoding : choice;
  if (encoding === "latin-1") return encodeLatin1(text);
  // Explicit UTF-16 always writes a BOM (interop requires it); "auto" and
  // explicit UTF-8 replay whatever the file had.
  const bom = choice === "utf-16le" || choice === "utf-16be" ? true : detected.bom;
  if (encoding === "utf-16le") return encodeUtf16(text, true, bom);
  if (encoding === "utf-16be") return encodeUtf16(text, false, bom);
  return encodeUtf8(text, bom);
}

function hasBom(bytes: Uint8Array, ...prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function isStrictUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Lenient (replacement chars), matching the reference's load path. */
function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

function encodeUtf8(text: string, bom: boolean): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  if (!bom) return encoded;
  const bytes = new Uint8Array(UTF8_BOM.length + encoded.length);
  bytes.set(UTF8_BOM);
  bytes.set(encoded, UTF8_BOM.length);
  return bytes;
}

function decodeLatin1(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return text;
}

function encodeLatin1(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code > 0xff) {
      throw new Error(`character U+${code.toString(16).toUpperCase()} is not representable in Latin-1`);
    }
    bytes[index] = code;
  }
  return bytes;
}

function decodeUtf16(bytes: Uint8Array, littleEndian: boolean): string {
  // A trailing odd byte cannot form a code unit; it is dropped.
  const limit = bytes.length - (bytes.length % 2);
  let text = "";
  for (let at = 0; at < limit; at += 2) {
    const unit = readUnit(bytes, at, littleEndian);
    if (unit >= 0xd800 && unit <= 0xdbff && at + 2 < limit) {
      const low = readUnit(bytes, at + 2, littleEndian);
      if (low >= 0xdc00 && low <= 0xdfff) {
        text += String.fromCharCode(unit, low);
        at += 2;
        continue;
      }
    }
    // A lone surrogate cannot be stored safely in a JS string; replace it.
    text += unit >= 0xd800 && unit <= 0xdfff ? "\uFFFD" : String.fromCharCode(unit);
  }
  return text;
}

function readUnit(bytes: Uint8Array, at: number, littleEndian: boolean): number {
  const high = littleEndian ? bytes[at + 1] : bytes[at];
  const low = littleEndian ? bytes[at] : bytes[at + 1];
  return (high << 8) | low;
}

function encodeUtf16(text: string, littleEndian: boolean, bom: boolean): Uint8Array {
  const bytes = new Uint8Array(text.length * 2 + (bom ? 2 : 0));
  let at = 0;
  if (bom) {
    bytes[at++] = littleEndian ? 0xff : 0xfe;
    bytes[at++] = littleEndian ? 0xfe : 0xff;
  }
  // JS strings are UTF-16 code units, so per-unit writes carry surrogate pairs through.
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const high = (unit >>> 8) & 0xff;
    const low = unit & 0xff;
    bytes[at++] = littleEndian ? low : high;
    bytes[at++] = littleEndian ? high : low;
  }
  return bytes;
}
