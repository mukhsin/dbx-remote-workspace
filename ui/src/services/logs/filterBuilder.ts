/**
 * Filter-builder state: conditions to the logs/search wire filter. The
 * backend's log_filter accepts one slot per kind (keyword/regex/level/
 * timeFrom/timeTo) plus a join (FR-4.6), so the builder holds at most one
 * condition of each kind; keyword itself is multi-word (backend splits on
 * whitespace). Pure module, shared by the store and its tests.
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

/** True when the kind has no slot yet; drives the add-condition menu. */
export function kindAvailable(conditions: FilterCondition[], kind: FilterKind): boolean {
  return !conditions.some((condition) => condition.kind === kind);
}

/** A non-blank value for the wire, normalized for time kinds. */
function wireValue(condition: FilterCondition): string {
  return condition.kind === "timeFrom" || condition.kind === "timeTo"
    ? normalizeLocalTime(condition.value)
    : condition.value.trim();
}

/** Flattens conditions into the wire filter; empty and blank conditions
 * drop out, so an all-empty builder sends `{join}` and matches everything. */
export function buildWireFilter(conditions: FilterCondition[], join: FilterJoin): WireFilter {
  const filter: WireFilter = { join };
  for (const condition of conditions) {
    const value = wireValue(condition);
    if (value !== "") filter[condition.kind] = value;
  }
  return filter;
}

/** True when at least one condition carries a non-blank value. */
export function hasActiveFilter(conditions: FilterCondition[]): boolean {
  return conditions.some((condition) => wireValue(condition) !== "");
}

/** Next free id; callers keep the counter in their own state. */
export function nextConditionId(conditions: FilterCondition[]): number {
  return conditions.reduce((max, condition) => Math.max(max, condition.id), 0) + 1;
}
