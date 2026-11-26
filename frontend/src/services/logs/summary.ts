/**
 * Level distribution for the page summary bar, ported from the reference's
 * distbar (dbx-logviewer ui/app.js L49-63) but fed by structured levels
 * where the wire carries them (search pages) and a token-boundary heuristic
 * where it doesn't (raw tail lines) — the same word-split rule the backend's
 * Level::from_token applies, so "ERR" never tints an "ERRORS" line. Pure
 * module, shared by the store and its tests.
 */

export interface LevelDistribution {
  error: number;
  warn: number;
  other: number;
  total: number;
}

/** Canonical level token of a raw line, or undefined; first match wins. */
export function levelFromText(text: string): string | undefined {
  const tokens = text.split(/[^A-Za-z0-9]+/);
  for (const token of tokens) {
    const upper = token.toUpperCase();
    if (upper === "ERROR" || upper === "FATAL") return "ERROR";
    if (upper === "WARN" || upper === "WARNING") return "WARN";
    if (upper === "INFO" || upper === "DEBUG" || upper === "TRACE") return upper;
  }
  return undefined;
}

function bucketOf(level: string | undefined): "error" | "warn" | "other" {
  if (level === "ERROR" || level === "FATAL") return "error";
  if (level === "WARN" || level === "WARNING") return "warn";
  return "other";
}

/** Distribution over structured levels (search entries) or raw text (tail). */
export function levelDistribution(rows: Array<{ level?: string; text?: string }>): LevelDistribution {
  const distribution: LevelDistribution = { error: 0, warn: 0, other: 0, total: rows.length };
  for (const row of rows) {
    distribution[bucketOf(row.level ?? levelFromText(row.text ?? ""))] += 1;
  }
  return distribution;
}
