import { describe, expect, it } from "vitest";
import { clampPage, fromEnvelope, PAGE_SIZE_OPTIONS, pageCount, pageWindow } from "./pagination";
import type { SearchEnvelope } from "./types";

function envelope(total: number, page: number, pageSize: number): SearchEnvelope {
  return { total, page, pageSize, truncated: false, entries: [], parser: "log4j" };
}

describe("pageCount", () => {
  it("rounds up and never returns zero", () => {
    expect(pageCount(0, 100)).toBe(1);
    expect(pageCount(1, 100)).toBe(1);
    expect(pageCount(101, 100)).toBe(2);
    // Division-by-zero guard: a zero page size can't reach this from the wire.
    expect(pageCount(200, 0)).toBe(200);
  });
});

describe("clampPage", () => {
  it("pulls out-of-range pages inside [1, pages]", () => {
    expect(clampPage(0, 250, 100)).toBe(1);
    expect(clampPage(9, 250, 100)).toBe(3);
    expect(clampPage(2, 0, 100)).toBe(1);
    expect(clampPage(2.7, 1000, 100)).toBe(2);
  });
});

describe("fromEnvelope", () => {
  it("rebuilds state from the search response", () => {
    const state = fromEnvelope(envelope(500, 3, 100));
    expect(state).toEqual({ total: 500, page: 3, pageSize: 100 });
  });

  it("clamps an over-range echoed page (filters shrank the result)", () => {
    expect(fromEnvelope(envelope(120, 7, 50)).page).toBe(3);
  });

  it("keeps the backend's clamped page size, not the requested one", () => {
    expect(fromEnvelope(envelope(10, 1, 999)).pageSize).toBe(500);
    expect(PAGE_SIZE_OPTIONS.at(-1)).toBe(500);
  });
});

describe("pageWindow", () => {
  it("centers on the current page within five slots", () => {
    expect(pageWindow(1, 10)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(5, 10)).toEqual([3, 4, 5, 6, 7]);
    expect(pageWindow(10, 10)).toEqual([6, 7, 8, 9, 10]);
  });

  it("stays inside the available pages", () => {
    expect(pageWindow(2, 3)).toEqual([1, 2, 3]);
    expect(pageWindow(1, 1)).toEqual([1]);
  });
});
