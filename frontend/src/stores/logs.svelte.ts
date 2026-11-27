/**
 * Svelte 5 store over the log explorer, mirroring the stores/editor.svelte.ts
 * pattern: a $state singleton plus functions, with the framework-free tail
 * core (TailBuffer) kept outside $state and surfaced through plain scalars —
 * a 20000-entry line buffer must not live under $state proxying. All backend
 * talk goes through services/logs (logRpc, tailTransport); every error lands
 * in `error` as the backend's message (S27) instead of throwing.
 */

import { connection } from "./connection.svelte";
import { TailBuffer } from "../services/logs/tailBuffer";
import { decodeTailFrames } from "../services/logs/tailFrame";
import { MAX_PAGE_SIZE } from "../services/logs/constants";
import { clampPage, fromEnvelope, PAGE_SIZE_OPTIONS } from "../services/logs/pagination";
import { buildWireFilter, conditionsFromInputs, EMPTY_FILTER_INPUTS, hasActiveInputs, type FilterInputs } from "../services/logs/filterBuilder";
import { loadLogSettings, saveLogSettings, RECENT_FILES_MAX } from "../services/logs/logSettings";
import {
  logsExportChunk,
  logsOpen,
  logsSearch,
  tailStop,
  type LogTarget,
  type SearchParams,
} from "../services/logs/logRpc";
import { pluginTailTransport } from "../services/logs/tailTransport";
import type { FilterKind, LogEntry, ParserChoice } from "../services/logs/types";
import { t } from "../lib/i18n";

export type TailStatus = "idle" | "starting" | "live" | "paused" | "stopped" | "error";

export const logsExplorer = $state({
  initialized: false,
  filePath: "",
  opening: false,
  searching: false,
  error: "",
  /** Stable notice key (i18n) for rotation/restart/export outcomes. */
  notice: "",

  parser: "auto" as ParserChoice,
  customPattern: "",
  detectedParser: "",
  fileStats: null as { entries: number; continuationLines: number } | null,

  /** The five always-visible filter boxes; only filled ones filter, and
   * filled ones always join with AND (owner decision 2026-11-27). */
  inputs: { ...EMPTY_FILTER_INPUTS } as FilterInputs,
  sort: "asc" as "asc" | "desc",

  entries: [] as LogEntry[],
  total: 0,
  page: 1,
  pageSize: 100,
  /** Which source the list renders: search pages or the live tail buffer. */
  listMode: "search" as "search" | "tail",

  selected: null as LogEntry | null,
  detailRaw: false,
  /** Bottom detail panel height in px; the top edge drags to resize (persisted). */
  detailHeight: 280,
  /** Recently opened log paths, most recent first (persisted); drives the
   * path autocomplete droplist. */
  recentFiles: [] as string[],

  tailStatus: "idle" as TailStatus,
  tailCount: 0,
  tailSkipped: 0,
  tailDropped: 0,
  autoscroll: true,

  exporting: false,
  exportLines: 0,
});

// Framework-free tail state; `tailVersion` makes mutations render.
const buffer = new TailBuffer();
let tailVersion = $state(0);
let frameCarry: Uint8Array = new Uint8Array(0);
let unbindTail: (() => void) | undefined;
let activeStreamId = "";
let exportCancelled = false;
let settingsReady: Promise<void> | undefined;

function target(): LogTarget {
  if (!connection.connectionId) throw new Error("Not connected");
  return { connectionId: connection.connectionId, file: logsExplorer.filePath };
}

/** Successful opens feed the autocomplete droplist: dedupe, newest first. */
function rememberRecentFile(path: string): void {
  if (path === "") return;
  const next = [path, ...logsExplorer.recentFiles.filter((entry) => entry !== path)].slice(0, RECENT_FILES_MAX);
  logsExplorer.recentFiles = next;
  saveLogSettings({ recentFiles: next });
}

function fail(error: unknown): void {
  logsExplorer.error = error instanceof Error ? error.message : String(error);
}

/** Loads persisted preferences once (FR-4.5); first paint already uses them. */
export function initExplorer(): Promise<void> {
  settingsReady ??= loadLogSettings()
    .then((settings) => {
      logsExplorer.pageSize = settings.pageSize;
      logsExplorer.sort = settings.sort;
      logsExplorer.parser = settings.parser;
      logsExplorer.customPattern = settings.customPattern;
      logsExplorer.detailHeight = settings.detailHeight;
      logsExplorer.recentFiles = settings.recentFiles;
      logsExplorer.initialized = true;
    })
    .catch(() => {
      logsExplorer.initialized = true;
    });
  return settingsReady;
}

// ---- filters (FR-4.3..4.7; always-visible inputs, implicit AND) ----

export function setFilterInput(kind: FilterKind, value: string): void {
  logsExplorer.inputs[kind] = value;
}

