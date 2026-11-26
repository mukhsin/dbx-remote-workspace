/**
 * Pagination math over the logs/search envelope. The backend clamps page
 * size to 1..500 (MAX_PAGE_SIZE) and reports total matched entries; the UI
 * clamps its own page so a filter change never requests an empty page.
 * Pure module, shared by the store and its tests.
 */

import { MAX_PAGE_SIZE } from "./constants";
import type { SearchEnvelope } from "./types";

export const PAGE_SIZE_OPTIONS: readonly number[] = [50, 100, 200, MAX_PAGE_SIZE];

export interface PaginationState {
  total: number;
  page: number;
  pageSize: number;
}

export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
}

/** Page 1-based, pulled inside [1, pages] so out-of-range requests clamp. */
export function clampPage(page: number, total: number, pageSize: number): number {
  return Math.min(Math.max(1, Math.floor(page)), pageCount(total, pageSize));
}

/** Rebuilds pagination from a response envelope, clamping the echoed page
 * and keeping the page size inside the backend's 1..500 clamp. */
export function fromEnvelope(envelope: SearchEnvelope): PaginationState {
  const pageSize = Math.min(Math.max(1, envelope.pageSize), MAX_PAGE_SIZE);
  return {
    total: envelope.total,
    page: clampPage(envelope.page, envelope.total, pageSize),
    pageSize,
  };
}

/** "Page 2 of 7" window: the at most five page numbers centered on current. */
export function pageWindow(current: number, pages: number, width = 5): number[] {
  const start = Math.max(1, Math.min(current - Math.floor(width / 2), pages - width + 1));
  const end = Math.min(pages, start + width - 1);
  const window: number[] = [];
  for (let page = Math.max(1, start); page <= end; page += 1) window.push(page);
  return window;
}
