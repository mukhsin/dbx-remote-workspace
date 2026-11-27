/**
 * Log explorer preference persistence (FR-4.5/NFR-4.5) over the same host
 * storage adapter the editor settings use. Every value validates per key
 * and falls back to its default, so a corrupt store never breaks the tab.
 */

import { createPluginKvStore } from "@shared/pluginStorage";
import { MAX_PAGE_SIZE } from "./constants";
import type { ParserChoice } from "./types";

export interface LogSettings {
  pageSize: number;
  sort: "asc" | "desc";
  parser: ParserChoice;
  customPattern: string;
  /** Bottom detail panel height in px. */
  detailHeight: number;
  /** Recently opened log paths (most recent first); drives the path
   * autocomplete droplist. */
  recentFiles: string[];
}

export const LOG_SETTINGS_DEFAULTS: LogSettings = {
  pageSize: 100,
  sort: "asc",
  parser: "auto",
  customPattern: "",
  detailHeight: 280,
  recentFiles: [],
};

/** Recents kept for the autocomplete droplist. */
export const RECENT_FILES_MAX = 20;
const RECENT_ENTRY_MAX_LEN = 4096;

const PARSERS: readonly ParserChoice[] = ["auto", "log4j", "json", "plain", "custom"];

const store = createPluginKvStore(["logs.pageSize", "logs.sort", "logs.parser", "logs.customPattern", "logs.detailHeight", "logs.recentFiles"]);

/** Detail panel drag range: tall enough to read, never the whole tab. */
export const DETAIL_MIN_HEIGHT = 140;
export const DETAIL_MAX_HEIGHT = 720;

function detailHeightFrom(raw: string | null): number {
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) && value >= DETAIL_MIN_HEIGHT && value <= DETAIL_MAX_HEIGHT
    ? value
    : LOG_SETTINGS_DEFAULTS.detailHeight;
}

function recentsFrom(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry !== "" && entry.length <= RECENT_ENTRY_MAX_LEN)
      .slice(0, RECENT_FILES_MAX);
  } catch {
    return [];
  }
}

function numberFrom(raw: string | null, fallback: number, min: number, max: number): number {
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function parserFrom(raw: string | null): ParserChoice {
  return PARSERS.includes(raw as ParserChoice) ? (raw as ParserChoice) : LOG_SETTINGS_DEFAULTS.parser;
}

function patternFrom(raw: string | null): string {
  return raw !== null && raw.length <= 2048 ? raw : LOG_SETTINGS_DEFAULTS.customPattern;
}

export async function loadLogSettings(): Promise<LogSettings> {
  try {
    await store.ready;
  } catch {
    return { ...LOG_SETTINGS_DEFAULTS };
  }
  return {
    pageSize: numberFrom(store.getItem("logs.pageSize"), LOG_SETTINGS_DEFAULTS.pageSize, 1, MAX_PAGE_SIZE),
    sort: store.getItem("logs.sort") === "desc" ? "desc" : "asc",
    parser: parserFrom(store.getItem("logs.parser")),
    customPattern: patternFrom(store.getItem("logs.customPattern")),
    detailHeight: detailHeightFrom(store.getItem("logs.detailHeight")),
    recentFiles: recentsFrom(store.getItem("logs.recentFiles")),
  };
}

/** Invalid values are dropped; writes go through the same store tiers. */
export function saveLogSettings(partial: Partial<LogSettings>): void {
  if (partial.pageSize !== undefined && Number.isFinite(partial.pageSize) && partial.pageSize >= 1 && partial.pageSize <= MAX_PAGE_SIZE) {
    store.setItem("logs.pageSize", String(partial.pageSize));
  }
  if (partial.sort !== undefined) store.setItem("logs.sort", partial.sort);
  if (partial.parser !== undefined && PARSERS.includes(partial.parser)) {
    store.setItem("logs.parser", partial.parser);
  }
  if (partial.customPattern !== undefined && partial.customPattern.length <= 2048) {
    store.setItem("logs.customPattern", partial.customPattern);
  }
  if (
    partial.detailHeight !== undefined &&
    Number.isFinite(partial.detailHeight) &&
    partial.detailHeight >= DETAIL_MIN_HEIGHT &&
    partial.detailHeight <= DETAIL_MAX_HEIGHT
  ) {
    store.setItem("logs.detailHeight", String(partial.detailHeight));
  }
  if (partial.recentFiles !== undefined) {
    store.setItem("logs.recentFiles", JSON.stringify(partial.recentFiles.slice(0, RECENT_FILES_MAX)));
  }
}