/** The conditions the current boxes spell; empty boxes never reach the wire. */
function activeConditions() {
  return conditionsFromInputs(logsExplorer.inputs);
}

export function resetFilters(): void {
  logsExplorer.inputs = { ...EMPTY_FILTER_INPUTS };
  logsExplorer.error = "";
  logsExplorer.notice = "";
  void runSearch();
}

/** Quick-time port (reference app.js L146-152): timeFrom = now - minutes,
 * timeTo cleared, then search. */
export function quickTime(minutes: number): void {
  const pad2 = (value: number) => String(value).padStart(2, "0");
  const date = new Date(Date.now() - minutes * 60000);
  const value = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  logsExplorer.inputs.timeFrom = value;
  logsExplorer.inputs.timeTo = "";
  logsExplorer.page = 1;
  void runSearch();
}

// ---- search list ----

export async function openLogFile(path?: string): Promise<void> {
  if (path !== undefined) logsExplorer.filePath = path.trim();
  stopTail();
  logsExplorer.opening = true;
  logsExplorer.listMode = "search";
  logsExplorer.error = "";
  logsExplorer.notice = "";
  logsExplorer.selected = null;
  logsExplorer.fileStats = null;
  try {
    const summary = await logsOpen(target(), logsExplorer.parser, logsExplorer.customPattern);
    logsExplorer.detectedParser = summary.parser;
    logsExplorer.fileStats = { entries: summary.entries, continuationLines: summary.continuationLines };
    saveLogSettings({ parser: logsExplorer.parser, customPattern: logsExplorer.customPattern });
    rememberRecentFile(logsExplorer.filePath.trim());
    logsExplorer.notice = "logs.notice.opened";
    logsExplorer.page = 1;
    await runSearch();
  } catch (error) {
    fail(error);
  } finally {
    logsExplorer.opening = false;
  }
}

export async function runSearch(): Promise<void> {
  logsExplorer.searching = true;
  logsExplorer.listMode = "search";
  logsExplorer.error = "";
  try {
    const envelope = await logsSearch(searchParamsOf());
    logsExplorer.entries = envelope.entries;
    logsExplorer.detectedParser = envelope.parser;
    Object.assign(logsExplorer, fromEnvelope(envelope));
    logsExplorer.page = clampPage(envelope.page, envelope.total, envelope.pageSize);
  } catch (error) {
    fail(error);
  } finally {
    logsExplorer.searching = false;
  }
}

function searchParamsOf(): SearchParams {
  return {
    ...target(),
    conditions: activeConditions(),
    join: "and",
    parser: logsExplorer.parser,
    customPattern: logsExplorer.customPattern,
    page: logsExplorer.page,
    pageSize: logsExplorer.pageSize,
    sort: logsExplorer.sort,
  };
}

export function setPage(page: number): void {
  logsExplorer.page = clampPage(page, logsExplorer.total, logsExplorer.pageSize);
  void runSearch();
}

export function setPageSize(size: number): void {
  const pageSize = Math.min(Math.max(1, Math.floor(size)), MAX_PAGE_SIZE);
  logsExplorer.pageSize = pageSize;
  logsExplorer.page = 1;
  saveLogSettings({ pageSize });
  void runSearch();
}

export function setSort(sort: "asc" | "desc"): void {
  logsExplorer.sort = sort;
  logsExplorer.page = 1;
  saveLogSettings({ sort });
  void runSearch();
}

export function setParser(parser: ParserChoice): void {
  logsExplorer.parser = parser;
}

/** True when any filter box carries a value; drives the active-filter badge. */
export function filtersActive(): boolean {
  return hasActiveInputs(logsExplorer.inputs);
}

/** The wire filter export re-runs (FR-4.10): exactly what search filtered. */
export function currentWireFilter() {
  return buildWireFilter(activeConditions(), "and");
}

// ---- detail pane (FR-4.18/4.14/4.15) ----

export function selectEntry(entry: LogEntry): void {
  logsExplorer.selected = entry;
  logsExplorer.detailRaw = false;
}

export function closeDetail(): void {
  logsExplorer.selected = null;
}

export function toggleDetailRaw(): void {
  logsExplorer.detailRaw = !logsExplorer.detailRaw;
}

// ---- tail (FR-4.1, FR-4.12) ----

