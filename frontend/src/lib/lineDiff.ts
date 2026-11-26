/**
 * LCS line diff for the conflict dialog's compare view (FR-3.7). Pure.
 * Lines split on "\n": the editor round-trips \r inside line content
 * (EditorState.lineSeparator pin), so CRLF-only differences still show as
 * changed lines, which is the honest compare.
 */

export interface DiffLine {
  number: number;
  text: string;
}

export type DiffRowType = "same" | "removed" | "added";

export interface DiffRow {
  type: DiffRowType;
  left?: DiffLine;
  right?: DiffLine;
}

/** Backtrack budget in DP cells; beyond it the diff degrades to one
 * remove-all/add-all pair instead of freezing the dialog on huge files. */
const MAX_DP_CELLS = 16_000_000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(left: string, right: string): DiffRow[] {
  const a = splitLines(left);
  const b = splitLines(right);
  if (a.length * b.length > MAX_DP_CELLS) {
    return [
      ...a.map((text, index) => ({ type: "removed" as const, left: { number: index + 1, text } })),
      ...b.map((text, index) => ({ type: "added" as const, right: { number: index + 1, text } })),
    ];
  }

  // dp[i][j] = LCS length of a[i..] and b[j..].
  const dp = new Uint32Array((a.length + 1) * (b.length + 1));
  const at = (i: number, j: number): number => i * (b.length + 1) + j;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[at(i, j)] = a[i] === b[j] ? dp[at(i + 1, j + 1)] + 1 : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }

  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ type: "same", left: { number: i + 1, text: a[i] }, right: { number: j + 1, text: b[j] } });
      i += 1;
      j += 1;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      rows.push({ type: "removed", left: { number: i + 1, text: a[i] } });
      i += 1;
    } else {
      rows.push({ type: "added", right: { number: j + 1, text: b[j] } });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) rows.push({ type: "removed", left: { number: i + 1, text: a[i] } });
  for (; j < b.length; j += 1) rows.push({ type: "added", right: { number: j + 1, text: b[j] } });
  return rows;
}
