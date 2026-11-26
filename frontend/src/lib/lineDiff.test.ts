import { describe, expect, it } from "vitest";
import { diffLines } from "./lineDiff";

describe("diffLines", () => {
  it("identical texts produce only same rows", () => {
    const rows = diffLines("a\nb\nc", "a\nb\nc");
    expect(rows.map((row) => row.type)).toEqual(["same", "same", "same"]);
    expect(rows[1]).toEqual({ type: "same", left: { number: 2, text: "b" }, right: { number: 2, text: "b" } });
  });

  it("pure insert marks right-only lines added", () => {
    const rows = diffLines("a\nc", "a\nb\nc");
    expect(rows).toEqual([
      { type: "same", left: { number: 1, text: "a" }, right: { number: 1, text: "a" } },
      { type: "added", right: { number: 2, text: "b" } },
      { type: "same", left: { number: 2, text: "c" }, right: { number: 3, text: "c" } },
    ]);
  });

  it("pure delete marks left-only lines removed", () => {
    const rows = diffLines("a\nb\nc", "a\nc");
    expect(rows).toEqual([
      { type: "same", left: { number: 1, text: "a" }, right: { number: 1, text: "a" } },
      { type: "removed", left: { number: 2, text: "b" } },
      { type: "same", left: { number: 3, text: "c" }, right: { number: 2, text: "c" } },
    ]);
  });

  it("replace block pairs removed lines with added lines", () => {
    const rows = diffLines("a\nold\nz", "a\nnew1\nnew2\nz");
    expect(rows).toEqual([
      { type: "same", left: { number: 1, text: "a" }, right: { number: 1, text: "a" } },
      { type: "removed", left: { number: 2, text: "old" } },
      { type: "added", right: { number: 2, text: "new1" } },
      { type: "added", right: { number: 3, text: "new2" } },
      { type: "same", left: { number: 3, text: "z" }, right: { number: 4, text: "z" } },
    ]);
  });

  it("empty left side is all added, empty right side is all removed", () => {
    expect(diffLines("", "x\ny")).toEqual([
      { type: "added", right: { number: 1, text: "x" } },
      { type: "added", right: { number: 2, text: "y" } },
    ]);
    expect(diffLines("x\ny", "")).toEqual([
      { type: "removed", left: { number: 1, text: "x" } },
      { type: "removed", left: { number: 2, text: "y" } },
    ]);
    expect(diffLines("", "")).toEqual([]);
  });

  it("trailing newline does not add a phantom empty line, interior ones survive", () => {
    expect(diffLines("a\n\nb\n", "a\nb\n")).toEqual([
      { type: "same", left: { number: 1, text: "a" }, right: { number: 1, text: "a" } },
      { type: "removed", left: { number: 2, text: "" } },
      { type: "same", left: { number: 3, text: "b" }, right: { number: 2, text: "b" } },
    ]);
  });
});