export async function startTail(): Promise<void> {
  if (logsExplorer.tailStatus === "live" || logsExplorer.tailStatus === "paused" || logsExplorer.tailStatus === "starting") return;
  logsExplorer.tailStatus = "starting";
  logsExplorer.error = "";
  logsExplorer.notice = "";
  try {
    const transport = pluginTailTransport();
    // Subscribe before the RPC so frames emitted between the sidecar's
    // first poll and our subscription queue up instead of vanishing.
    const subscription = transport.listen({
      onLines: (payload) => {
        const decoded = decodeTailFrames(payload, frameCarry);
        frameCarry = decoded.rest;
        buffer.append(decoded.lines);
        syncTailScalars();
      },
      onControl: (control) => {
        if (control.streamId !== undefined && control.streamId !== activeStreamId) return;
        applyControl(control);
      },
    });
    try {
      activeStreamId = await transport.start(target().connectionId, logsExplorer.filePath);
    } catch (error) {
      subscription.unbind();
      throw error;
    }
    buffer.clear();
    frameCarry = new Uint8Array(0);
    subscription.setStream(activeStreamId);
    syncTailScalars();
    unbindTail = subscription.unbind;
    logsExplorer.tailStatus = "live";
    logsExplorer.listMode = "tail";
  } catch (error) {
    logsExplorer.tailStatus = "error";
    fail(error);
  }
}

function applyControl(control: { type: string; message?: string }): void {
  // Frames restart the buffer themselves (offset dedup); events only speak.
  switch (control.type) {
    case "reset":
      logsExplorer.notice = "logs.tail.notice.started";
      break;
    case "rotated":
      logsExplorer.notice = "logs.tail.notice.rotated";
      break;
    case "eof":
      logsExplorer.notice = "logs.tail.notice.live";
      break;
    case "error":
      logsExplorer.notice = "";
      logsExplorer.error = control.message ?? "Tail stream error";
      logsExplorer.tailStatus = "error";
      break;
  }
}

export async function stopTail(): Promise<void> {
  unbindTail?.();
  unbindTail = undefined;
  const streamId = activeStreamId;
  activeStreamId = "";
  frameCarry = new Uint8Array(0);
  if (logsExplorer.tailStatus !== "idle" && logsExplorer.tailStatus !== "error") {
    logsExplorer.tailStatus = "stopped";
  }
  if (streamId !== "") {
    try {
      await tailStop(streamId);
    } catch {
      // The stream dies with the task either way; the UI already moved on.
    }
  }
}

export function pauseTail(): void {
  if (logsExplorer.tailStatus !== "live") return;
  buffer.setPaused(true);
  logsExplorer.tailStatus = "paused";
  syncTailScalars();
}

export function resumeTail(): void {
  if (logsExplorer.tailStatus !== "paused") return;
  buffer.setPaused(false);
  logsExplorer.tailStatus = "live";
  syncTailScalars();
}

export function clearTail(): void {
  buffer.clear();
  syncTailScalars();
}

function syncTailScalars(): void {
  logsExplorer.tailCount = buffer.lines.length;
  logsExplorer.tailSkipped = buffer.skipped;
  logsExplorer.tailDropped = buffer.dropped;
  tailVersion += 1;
}

/** Row source for the live list; reading tailVersion keeps renders in sync. */
export function tailRows(): { lines: { offset: number; text: string }[]; version: number } {
  return { lines: buffer.lines, version: tailVersion };
}

// ---- export (FR-4.10) ----

export function cancelExport(): void {
  exportCancelled = true;
}

/** Chunked save loop over logs/export cursors (decision 8), then a browser
 * download of the joined lines. */
export async function runExport(): Promise<void> {
  if (logsExplorer.exporting) return;
  exportCancelled = false;
  logsExplorer.exporting = true;
  logsExplorer.exportLines = 0;
  logsExplorer.error = "";
  try {
    const filter = currentWireFilter();
    const cursor = { line: 0, offset: 0 };
    const chunks: string[] = [];
    while (true) {
      if (exportCancelled) {
        logsExplorer.notice = "logs.export.notice.cancelled";
        return;
      }
      const chunk = await logsExportChunk(target(), filter, logsExplorer.parser, logsExplorer.customPattern, cursor);
      chunks.push(...chunk.lines);
      logsExplorer.exportLines = chunks.length;
      if (chunk.eof) break;
      if (chunk.nextLine <= cursor.line && chunk.nextOffset <= cursor.offset) {
        throw new Error("Export cursor did not advance");
      }
      cursor.line = chunk.nextLine;
      cursor.offset = chunk.nextOffset;
    }
    const name = logsExplorer.filePath.split("/").pop() || "export.log";
    download(`${name}.export.log`, chunks.join("") + (chunks.length > 0 && !chunks[chunks.length - 1].endsWith("\n") ? "\n" : ""));
    logsExplorer.notice = "logs.export.notice.done";
  } catch (error) {
    fail(error);
  } finally {
    logsExplorer.exporting = false;
  }
}

function download(fileName: string, text: string): void {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
}

/** Page size options for the footer select, from the shared cap module. */
export const pageSizeOptions: readonly number[] = PAGE_SIZE_OPTIONS;
