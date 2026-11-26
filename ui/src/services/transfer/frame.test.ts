import { describe, expect, it } from "vitest";
import { decodeDownloadFrame, encodeUploadFrame, readU64BE, writeU64BE } from "./frame";

describe("upload frames", () => {
  it("prefix the chunk with the 8-byte big-endian offset", () => {
    const frame = encodeUploadFrame(0, new Uint8Array([1, 2, 3]));
    expect(Array.from(frame)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
    const frameAtOffset = encodeUploadFrame(262144, new Uint8Array([9]));
    expect(readU64BE(frameAtOffset, 0)).toBe(262144);
    expect(frameAtOffset[8]).toBe(9);
  });

  it("survives offsets beyond 32 bits", () => {
    const offset = 2 ** 40;
    const frame = encodeUploadFrame(offset, new Uint8Array([7]));
    expect(readU64BE(frame, 0)).toBe(offset);
  });
});

describe("download frames", () => {
  it("round-trips offset and payload", () => {
    const payload = new Uint8Array(16);
    writeU64BE(payload, 0, 524288);
    payload.set([4, 5, 6, 7, 8, 9, 10, 11], 8);
    const frame = decodeDownloadFrame(payload);
    expect(frame?.offset).toBe(524288);
    expect(Array.from(frame!.data)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("rejects short payloads", () => {
    expect(decodeDownloadFrame(new Uint8Array(7))).toBeNull();
    expect(decodeDownloadFrame(new Uint8Array(0))).toBeNull();
  });
});
