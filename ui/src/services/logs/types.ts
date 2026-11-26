/**
 * Wire types of the logs/* RPC surface, mirroring the landed dispatch in
 * backend/src/main.rs and docs/E2E_M4.md "Wire yang di-drive": search answers
 * as a {total, page, pageSize, truncated, entries, parser} envelope, tail
 * payload rides binary frames (8-byte BE offset + UTF-8 line + newline) with
 * control events on logs/tail/event.
 */

export type ParserName = "log4j" | "json" | "plain" | "custom";
/** What the UI select offers; "auto" sends no parser param (FR-4.13). */
export type ParserChoice = "auto" | ParserName;

/** One parsed entry of a logs/search page (backend search.rs SearchEntry). */
export interface LogEntry {
  no: number;
  ts?: string;
  level?: string;
  message: string;
  /** Payload already formatted backend-side (FR-4.18); shown pretty as-is. */
  payload?: string;
  /** First line plus continuation lines (FR-4.14/15); the raw view. */
  raw: string;
}

export interface SearchEnvelope {
  total: number;
  page: number;
  pageSize: number;
  truncated: boolean;
  entries: LogEntry[];
  parser: string;
}

export interface OpenSummary {
  parser: string;
  entries: number;
  continuationLines: number;
}

export interface ExportChunk {
  lines: string[];
  nextLine: number;
  nextOffset: number;
  eof: boolean;
}

export type FilterKind = "keyword" | "regex" | "level" | "timeFrom" | "timeTo";
export type FilterJoin = "and" | "or";

export interface FilterCondition {
  id: number;
  kind: FilterKind;
  value: string;
}

/** The filter object log_filter parses (backend main.rs); one slot per kind. */
export interface WireFilter {
  join: FilterJoin;
  keyword?: string;
  regex?: string;
  level?: string;
  timeFrom?: string;
  timeTo?: string;
}

/** One decoded line frame: file byte offset + full UTF-8 line. */
export interface TailLine {
  offset: number;
  text: string;
}

export type TailEventType = "reset" | "rotated" | "eof" | "error";

export interface TailControl {
  type: TailEventType;
  streamId?: string;
  size?: number;
  fromLine?: number;
  toLine?: number;
  mtime?: number;
  message?: string;
}
