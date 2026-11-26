import { describe, expect, it } from "vitest";
import {
  buildWireFilter,
  hasActiveFilter,
  kindAvailable,
  nextConditionId,
  normalizeLocalTime,
} from "./filterBuilder";
import type { FilterCondition } from "./types";

let seq = 0;
function condition(kind: FilterCondition["kind"], value: string): FilterCondition {
  seq += 1;
  return { id: seq, kind, value };
}

describe("normalizeLocalTime", () => {
  it("appends seconds to datetime-local minute precision", () => {
    expect(normalizeLocalTime("2026-11-25T14:30")).toBe("2026-11-25 14:30:00");
  });

  it("keeps second precision and swaps T for a space", () => {
    expect(normalizeLocalTime("2026-11-25T14:30:05")).toBe("2026-11-25 14:30:05");
  });

  it("passes unknown text through for the backend to reject (S27)", () => {
    expect(normalizeLocalTime("not-a-time")).toBe("not-a-time");
    expect(normalizeLocalTime("  ")).toBe("");
  });
});

describe("buildWireFilter flattens one slot per kind", () => {
  it("maps every condition kind onto the wire shape", () => {
    const filter = buildWireFilter(
      [
        condition("level", "ERROR"),
        condition("timeFrom", "2026-11-25T14:00"),
        condition("keyword", "ORA- connection lost"),
        condition("regex", "Adapter.*fail"),
        condition("timeTo", "2026-11-25T18:00:00"),
      ],
      "and",
    );
    expect(filter).toEqual({
      join: "and",
      keyword: "ORA- connection lost",
      regex: "Adapter.*fail",
      level: "ERROR",
      timeFrom: "2026-11-25 14:00:00",
      timeTo: "2026-11-25 18:00:00",
    });
  });

  it("drops blank conditions; an all-empty builder matches everything", () => {
    const filter = buildWireFilter([condition("keyword", "   "), condition("level", "")], "or");
    expect(filter).toEqual({ join: "or" });
    expect(hasActiveFilter([condition("keyword", "  ")])).toBe(false);
    expect(hasActiveFilter([condition("level", "ERROR")])).toBe(true);
  });
});

describe("builder slot rules", () => {
  it("offers only kinds without a slot (the wire holds one per kind)", () => {
    const conditions = [condition("keyword", "x"), condition("timeFrom", "2026-11-25T14:00")];
    expect(kindAvailable(conditions, "keyword")).toBe(false);
    expect(kindAvailable(conditions, "timeFrom")).toBe(false);
    expect(kindAvailable(conditions, "regex")).toBe(true);
    expect(kindAvailable([], "level")).toBe(true);
  });

  it("hands out increasing ids", () => {
    const conditions = [condition("keyword", "a"), condition("level", "WARN")];
    expect(nextConditionId(conditions)).toBe(seq + 1);
    expect(nextConditionId([])).toBe(1);
  });
});
