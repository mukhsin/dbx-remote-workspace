/**
 * logs/* RPC wrappers over the plugin bridge, one function per method of the
 * landed dispatch (backend/src/main.rs): logs/open, logs/search,
 * logs/tail/start, logs/tail/stop, logs/export. Export and search share the
 * filter/parser params, so both build them the same way here.
 */

import { invoke } from "../rpc";
import { buildWireFilter } from "./filterBuilder";
import type { FilterCondition, FilterJoin, OpenSummary, ExportChunk, ParserChoice, SearchEnvelope, WireFilter } from "./types";

/** Params every logs/* method takes; `file` is an absolute remote path
 * (PLAN_M4 decision 1) normalized at the backend boundary. */
export interface LogTarget {
  connectionId: string;
  file: string;
}

export interface SearchParams extends LogTarget {
  conditions: FilterCondition[];
  join: FilterJoin;
  parser: ParserChoice;
  customPattern: string;
  page: number;
  pageSize: number;
  sort: "asc" | "desc";
}

/** The parser override plus the settings-driven custom pattern (FR-4.13/4.17). */
export function parserParams(parser: ParserChoice, customPattern: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (parser !== "auto") params.parser = parser;
  const pattern = customPattern.trim();
  if (pattern !== "") params.customPattern = pattern;
  return params;
}

/** Filters always ride so export re-runs exactly what search showed (FR-4.10). */
export function searchParams(params: SearchParams): Record<string, unknown> {
  return {
    connectionId: params.connectionId,
    file: params.file,
    ...parserParams(params.parser, params.customPattern),
    filter: buildWireFilter(params.conditions, params.join),
    page: params.page,
    pageSize: params.pageSize,
    sort: params.sort,
  };
}

export function logsOpen(target: LogTarget, parser: ParserChoice, customPattern: string): Promise<OpenSummary> {
  return invoke<OpenSummary>("logs/open", {
    connectionId: target.connectionId,
    file: target.file,
    ...parserParams(parser, customPattern),
  });
}

export function logsSearch(params: SearchParams): Promise<SearchEnvelope> {
  return invoke<SearchEnvelope>("logs/search", searchParams(params));
}

export function tailStart(target: LogTarget, lastN?: number): Promise<{ streamId: string }> {
  const params: Record<string, unknown> = { connectionId: target.connectionId, file: target.file };
  if (lastN !== undefined) params.lastN = lastN;
  return invoke<{ streamId: string }>("logs/tail/start", params);
}

export function tailStop(streamId: string): Promise<{ success: boolean }> {
  return invoke<{ success: boolean }>("logs/tail/stop", { streamId });
}

export function logsExportChunk(
  target: LogTarget,
  filter: WireFilter,
  parser: ParserChoice,
  customPattern: string,
  cursor: { line: number; offset: number },
): Promise<ExportChunk> {
  return invoke<ExportChunk>("logs/export", {
    connectionId: target.connectionId,
    file: target.file,
    ...parserParams(parser, customPattern),
    filter,
    cursor,
  });
}
