import { describe, expect, it } from "vitest";
import { decodeTailFrames, TAIL_FRAME_HEADER_BYTES } from "./tailFrame";

const encoder = new TextEncoder();
const newline = 0x0a;

/** Independent frame builder (not the code under test): 8-byte BE offset + line + newline. */
function frame(offset: number, text: string): Uint8Array {
  const line = encoder.encode(text);
  const bytes = new Uint8Array(TAIL_FRAME_HEADER_BYTES + line.byteLength + 1);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(offset), false);
  bytes.set(line, TAIL_FRAME_HEADER_BYTES);
  bytes[bytes.byteLength - 1] = newline;
  return bytes;
}

describe("decodeTailFrames", () => {
  it("decodes whole frames: big-endian offset plus UTF-8 line", () => {
    const payload = new Uint8Array([...frame(0, "first line"), ...frame(11, "second ér line")]);
    const { lines, rest } = decodeTailFrames(payload, new Uint8Array(0));
    expect(lines).toEqual([
      { offset: 0, text: "first line" },
      { offset: 11, text: "second ér line" },
    ]);
    expect(rest.byteLength).toBe(0);
  });

  it("carries a split frame across events and reassembles it", () => {
    const whole = frame(4096, "the quick brown fox");
    const splitAt = TAIL_FRAME_HEADER_BYTES + 7;
    const first = decodeTailFrames(whole.slice(0, splitAt), new Uint8Array(0));
    expect(first.lines).toEqual([]);
    expect(first.rest.byteLength).toBe(splitAt);

    const second = decodeTailFrames(whole.slice(splitAt), first.rest);
    expect(second.lines).toEqual([{ offset: 4096, text: "the quick brown fox" }]);
    expect(second.rest.byteLength).toBe(0);
  });

  it("carries a bare header with no newline yet", () => {
    const headerOnly = frame(7, "x").slice(0, TAIL_FRAME_HEADER_BYTES);
    const result = decodeTailFrames(headerOnly, new Uint8Array(0));
    expect(result.lines).toEqual([]);
    expect(result.rest.byteLength).toBe(TAIL_FRAME_HEADER_BYTES);
  });

  it("ignores a short non-frame fragment instead of throwing", () => {
    const result = decodeTailFrames(new Uint8Array([0x61]), new Uint8Array(0));
    expect(result.lines).toEqual([]);
    expect(result.rest.byteLength).toBe(1);
  });

  it("decodes offset 2^29 to prove big-endian ordering", () => {
    const { lines } = decodeTailFrames(frame(2 ** 29, "deep"), new Uint8Array(0));
    expect(lines[0].offset).toBe(2 ** 29);
  });
});
