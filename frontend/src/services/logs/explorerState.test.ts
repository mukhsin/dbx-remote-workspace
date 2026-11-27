import { describe, expect, it } from "vitest";
import { highlightRow } from "./highlight";
import { levelDistribution, levelFromText } from "./summary";
import { visibleWindow } from "./virtualWindow";

describe("highlightRow", () => {
  it("splits on every keyword term, case-insensitively", () => {
    const segments = highlightRow("ORA-01400: ORA-x cannot insert", "ORA-01400 insert", undefined);
    expect(segments).toEqual([
      { text: "ORA-01400", hit: true },
      { text: ": ORA-x cannot ", hit: false },
      { text: "insert", hit: true },
    ]);
    // Matches the backend's case-insensitive keyword search; the hit keeps
    // the row's original casing.
    expect(highlightRow("plain text", "Plain", undefined)).toEqual([{ text: "plain", hit: true }, { text: " text", hit: false }]);
  });

  it("highlights keyword terms and regex matches together", () => {
    expect(highlightRow("ORA-01400 boom", "boom", "\\d+")).toEqual([
      { text: "ORA-", hit: false },
      { text: "01400", hit: true },
      { text: " ", hit: false },
      { text: "boom", hit: true },
    ]);
  });

  it("leaves rows plain on an invalid or empty regex", () => {
    expect(highlightRow("x(", undefined, "x(")).toEqual([{ text: "x(", hit: false }]);
    expect(highlightRow("x", undefined, "  ")).toEqual([{ text: "x", hit: false }]);
    expect(highlightRow("a1 b2", undefined, "\\d")).toEqual([
      { text: "a", hit: false },
      { text: "1", hit: true },
      { text: " b", hit: false },
      { text: "2", hit: true },
    ]);
  });
});

describe("levelFromText", () => {
  it("matches whole tokens only: ERR and ERRORS never become ERROR", () => {
    expect(levelFromText("2026-11-25 ERROR Db pool exhausted")).toBe("ERROR");
    expect(levelFromText("[FATAL] exit")).toBe("ERROR");
    expect(levelFromText("an ERRORS list with WARNINGS")).toBeUndefined();
    expect(levelFromText("just plain text")).toBeUndefined();
  });
});

describe("levelDistribution", () => {
  it("buckets structured levels into error/warn/other", () => {
    expect(
      levelDistribution([
        { level: "ERROR" },
        { level: "FATAL" },
        { level: "WARN" },
        { level: "INFO" },
        {},
      ]),
    ).toEqual({ error: 2, warn: 1, other: 2, total: 5 });
  });

  it("falls back to the text heuristic for raw tail lines", () => {
    expect(levelDistribution([{ text: "ERROR boom" }, { text: "all quiet" }, { text: "ok" }])).toEqual({
      error: 1,
      warn: 0,
      other: 2,
      total: 3,
    });
  });
});

describe("visibleWindow", () => {
  const base = { scrollTop: 0, viewportHeight: 240, rowHeight: 24, total: 1000, overscan: 8 };

  it("renders the visible slice plus overscan", () => {
    expect(visibleWindow({ ...base, scrollTop: 480 })).toEqual({ start: 12, end: 39, offsetTop: 288 });
  });

  it("clamps at both edges", () => {
    expect(visibleWindow({ ...base, scrollTop: 0 }).start).toBe(0);
    const bottom = visibleWindow({ ...base, scrollTop: 24 * 999 });
    expect(bottom.end).toBe(1000);
    expect(bottom.start).toBe(991);
  });

  it("handles an empty list and zero-height container", () => {
    expect(visibleWindow({ ...base, total: 0 })).toEqual({ start: 0, end: 0, offsetTop: 0 });
    expect(visibleWindow({ ...base, viewportHeight: 0 }).end).toBeGreaterThan(0);
  });
});
