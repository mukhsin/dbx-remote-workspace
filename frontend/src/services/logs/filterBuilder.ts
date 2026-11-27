/**
 * Filter-builder state: the logs/search wire filter. The backend's
 * log_filter accepts one slot per kind (keyword/regex/level/timeFrom/
 * timeTo); the builder maps the five always-visible input boxes onto those
 * slots — only filled boxes reach the wire, and filled boxes always join
 * with AND (owner decision 2026-11-27: no add-condition flow, no OR).
 * Pure module, shared by the store and its tests.
 */

import type { FilterCondition, FilterJoin, FilterKind, WireFilter } from "./types";

/** datetime-local yields "YYYY-MM-DDTHH:mm"; the backend's parse_time demands
 * seconds whenever a time is present, so bare minutes gain ":00" and the T
 * separator becomes the space form (the reference's normTime, ui/app.js L147). */
export function normalizeLocalTime(value: string): string {
  const trimmed = value.trim();
  const withSeconds = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(trimmed) ? `${trimmed}:00` : trimmed;
  return withSeconds.replace("T", " ");
}

/** One slot per input box, in the order the pane renders them. */
export interface FilterInputs {
  keyword: string;
  regex: string;
  level: string;
  timeFrom: string;
  timeTo: string;
}

export const EMPTY_FILTER_INPUTS: FilterInputs = { keyword: "", regex: "", level: "", timeFrom: "", timeTo: "" };

const INPUT_ORDER: FilterKind[] = ["keyword", "regex", "level", "timeFrom", "timeTo"];

function wireValue(kind: FilterKind, value: string): string {
  return kind === "timeFrom" || kind === "timeTo" ? normalizeLocalTime(value) : value.trim();
}

/** The conditions the filled boxes spell: one per kind, in render order,
 * blank boxes dropped. Ids stay stable (1..5) — conditions are derived,
 * not user-managed. */
export function conditionsFromInputs(inputs: FilterInputs): FilterCondition[] {
  return INPUT_ORDER.flatMap((kind, index) => {
    const value = wireValue(kind, inputs[kind]);
    return value === "" ? [] : [{ id: index + 1, kind, value }];
  });
}

/** Flattens conditions into the wire filter; blank conditions drop out, so
 * an all-empty builder sends `{join}` and matches everything. Kept taking
 * (conditions, join) so the export lane re-runs exactly what search ran. */
export function buildWireFilter(conditions: FilterCondition[], join: FilterJoin): WireFilter {
  const filter: WireFilter = { join };
  for (const condition of conditions) {
    const value = wireValue(condition.kind, condition.value);
    if (value !== "") filter[condition.kind] = value;
  }
  return filter;
}

/** True when at least one input box carries a non-blank value. */
export function hasActiveInputs(inputs: FilterInputs): boolean {
  return INPUT_ORDER.some((kind) => wireValue(kind, inputs[kind]) !== "");
}
