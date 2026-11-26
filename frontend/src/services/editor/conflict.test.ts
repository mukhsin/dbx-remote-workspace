import { describe, expect, it } from "vitest";
import { CONFLICT_HASH_MAX_BYTES, classifyBaseline, classifyWithContent, needsContentCheck } from "./conflict";

const base = { size: 10, modifiedAt: 1_000 };

describe("classifyBaseline", () => {
  it("a missing snapshot is undeterminable, never an assumed same", () => {
    expect(classifyBaseline(null, base)).toBe("undeterminable");
    expect(classifyBaseline(base, null)).toBe("undeterminable");
    expect(classifyBaseline(null, null)).toBe("undeterminable");
  });

  it("a size difference is a content change without any mtime look", () => {
    expect(classifyBaseline(base, { size: 11, modifiedAt: 1_000 })).toBe("content-changed");
    expect(classifyBaseline(base, { size: 9, modifiedAt: 1_000 })).toBe("content-changed");
  });

  it("equal size and equal mtime is the same file", () => {
    expect(classifyBaseline(base, { size: 10, modifiedAt: 1_000 })).toBe("same");
  });

  it("equal size with a ticked mtime is a content change (mtime is the decision)", () => {
    expect(classifyBaseline(base, { size: 10, modifiedAt: 2_000 })).toBe("content-changed");
    expect(classifyBaseline({ size: 10, modifiedAt: 2_000 }, base)).toBe("content-changed");
  });

  it("equal size with an unknown mtime on either side cannot be proven same", () => {
    expect(classifyBaseline(base, { size: 10, modifiedAt: null })).toBe("content-changed");
    expect(classifyBaseline({ size: 10, modifiedAt: null }, base)).toBe("content-changed");
    expect(classifyBaseline({ size: 10, modifiedAt: null }, { size: 10, modifiedAt: null })).toBe("content-changed");
  });
});

describe("classifyWithContent", () => {
  it("identical bytes are the same", () => {
    expect(classifyWithContent(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe("same");
    expect(classifyWithContent(new Uint8Array(0), new Uint8Array(0))).toBe("same");
  });

  it("any differing byte is a content change", () => {
    expect(classifyWithContent(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3]))).toBe("content-changed");
    expect(classifyWithContent(new Uint8Array([0]), new Uint8Array([1]))).toBe("content-changed");
  });

  it("different lengths are a content change even with a shared prefix", () => {
    expect(classifyWithContent(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3, 4]))).toBe("content-changed");
    expect(classifyWithContent(new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3]))).toBe("content-changed");
  });
});

describe("needsContentCheck", () => {
  it("includes the boundary: exactly 256 KiB gets the content check", () => {
    expect(CONFLICT_HASH_MAX_BYTES).toBe(256 * 1024);
    expect(needsContentCheck(CONFLICT_HASH_MAX_BYTES)).toBe(true);
    expect(needsContentCheck(CONFLICT_HASH_MAX_BYTES + 1)).toBe(false);
  });

  it("small and empty files get the content check", () => {
    expect(needsContentCheck(0)).toBe(true);
    expect(needsContentCheck(1)).toBe(true);
  });
});
