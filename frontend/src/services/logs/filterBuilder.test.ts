import { describe, expect, it } from "vitest";
import {
  buildWireFilter,
  conditionsFromInputs,
  EMPTY_FILTER_INPUTS,
  hasActiveInputs,
  normalizeLocalTime,
  type FilterInputs,
} from "./filterBuilder";

function inputs(partial: Partial<FilterInputs>): FilterInputs {
  return { ...EMPTY_FILTER_INPUTS, ...partial };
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

describe("conditionsFromInputs keeps only filled boxes", () => {
  it("maps every filled box onto its wire kind, blanks dropped", () => {
    const conditions = conditionsFromInputs(
      inputs({ keyword: "ORA- connection lost", level: "ERROR", timeFrom: "2026-11-25T14:00", regex: "   " }),
    );
    expect(conditions.map((condition) => condition.kind)).toEqual(["keyword", "level", "timeFrom"]);
    expect(conditions[0].value).toBe("ORA- connection lost");
    expect(conditions[2].value).toBe("2026-11-25 14:00:00");
  });

  it("keeps ids stable per kind so svelte keys stay put", () => {
    const conditions = conditionsFromInputs(inputs({ keyword: "x", regex: "y", timeTo: "2026-11-25T18:00:00" }));
    expect(conditions.map((condition) => condition.id)).toEqual([1, 2, 5]);
    expect(conditionsFromInputs(EMPTY_FILTER_INPUTS)).toEqual([]);
  });
});

describe("buildWireFilter flattens to the search wire shape", () => {
  it("carries the AND join and normalized values", () => {
    const filter = buildWireFilter(conditionsFromInputs(inputs({ keyword: "a", timeFrom: "2026-11-25T14:00" })), "and");
    expect(filter).toEqual({ join: "and", keyword: "a", timeFrom: "2026-11-25 14:00:00" });
  });

  it("an all-empty builder matches everything", () => {
    expect(buildWireFilter(conditionsFromInputs(EMPTY_FILTER_INPUTS), "and")).toEqual({ join: "and" });
  });
});

describe("hasActiveInputs", () => {
  it("is false for blank boxes and true for any filled box", () => {
    expect(hasActiveInputs(EMPTY_FILTER_INPUTS)).toBe(false);
    expect(hasActiveInputs(inputs({ keyword: "  " }))).toBe(false);
    expect(hasActiveInputs(inputs({ level: "WARN" }))).toBe(true);
  });
});
