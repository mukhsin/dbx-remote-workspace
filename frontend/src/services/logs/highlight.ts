/**
 * Match highlighting for entry rows (FR-4.7), ported from the reference's
 * escape/split/mark line renderer (dbx-logviewer ui/app.js L14-41) minus the
 * innerHTML machinery: rows are Svelte text nodes, so splitting into
 * {text, hit} segments replaces the escape-then-stash trick. Keyword terms
 * highlight case-insensitively (the backend's keyword semantics, owner
 * decision 2026-11-27), then regex
 * matches highlight on top; invalid regex sources highlight nothing (the
 * backend error line surfaces them). Pure module, shared by the store and
 * its tests.
 */

import { MAX_HIGHLIGHT_SEGMENTS } from "./constants";

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

/** Keyword terms first, regex matches second (both filters can be active). */
export function highlightRow(text: string, keyword: string | undefined, regex: string | undefined): HighlightSegment[] {
  let segments: HighlightSegment[] = [{ text, hit: false }];
  for (const term of (keyword ?? "").trim().split(/\s+/)) {
    if (term !== "") segments = splitByTerm(segments, term);
  }
  if (regex !== undefined && regex.trim() !== "") segments = splitByRegex(segments, regex);
  return segments;
}

/** Literal case-insensitive split (the backend's keyword terms match
 * case-insensitively); hit segments keep the row's original casing. */
function splitByTerm(segments: HighlightSegment[], term: string): HighlightSegment[] {
  const needle = term.toLowerCase();
  const next: HighlightSegment[] = [];
  for (const segment of segments) {
    if (segment.hit || needle === "") {
      next.push(segment);
      continue;
    }
    let rest = segment.text;
    while (rest !== "" && next.length < MAX_HIGHLIGHT_SEGMENTS) {
      const at = rest.toLowerCase().indexOf(needle);
      if (at === -1) break;
      if (at > 0) next.push({ text: rest.slice(0, at), hit: false });
      next.push({ text: rest.slice(at, at + needle.length), hit: true });
      rest = rest.slice(at + needle.length);
    }
    if (rest !== "" && next.length < MAX_HIGHLIGHT_SEGMENTS) next.push({ text: rest, hit: false });
  }
  return next;
}

function splitByRegex(segments: HighlightSegment[], source: string): HighlightSegment[] {
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, "g");
  } catch {
    // Invalid regex is surfaced by the backend error line; rows stay plain.
    return segments;
  }
  const next: HighlightSegment[] = [];
  for (const segment of segments) {
    if (segment.hit) {
      next.push(segment);
      continue;
    }
    let last = 0;
    for (const match of segment.text.matchAll(pattern)) {
      if (match.index === undefined) break;
      const length = match[0].length;
      if (length === 0) break; // Zero-length matches would loop forever.
      if (match.index > last) next.push({ text: segment.text.slice(last, match.index), hit: false });
      next.push({ text: match[0], hit: true });
      last = match.index + length;
      if (next.length >= MAX_HIGHLIGHT_SEGMENTS) return next;
    }
    if (last < segment.text.length && next.length < MAX_HIGHLIGHT_SEGMENTS) {
      next.push({ text: segment.text.slice(last), hit: false });
    }
  }
  return next.length > 0 ? next : segments;
}
