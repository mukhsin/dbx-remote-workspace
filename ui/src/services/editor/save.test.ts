import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_MAX_BYTES } from "./constants";
import { encodeForSave, resolveSaveLane } from "./save";

const MIB = 1024 * 1024;
const utf8Detected = { encoding: "utf-8" as const, bom: false };

describe("resolveSaveLane", () => {
  it("exactly 1 MiB stays inline", () => {
    expect(resolveSaveLane(MIB)).toBe("inline");
  });

  it("above 1 MiB goes chunked", () => {
    expect(resolveSaveLane(MIB + 1)).toBe("chunked");
  });

  it("exactly the 5 MiB default cap goes chunked", () => {
    expect(resolveSaveLane(5 * MIB)).toBe("chunked");
  });

  it("above the default cap rejects", () => {
    expect(resolveSaveLane(5 * MIB + 1)).toEqual({ reject: true });
  });

  it("empty content is inline", () => {
    expect(resolveSaveLane(0)).toBe("inline");
  });

  it("honors a custom cap", () => {
    expect(resolveSaveLane(2 * MIB, 2 * MIB)).toBe("chunked");
    expect(resolveSaveLane(2 * MIB + 1, 2 * MIB)).toEqual({ reject: true });
  });

  it("the default cap is 5 MiB", () => {
    expect(DEFAULT_EDIT_MAX_BYTES).toBe(5 * MIB);
  });
});

describe("encodeForSave", () => {
  it("small drafts take the inline lane and encode as detected", () => {
    const { lane, bytes } = encodeForSave("hello\r\n", "auto", utf8Detected);
    expect(lane).toBe("inline");
    expect(bytes).toEqual(new TextEncoder().encode("hello\r\n"));
  });

  it("a 1 MiB draft stays inline, just over goes chunked", () => {
    expect(encodeForSave("a".repeat(MIB), "auto", utf8Detected).lane).toBe("inline");
    expect(encodeForSave("a".repeat(MIB + 1), "auto", utf8Detected).lane).toBe("chunked");
  });

  it("an encoding that inflates past the cap throws before any write", () => {
    // 3 MiB utf-8 draft doubles to 6 MiB in utf-16, above the 5 MiB cap.
    expect(() => encodeForSave("a".repeat(3 * MIB), "utf-16le", utf8Detected)).toThrow(/above the/);
  });

  it("passes the detected BOM through on auto", () => {
    const { bytes } = encodeForSave("x", "auto", { encoding: "utf-8", bom: true });
    expect(Array.from(bytes)).toEqual([0xef, 0xbb, 0xbf, 0x78]);
  });

  it("keeps the draft's line endings as-is", () => {
    const mixed = "crlf\r\nlf\nlone\r";
    expect(encodeForSave(mixed, "auto", utf8Detected).bytes).toEqual(new TextEncoder().encode(mixed));
  });
});
