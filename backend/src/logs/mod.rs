// Log explorer modules. path, the filter/time/entry model, the parser, and
// the incremental reader/tail engine arrive before the RPC surface that
// consumes them, so dead-code warnings are expected until those land.
#![allow(dead_code)]

pub(crate) mod entry;
pub(crate) mod filter;
pub(crate) mod parser;
pub(crate) mod path;
pub(crate) mod payload;
pub(crate) mod reader;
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
