/**
 * Visible-window math for the virtualized entry list (FR-4.11). Rows are
 * fixed height and the payload never renders inline (plan risk 4), so a
 * plain slice over scrollTop is enough — no measurement, no libraries.
 * Pure module, shared by the store and its tests.
 */

export interface VirtualWindowInput {
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  total: number;
  overscan: number;
}

export interface VirtualWindow {
  /** First visible row index, overscan included. */
  start: number;
  /** One past the last visible row index, overscan included. */
  end: number;
  /** Spacer height above the first rendered row (px). */
  offsetTop: number;
}

export function visibleWindow(input: VirtualWindowInput): VirtualWindow {
  const { scrollTop, viewportHeight, rowHeight, total, overscan } = input;
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0, offsetTop: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visible = Math.ceil(Math.max(0, viewportHeight) / rowHeight) + 1;
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, first + visible + overscan);
  return { start, end, offsetTop: start * rowHeight };
}
