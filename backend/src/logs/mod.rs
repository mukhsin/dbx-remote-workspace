// Log explorer modules. The M4 dispatch arms in main.rs (logs/open, read,
// search, tail/start, tail/stop, export) consume the parser, reader, tail
// engine, and search orchestration; reader::read_slice stays ahead of its
// caller (framed-line paging for the UI lane), so dead-code allowances
// remain where an engine helper has no in-crate call site yet.
#![allow(dead_code)]

pub(crate) mod entry;
pub(crate) mod filter;
pub(crate) mod parser;
pub(crate) mod path;
pub(crate) mod payload;
pub(crate) mod reader;
pub(crate) mod search;
pub(crate) mod tail;
pub(crate) mod time;
pub(crate) mod xml;

// Cap on entries returned per search keeps the JSON response under the
// transport's 8 MiB frame limit (PLAN_M4 contract decision 9).
pub(crate) const MAX_RETURN_LINES: usize = 20000;

// Largest page a client may request; larger values are clamped
// (PLAN_M4 contract decision 9).
pub(crate) const MAX_PAGE_SIZE: usize = 500;

// Context lines on each side of a hit; larger values are clamped
// (PLAN_M4 contract decision 9).
pub(crate) const MAX_CONTEXT: usize = 20;

// Page size used when a search request omits one
// (PLAN_M4 contract decision 9).
pub(crate) const DEFAULT_PAGE_SIZE: usize = 100;

// Export chunk stops (PLAN_M4 contract decision 8): a chunk carries at most
// 5000 output lines or 1 MiB of file bytes, whichever comes first. The scan
// ceiling lets one entry bigger than a chunk complete inside a single call
// instead of leaving the cursor stuck on it forever.
pub(crate) const EXPORT_MAX_LINES: usize = 5000;
pub(crate) const EXPORT_MAX_BYTES: usize = 1024 * 1024;
pub(crate) const EXPORT_MAX_SCAN: usize = 8 * 1024 * 1024;
