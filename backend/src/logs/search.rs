// Search orchestration and chunked export for the M4 log explorer, called by
// the RPC dispatch arms in main.rs (logs/open, logs/search, logs/export).
// The search pipeline is fresh composition of the landed logs modules
// (parser, filter, reader) per docs/PLAN_M4.md U5; the per-file parse cache
// is fresh work for NFR-2.7 and PLAN_M4 risk 2. Export chunk mechanics follow
// yxlongery/dbx-logviewer backend/src/download.rs (Apache-2.0), modified from
// original: the reference's chunk cursor counts matching lines and rescans
// from line 0 on every call (download.rs L49-59), which is quadratic; the
// cursor here carries a byte offset resumed at an entry boundary, so a full
// export scans the file once (PLAN_M4 contract decision 8), filtering runs at
// entry level so continuation lines follow their entry (FR-4.15, decision 2),
// and the caps are 5000 lines or 1 MiB of file bytes per chunk.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use serde::Serialize;

use crate::logs::entry::Entry;
use crate::logs::filter::{context_window, paginate, FilterSet};
use crate::logs::parser::{detect, CustomParser, ParseBase, Parser, ParserKind};
use crate::logs::payload;
use crate::logs::reader;
use crate::logs::{
    EXPORT_MAX_BYTES, EXPORT_MAX_LINES, EXPORT_MAX_SCAN, MAX_PAGE_SIZE, MAX_RETURN_LINES,
};
use crate::sftp::SessionLease;

// Where file bytes come from, so the engine reads the same way over SFTP and
// over an in-memory fake in tests (the transfer test_support pattern).
pub(crate) trait ByteSource {
    // Same contract as logs::reader::read_chunk: at most max_bytes, the eof
    // flag says whether more content follows.
    async fn read_chunk(&self, offset: u64, max_bytes: usize) -> Result<(Vec<u8>, bool), String>;
}

/// The real byte source: bounded reads over the M2 SFTP session lease.
pub(crate) struct RemoteFile<'a> {
    pub(crate) lease: &'a SessionLease,
    pub(crate) path: &'a str,
}

impl ByteSource for RemoteFile<'_> {
    async fn read_chunk(&self, offset: u64, max_bytes: usize) -> Result<(Vec<u8>, bool), String> {
        reader::read_chunk(self.lease, self.path, offset, max_bytes).await
    }
}

const DEFAULT_CACHE_FILES: usize = 4;
// Total entry-content bytes (text + message + flattened fields) retained
// across the whole cache; a file bigger than the budget parses fresh on every
// call instead of being retained.
const DEFAULT_CACHE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct CachedFile {
    parser: ParserKind,
    entries: Vec<Entry>,
    bytes: usize,
}

/// Bounded LRU of parsed files (NFR-2.7, PLAN_M4 risk 2): a hot file never
/// re-reads or re-parses, and retained memory cannot exceed max_files files
/// or max_bytes of entry content, whichever binds first.
#[derive(Debug)]
pub(crate) struct ParseCache {
    max_files: usize,
    max_bytes: usize,
    cached_bytes: usize,
    slots: HashMap<String, CachedFile>,
    // Front = least recently used.
    order: VecDeque<String>,
}

impl ParseCache {
    pub(crate) fn new() -> Self {
        Self::with_bounds(DEFAULT_CACHE_FILES, DEFAULT_CACHE_BYTES)
    }

    pub(crate) fn with_bounds(max_files: usize, max_bytes: usize) -> Self {
        Self {
            max_files,
            max_bytes,
            cached_bytes: 0,
            slots: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    pub(crate) fn get(&mut self, key: &str) -> Option<&CachedFile> {
        if !self.slots.contains_key(key) {
            return None;
        }
        self.touch(key);
        self.slots.get(key)
    }

    /// Stores the parsed entries unless they alone exceed the byte budget.
    /// Returns whether the file was retained.
    pub(crate) fn put(&mut self, key: &str, parser: ParserKind, entries: &[Entry]) -> bool {
        let bytes: usize = entries
            .iter()
            .map(|entry| {
                entry.text.len()
                    + entry.message.len()
                    + entry
                        .fields
                        .iter()
                        .map(|(key, value)| key.len() + value.len())
                        .sum::<usize>()
            })
            .sum();
        if bytes > self.max_bytes {
            return false;
        }
        if let Some(old) = self.slots.remove(key) {
            self.cached_bytes -= old.bytes;
        }
        while self.order.len() >= self.max_files || self.cached_bytes + bytes > self.max_bytes {
            let Some(evicted) = self.order.pop_front() else {
                break;
            };
            if let Some(file) = self.slots.remove(&evicted) {
                self.cached_bytes -= file.bytes;
            }
        }
        self.cached_bytes += bytes;
        self.slots.insert(
            key.to_owned(),
            CachedFile {
                parser,
                entries: entries.to_vec(),
                bytes,
            },
        );
        self.order.push_back(key.to_owned());
        true
    }

    fn touch(&mut self, key: &str) {
        if let Some(position) = self.order.iter().position(|existing| existing == key) {
            self.order.remove(position);
        }
        self.order.push_back(key.to_owned());
    }

    #[cfg(test)]
    fn cached_bytes(&self) -> usize {
        self.cached_bytes
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.slots.len()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sort {
    Asc,
    Desc,
}

pub(crate) struct SearchRequest<'a> {
    // FR-4.13: a manual override wins over auto-detection; None detects.
    pub(crate) forced: Option<Parser>,
    pub(crate) custom: Option<&'a CustomParser>,
    pub(crate) filter: &'a FilterSet,
    pub(crate) page: usize,
    pub(crate) page_size: usize,
    pub(crate) sort: Sort,
    pub(crate) context: usize,
}

pub(crate) struct SearchOutcome {
    pub(crate) parser: ParserKind,
    pub(crate) page: SearchPage,
}

// The logs/search wire envelope (docs/E2E_M4.md).
#[derive(Debug, Clone, Serialize)]
pub(crate) struct SearchPage {
    pub(crate) total: usize,
    pub(crate) page: usize,
    #[serde(rename = "pageSize")]
    pub(crate) page_size: usize,
    pub(crate) truncated: bool,
    pub(crate) entries: Vec<SearchEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct SearchEntry {
    pub(crate) no: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) level: Option<&'static str>,
    pub(crate) message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) payload: Option<String>,
    // First line plus continuation lines (FR-4.15), the FR-4.14 raw view.
    pub(crate) raw: String,
}

/// Cache key for one parsed log file: path plus the file's size/mtime
/// fingerprint (`tail::stat_identity`). The cache stores by key alone, so a
/// bare path served the same parse forever — an editor save (sftp/write
/// commits in place) or an appender was invisible to logs/open and
/// logs/search until the LRU evicted the slot. A failed stat keeps the bare
/// path (the old behavior) instead of refusing to open the log.
pub(crate) fn parse_cache_key(file: &str, identity: Option<(u64, Option<u32>)>) -> String {
    match identity {
        Some((size, mtime)) => format!("{file}\u{0}{size}\u{0}{}", mtime.unwrap_or(0)),
        None => file.to_owned(),
    }
}

pub(crate) async fn search<S: ByteSource>(
    source: &S,
    cache: &Mutex<ParseCache>,
    key: &str,
    request: SearchRequest<'_>,
) -> Result<SearchOutcome, String> {
    // The guard never spans an await: RPC requests run concurrently on SDK
    // worker threads, so a search blocked on a remote read must not freeze
    // every other call behind this mutex. Cached entries belong to the
    // parser that produced them; a manual override (FR-4.13) must not read
    // another parser's parse output.
    let cached = {
        let mut guard = cache.lock().expect("parse cache");
        guard.get(key).and_then(|cached| {
            (request
                .forced
                .as_ref()
                .is_none_or(|parser| parser.kind() == cached.parser))
            .then(|| build_page(cached.parser, &cached.entries, &request))
        })
    };
    if let Some(outcome) = cached {
        return Ok(outcome);
    }
    let (parser, entries) = load_entries(source, request.forced.clone(), request.custom).await?;
    cache
        .lock()
        .expect("parse cache")
        .put(key, parser, &entries);
    Ok(build_page(parser, &entries, &request))
}

/// The logs/open parse summary (docs/E2E_M4.md S19): the chosen parser, the
/// entry count, and the continuation lines grouped under those entries.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OpenSummary {
    pub(crate) parser: ParserKind,
    pub(crate) entries: usize,
    pub(crate) continuation_lines: usize,
}

fn count_continuations(entries: &[Entry]) -> usize {
    let lines: usize = entries.iter().map(|entry| entry.line_count as usize).sum();
    lines - entries.len()
}

/// Parses one file for logs/open: full bounded read, one parse, cache put,
/// counts reported. Later logs/search calls on the same file hit the same
/// cache, so open and search never parse the file twice.
pub(crate) async fn open<S: ByteSource>(
    source: &S,
    cache: &Mutex<ParseCache>,
    key: &str,
    forced: Option<Parser>,
    custom: Option<&CustomParser>,
) -> Result<OpenSummary, String> {
    let cached = {
        let mut guard = cache.lock().expect("parse cache");
        guard.get(key).and_then(|cached| {
            (forced
                .as_ref()
                .is_none_or(|parser| parser.kind() == cached.parser))
            .then(|| OpenSummary {
                parser: cached.parser,
                entries: cached.entries.len(),
                continuation_lines: count_continuations(&cached.entries),
            })
        })
    };
    if let Some(summary) = cached {
        return Ok(summary);
    }
    let (parser, entries) = load_entries(source, forced, custom).await?;
    cache
        .lock()
        .expect("parse cache")
        .put(key, parser, &entries);
    Ok(OpenSummary {
        parser,
        entries: entries.len(),
        continuation_lines: count_continuations(&entries),
    })
}

// Head sample an export chunk detects over when the caller sends no parser;
// same size as the parser's own detect sample.
const DETECT_SAMPLE_BYTES: usize = 64 * 1024;

/// The parser an export chunk runs with: the caller's forced parser, else
/// detection over one bounded head sample. Export never rescans the file to
/// pick a parser (decision 8).
pub(crate) async fn resolve_parser<S: ByteSource>(
    source: &S,
    forced: Option<Parser>,
    custom: Option<&CustomParser>,
) -> Result<Parser, String> {
    if let Some(parser) = forced {
        return Ok(parser);
    }
    let (head, _) = source.read_chunk(0, DETECT_SAMPLE_BYTES).await?;
    Ok(detect(&String::from_utf8_lossy(&head), custom).parser)
}

// One full bounded read pass, then a single parse. Files are read in 1 MiB
// chunks so no read exceeds the reader ceiling, but the parsed entries of the
// whole file are needed for filter/sort/total anyway; retention is what the
// cache budget bounds.
async fn load_entries<S: ByteSource>(
    source: &S,
    forced: Option<Parser>,
    custom: Option<&CustomParser>,
) -> Result<(ParserKind, Vec<Entry>), String> {
    let mut data = Vec::new();
    loop {
        let (chunk, eof) = source
            .read_chunk(data.len() as u64, reader::MAX_READ_BYTES)
            .await?;
        let done = eof || chunk.is_empty();
        data.extend_from_slice(&chunk);
        if done {
            break;
        }
    }
    let text = String::from_utf8_lossy(&data);
    let parser = match forced {
        Some(parser) => parser,
        None => detect(&text, custom).parser,
    };
    let entries = parser.parse(&text, ParseBase { offset: 0, line: 1 });
    Ok((parser.kind(), entries))
}

// Filter to matched indexes, order them, slice the page, then expand the
// context window around the page's hits over the full entry list. Sort is by
// entry order rather than timestamp: TimeKey naive and epoch spaces are not
// mutually comparable without tz assumptions, and line order is what the
// reference and the context window already use.
fn build_page(parser: ParserKind, entries: &[Entry], request: &SearchRequest) -> SearchOutcome {
    let matched: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| request.filter.matches(entry))
        .map(|(index, _)| index)
        .collect();
    let newest_first = request.sort == Sort::Desc;
    let ordered: Vec<usize> = if newest_first {
        matched.into_iter().rev().collect()
    } else {
        matched
    };
    let (start, end) = paginate(ordered.len(), request.page, request.page_size);
    let window = context_window(entries, &ordered[start..end], request.context, newest_first);
    let mut page_entries: Vec<SearchEntry> = window
        .iter()
        .map(|line| wire_entry(&entries[line.entry_index]))
        .collect();
    let mut truncated = false;
    if page_entries.len() > MAX_RETURN_LINES {
        page_entries.truncate(MAX_RETURN_LINES);
        truncated = true;
    }
    SearchOutcome {
        parser,
        page: SearchPage {
            total: ordered.len(),
            page: request.page.max(1),
            page_size: request.page_size.clamp(1, MAX_PAGE_SIZE),
            truncated,
            entries: page_entries,
        },
    }
}

fn wire_entry(entry: &Entry) -> SearchEntry {
    SearchEntry {
        no: entry.no,
        ts: entry.time.map(crate::logs::time::format_time),
        level: entry.level.map(|level| level.as_str()),
        message: entry.message.clone(),
        payload: entry.payload.as_ref().map(payload::format),
        raw: entry.text.clone(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct ExportCursor {
    // Output lines emitted so far.
    pub(crate) line: u64,
    // File byte offset the next chunk reads from, always an entry boundary.
    pub(crate) offset: u64,
}

pub(crate) struct ExportChunk {
    pub(crate) lines: Vec<String>,
    pub(crate) next_line: u64,
    pub(crate) next_offset: u64,
    pub(crate) eof: bool,
}

pub(crate) struct ExportRequest<'a> {
    // Export has no auto-detect: the caller passes the parser its open/search
    // context resolved, so no chunk ever re-reads the file head to detect.
    pub(crate) parser: &'a Parser,
    pub(crate) filter: &'a FilterSet,
    pub(crate) cursor: ExportCursor,
}

/// One export chunk from `cursor.offset`. Stateless: the caller echoes
/// `next_line`/`next_offset` back to continue, so chunks are idempotent and
/// repeated calls never re-scan from byte 0 (decision 8).
pub(crate) async fn export_chunk<S: ByteSource>(
    source: &S,
    request: ExportRequest<'_>,
) -> Result<ExportChunk, String> {
    let start = request.cursor.offset;
    let mut data = Vec::new();
    let mut at_eof;
    // A single entry bigger than every cap would leave no complete entry to
    // emit and the cursor could never advance; past this ceiling the chunk is
    // cut mid-entry at a line boundary instead (the next chunk then continues
    // the remaining lines).
    let mut forced_cut = false;
    loop {
        let want = (EXPORT_MAX_SCAN - data.len()).min(reader::MAX_READ_BYTES);
        let (chunk, eof) = source.read_chunk(start + data.len() as u64, want).await?;
        at_eof = eof;
        data.extend_from_slice(&chunk);
        let framed = data.contains(&b'\n');
        if at_eof || chunk.is_empty() || (framed && data.len() >= EXPORT_MAX_BYTES) {
            break;
        }
        if data.len() >= EXPORT_MAX_SCAN {
            forced_cut = !framed;
            break;
        }
    }
    // Cut at the last complete line unless EOF or a forced cut proves the
    // tail cannot grow.
    let cut = if at_eof || forced_cut {
        data.len()
    } else {
        data.iter()
            .rposition(|&byte| byte == b'\n')
            .map_or(0, |position| position + 1)
    };
    let text = String::from_utf8_lossy(&data[..cut]);
    let entries = request.parser.parse(
        &text,
        ParseBase {
            offset: start,
            line: 0,
        },
    );
    // Without EOF the last parsed entry may still gain continuation lines in
    // the next chunk, so it is left for the next cursor position (which is
    // its own start offset). Only the pathological forced cut skips this,
    // because resuming at its start would never advance.
    let keep_all = at_eof || forced_cut;
    let mut keep = if keep_all {
        entries.len()
    } else {
        entries.len().saturating_sub(1)
    };
    // One entry spanning the whole scan window would be dropped every chunk
    // and the cursor could never move past it; emit it (capped below) and
    // split it at the line boundary instead.
    if keep == 0 && !entries.is_empty() {
        keep = 1;
    }
    let mut lines: Vec<String> = Vec::new();
    let mut resume = if keep < entries.len() {
        entries[keep].offset
    } else {
        start + cut as u64
    };
    let mut emitted_first = false;
    for entry in &entries[..keep] {
        if !request.filter.matches(entry) {
            continue;
        }
        let block: Vec<&str> = entry.text.split('\n').collect();
        // The first matching entry always emits, even past the caps, so a
        // chunk can never return without progress; later entries respect
        // both caps at entry boundaries.
        let allow = if emitted_first {
            let room = EXPORT_MAX_LINES.saturating_sub(lines.len());
            let bytes_consumed = (entry.offset - start) as usize;
            // room < block.len() stops BEFORE the entry: a partial emit would
            // orphan its continuations, and the next chunk would parse them
            // as level-less fragments a level filter drops. Only the
            // pathological first entry (one entry spanning the whole scan
            // window) ever splits mid-entry.
            if room == 0 || bytes_consumed >= EXPORT_MAX_BYTES || room < block.len() {
                resume = entry.offset;
                break;
            }
            room.min(block.len())
        } else {
            EXPORT_MAX_LINES.min(block.len())
        };
        lines.extend(block[..allow].iter().map(|line| (*line).to_string()));
        if allow < block.len() {
            // Count raw bytes up to the allow-th newline inside the entry's
            // raw span. Decoded lengths lose the \r on CRLF files and the
            // resume drifts early per emitted line, shredding the next
            // chunk's first entry (the S26 E2E defect). A lossy-decoded bad
            // byte can shift a fragment boundary, never drop or duplicate a
            // line.
            let mut seen = 0usize;
            let mut pos = (entry.offset - start) as usize;
            while pos < cut && seen < allow {
                if data[pos] == b'\n' {
                    seen += 1;
                }
                pos += 1;
            }
            resume = start + pos as u64;
            break;
        }
        emitted_first = true;
    }
    let next_line = request.cursor.line + lines.len() as u64;
    Ok(ExportChunk {
        lines,
        next_line,
        next_offset: resume,
        // EOF only when the file ended and the cursor consumed it all; a cap
        // stop before the end leaves the remaining lines for the next chunk.
        eof: at_eof && resume >= start + cut as u64,
    })
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::logs::entry::Level;
    use crate::logs::filter::{Condition, Join};

    struct MemoryFile {
        bytes: Vec<u8>,
        reads: Cell<usize>,
        read_bytes: Cell<usize>,
    }

    impl MemoryFile {
        fn new(bytes: &[u8]) -> Self {
            Self {
                bytes: bytes.to_vec(),
                reads: Cell::new(0),
                read_bytes: Cell::new(0),
            }
        }

        fn reads(&self) -> usize {
            self.reads.get()
        }

        fn read_bytes(&self) -> usize {
            self.read_bytes.get()
        }
    }

    impl ByteSource for MemoryFile {
        async fn read_chunk(
            &self,
            offset: u64,
            max_bytes: usize,
        ) -> Result<(Vec<u8>, bool), String> {
            self.reads.set(self.reads.get() + 1);
            let start = (offset as usize).min(self.bytes.len());
            let end = (start + max_bytes).min(self.bytes.len());
            self.read_bytes.set(self.read_bytes.get() + end - start);
            Ok((self.bytes[start..end].to_vec(), end == self.bytes.len()))
        }
    }

    fn log_line(day: usize, level: &str, message: &str) -> String {
        format!(
            "2026-01-{day:02} 12:00:{:02},000 {level} com.x.T{day} - {message}",
            day % 60
        )
    }

    fn file_bytes(lines: &[String]) -> Vec<u8> {
        let mut bytes = lines.join("\n").into_bytes();
        bytes.push(b'\n');
        bytes
    }

    fn entry(text: &str) -> Entry {
        Entry {
            no: 1,
            offset: 0,
            line_count: 1,
            level: None,
            time: None,
            text: text.to_string(),
            message: text.to_string(),
            fields: Vec::new(),
            payload: None,
        }
    }

    fn request<'a>(
        filter: &'a FilterSet,
        page: usize,
        page_size: usize,
        sort: Sort,
    ) -> SearchRequest<'a> {
        SearchRequest {
            forced: None,
            custom: None,
            filter,
            page,
            page_size,
            sort,
            context: 0,
        }
    }

    fn no_filter() -> FilterSet {
        FilterSet::compile(Join::And, Vec::new()).unwrap()
    }

    fn level_filter(level: Level) -> FilterSet {
        FilterSet::compile(Join::And, vec![Condition::Level(level)]).unwrap()
    }

    #[tokio::test]
    async fn search_paginates_and_counts_the_full_match_total() {
        let lines: Vec<String> = (1..=6).map(|day| log_line(day, "INFO", "m")).collect();
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = no_filter();

        let page2 = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 2, 2, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        assert_eq!(page2.total, 6);
        assert_eq!(page2.page, 2);
        assert_eq!(page2.page_size, 2);
        assert_eq!(
            page2
                .entries
                .iter()
                .map(|entry| entry.no)
                .collect::<Vec<_>>(),
            vec![3, 4]
        );

        let past = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 9, 2, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        assert_eq!(past.total, 6);
        assert!(past.entries.is_empty());
    }

    #[tokio::test]
    async fn search_sorts_desc_and_expands_context_in_reverse_line_order() {
        let lines = vec![
            log_line(1, "INFO", "a"),
            log_line(2, "ERROR", "b"),
            log_line(3, "INFO", "c"),
            log_line(4, "ERROR", "d"),
            log_line(5, "INFO", "e"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = level_filter(Level::Error);
        let mut req = request(&filter, 1, 10, Sort::Desc);
        req.context = 1;

        let outcome = search(&source, &cache, "c:/a.log", req).await.unwrap();
        assert_eq!(outcome.page.total, 2);
        let nos: Vec<usize> = outcome.page.entries.iter().map(|entry| entry.no).collect();
        assert_eq!(nos, vec![5, 4, 3, 2, 1]);
        let levels: Vec<Option<&'static str>> = outcome
            .page
            .entries
            .iter()
            .map(|entry| entry.level)
            .collect();
        assert_eq!(
            levels,
            vec![
                Some("INFO"),
                Some("ERROR"),
                Some("INFO"),
                Some("ERROR"),
                Some("INFO")
            ]
        );
    }

    #[tokio::test]
    async fn search_combines_and_or_conditions_through_the_engine() {
        let lines = vec![
            log_line(1, "ERROR", "disk full"),
            log_line(2, "ERROR", "all good"),
            log_line(3, "INFO", "disk io done"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());

        let and = FilterSet::compile(
            Join::And,
            vec![
                Condition::Level(Level::Error),
                Condition::Keyword("disk".into()),
            ],
        )
        .unwrap();
        let or = FilterSet::compile(
            Join::Or,
            vec![
                Condition::Level(Level::Error),
                Condition::Keyword("disk".into()),
            ],
        )
        .unwrap();

        let and_total = search(&source, &cache, "c:/a.log", request(&and, 1, 10, Sort::Asc))
            .await
            .unwrap()
            .page
            .total;
        assert_eq!(and_total, 1);

        let or_total = search(&source, &cache, "c:/a.log", request(&or, 1, 10, Sort::Asc))
            .await
            .unwrap()
            .page
            .total;
        assert_eq!(or_total, 3);
    }

    #[tokio::test]
    async fn search_serves_a_hot_file_from_the_cache_without_rereading() {
        let lines: Vec<String> = (1..=3).map(|day| log_line(day, "INFO", "m")).collect();
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = no_filter();

        search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap();
        let reads_after_first = source.reads();
        assert!(reads_after_first > 0);

        let error_filter = level_filter(Level::Error);
        let second = search(
            &source,
            &cache,
            "c:/a.log",
            request(&error_filter, 2, 1, Sort::Asc),
        )
        .await
        .unwrap();
        assert_eq!(source.reads(), reads_after_first);
        assert_eq!(second.page.total, 0, "level filter sees no INFO entries");
        assert_eq!(cache.lock().expect("parse cache").len(), 1);
    }

    #[tokio::test]
    async fn search_reparses_when_the_cache_declines_an_oversized_file() {
        let lines: Vec<String> = (1..=3).map(|day| log_line(day, "INFO", "m")).collect();
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::with_bounds(4, 10));
        let filter = no_filter();

        search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap();
        let reads_after_first = source.reads();
        search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap();
        assert!(source.reads() > reads_after_first);
        assert_eq!(cache.lock().expect("parse cache").len(), 0);
    }

    #[test]
    fn cache_evicts_the_least_recently_used_file_within_the_file_bound() {
        let mut cache = ParseCache::with_bounds(2, 1024 * 1024);
        cache.put("a", ParserKind::PlainText, &[entry("one")]);
        cache.put("b", ParserKind::PlainText, &[entry("two")]);
        assert!(cache.get("a").is_some());

        cache.put("c", ParserKind::PlainText, &[entry("three")]);
        assert_eq!(cache.len(), 2);
        assert!(cache.get("a").is_some(), "touched file stays");
        assert!(cache.get("b").is_none(), "untouched file was evicted");
        assert!(cache.get("c").is_some());
    }

    #[test]
    fn cache_respects_the_byte_budget_across_files() {
        let mut cache = ParseCache::with_bounds(4, 30);
        assert!(cache.put("a", ParserKind::PlainText, &[entry("0123456789")]));
        assert!(cache.put("b", ParserKind::PlainText, &[entry("9876543210")]));
        assert_eq!(cache.len(), 1);
        assert!(cache.get("a").is_none());
        assert!(cache.get("b").is_some());
    }

    #[test]
    fn cache_rejects_a_file_larger_than_the_whole_budget() {
        let mut cache = ParseCache::with_bounds(2, 50);
        let big = entry(&"x".repeat(100));
        assert!(!cache.put("big", ParserKind::PlainText, &[big]));
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.cached_bytes(), 0);
    }

    #[tokio::test]
    async fn search_wire_envelope_matches_the_contract_shape() {
        let lines = vec![
            log_line(1, "ERROR", "payload coming"),
            log_line(2, "ERROR", "payload again"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = no_filter();

        let page = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        let value = serde_json::to_value(&page).unwrap();
        let mut envelope_keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        envelope_keys.sort_unstable();
        assert_eq!(
            envelope_keys,
            vec!["entries", "page", "pageSize", "total", "truncated"]
        );
        let entry = &value["entries"][0];
        let mut entry_keys: Vec<&str> = entry
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        entry_keys.sort_unstable();
        assert_eq!(entry_keys, vec!["level", "message", "no", "raw", "ts"]);
        assert_eq!(entry["no"], 1);
        assert_eq!(entry["level"], "ERROR");
        assert_eq!(entry["ts"], "2026-01-01 12:00:01");

        let plain = MemoryFile::new(b"bare line without a timestamp\n");
        let plain_cache = Mutex::new(ParseCache::new());
        let plain_page = search(
            &plain,
            &plain_cache,
            "c:/b.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        let plain_value = serde_json::to_value(&plain_page).unwrap();
        let mut plain_keys: Vec<&str> = plain_value["entries"][0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        plain_keys.sort_unstable();
        assert_eq!(plain_keys, vec!["message", "no", "raw"]);
    }

    #[tokio::test]
    async fn continuation_lines_ride_inside_raw_and_never_count_as_entries() {
        let lines = vec![
            log_line(1, "ERROR", "boom"),
            "\tat com.x.Main.run(Main.java:42)".to_string(),
            "\tat com.x.Main.call(Main.java:7)".to_string(),
            log_line(2, "INFO", "fine"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = level_filter(Level::Error);

        let page = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        assert_eq!(page.total, 1);
        let entry = &page.entries[0];
        assert_eq!(entry.message, "boom");
        assert!(entry.raw.contains('\n'));
        assert!(entry.raw.contains("Main.java:42"));
    }

    #[tokio::test]
    async fn forced_parser_overrides_auto_detection() {
        let json_lines = vec![
            r#"{"ts":"2026-01-01T00:00:00Z","level":"ERROR","message":"m1"}"#.to_string(),
            r#"{"ts":"2026-01-01T00:00:01Z","level":"INFO","message":"m2"}"#.to_string(),
        ];
        let source = MemoryFile::new(&file_bytes(&json_lines));
        let cache = Mutex::new(ParseCache::new());
        let filter = no_filter();

        let auto = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap();
        assert_eq!(auto.parser, ParserKind::JsonLines);
        assert_eq!(auto.page.total, 2);

        let mut forced = request(&filter, 1, 10, Sort::Asc);
        forced.forced = Some(Parser::PlainText);
        let plain = search(&source, &cache, "c:/a.log", forced).await.unwrap();
        assert_eq!(plain.parser, ParserKind::PlainText);
        // Plain entries carry no structured level, so the level filter sees
        // nothing: the override really did bypass the JSON parser.
        let level = level_filter(Level::Error);
        let mut forced_level = request(&level, 1, 10, Sort::Asc);
        forced_level.forced = Some(Parser::PlainText);
        let filtered = search(&source, &cache, "c:/a.log", forced_level)
            .await
            .unwrap();
        assert_eq!(filtered.parser, ParserKind::PlainText);
        assert_eq!(filtered.page.total, 0);
    }

    #[tokio::test]
    async fn open_reports_parser_and_counts_then_feeds_search_from_the_cache() {
        let lines = vec![
            log_line(1, "ERROR", "boom"),
            "\tat com.x.Main.run(Main.java:42)".to_string(),
            log_line(2, "INFO", "fine"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let cache = Mutex::new(ParseCache::new());

        let summary = open(&source, &cache, "c:/a.log", None, None).await.unwrap();
        assert_eq!(summary.parser, ParserKind::Log4j);
        assert_eq!(summary.entries, 2);
        assert_eq!(summary.continuation_lines, 1);

        // The open parse is shared: a following search of the same file hits
        // the cache and reads no new bytes.
        let reads_after_open = source.reads();
        let filter = no_filter();
        let page = search(
            &source,
            &cache,
            "c:/a.log",
            request(&filter, 1, 10, Sort::Asc),
        )
        .await
        .unwrap()
        .page;
        assert_eq!(page.total, 2);
        assert_eq!(source.reads(), reads_after_open);
    }

    #[tokio::test]
    async fn resolve_parser_uses_the_forced_parser_without_a_head_read() {
        let json_lines = vec![
            r#"{"ts":"2026-01-01T00:00:00Z","level":"ERROR","message":"m1"}"#.to_string(),
            r#"{"ts":"2026-01-01T00:00:01Z","level":"INFO","message":"m2"}"#.to_string(),
        ];
        let source = MemoryFile::new(&file_bytes(&json_lines));

        let forced = resolve_parser(&source, Some(Parser::PlainText), None)
            .await
            .unwrap();
        assert_eq!(forced.kind(), ParserKind::PlainText);
        assert_eq!(source.reads(), 0, "a forced parser needs no sample");

        let detected = resolve_parser(&source, None, None).await.unwrap();
        assert_eq!(detected.kind(), ParserKind::JsonLines);
        assert!(source.reads() > 0);
    }

    fn plain_export_request<'a>(
        source_lines: &'a [String],
        filter: &'a FilterSet,
        cursor: ExportCursor,
    ) -> (MemoryFile, ExportRequest<'a>) {
        let source = MemoryFile::new(&file_bytes(source_lines));
        let req = ExportRequest {
            parser: &Parser::PlainText,
            filter,
            cursor,
        };
        (source, req)
    }

    #[tokio::test]
    async fn export_walks_the_file_once_and_stops_at_the_line_cap() {
        let lines: Vec<String> = (1..=6000).map(|no| format!("line {no}")).collect();
        let filter = no_filter();
        let (source, req) = plain_export_request(&lines, &filter, ExportCursor::default());

        let mut chunk = export_chunk(&source, req).await.unwrap();
        assert_eq!(chunk.lines.len(), EXPORT_MAX_LINES);
        assert_eq!(chunk.next_line, 5000);
        assert!(!chunk.eof);
        assert_eq!(chunk.lines.first().unwrap(), "line 1");

        let mut union = chunk.lines;
        let mut guard = 0;
        while !chunk.eof {
            guard += 1;
            assert!(guard < 10, "export did not terminate");
            let req = ExportRequest {
                parser: &Parser::PlainText,
                filter: &filter,
                cursor: ExportCursor {
                    line: chunk.next_line,
                    offset: chunk.next_offset,
                },
            };
            chunk = export_chunk(&source, req).await.unwrap();
            union.extend(chunk.lines);
        }
        assert_eq!(union, lines);
        // Single pass: one full walk reads at most the file once plus the
        // per-chunk re-read of one entry boundary, never a rescan per chunk.
        assert!(source.read_bytes() < 2 * source.bytes.len());
    }

    #[tokio::test]
    async fn export_stops_at_the_byte_cap_on_an_entry_boundary() {
        let lines: Vec<String> = (1..=300)
            .map(|no| format!("{:09}-{}", no, "x".repeat(9_990)))
            .collect();
        let filter = no_filter();
        let (source, req) = plain_export_request(&lines, &filter, ExportCursor::default());

        let chunk = export_chunk(&source, req).await.unwrap();
        assert!(!chunk.eof);
        assert!(
            chunk.lines.len() < 150,
            "byte cap engaged: {}",
            chunk.lines.len()
        );
        // 10_001 bytes per line; the resume offset lands on a line start.
        assert_eq!(chunk.next_offset % 10_001, 0);
        assert_eq!(chunk.lines.first().unwrap(), &lines[0]);
    }

    #[tokio::test]
    async fn export_applies_the_filter_and_keeps_continuations_with_their_entry() {
        let lines = vec![
            log_line(1, "ERROR", "boom"),
            "\tat com.x.Main.run(Main.java:42)".to_string(),
            "\tat com.x.Main.call(Main.java:7)".to_string(),
            log_line(2, "INFO", "fine"),
            log_line(3, "ERROR", "second"),
        ];
        let source = MemoryFile::new(&file_bytes(&lines));
        let filter = level_filter(Level::Error);
        let req = ExportRequest {
            parser: &Parser::Log4j,
            filter: &filter,
            cursor: ExportCursor::default(),
        };

        let chunk = export_chunk(&source, req).await.unwrap();
        assert!(chunk.eof);
        assert_eq!(chunk.next_line, 4);
        assert_eq!(
            chunk.lines,
            vec![
                lines[0].clone(),
                lines[1].clone(),
                lines[2].clone(),
                lines[4].clone()
            ]
        );
    }

    #[tokio::test]
    async fn export_union_is_exact_when_the_line_cap_splits_a_crlf_entry() {
        // Office logs are CRLF and decode_line strips the \r, so a resume
        // computed from decoded lengths lands one byte early per emitted
        // line. Across a 5000-line cap inside one entry that shreds the
        // next chunk's first entry into a level-less fragment, which a
        // level filter then drops (the S26 E2E defect).
        let mut raw: Vec<String> = Vec::new();
        let mut expected: Vec<String> = Vec::new();
        for no in 1..=2100usize {
            let header = format!(
                "2026-11-26 10:{:02}:{:02},000 ERROR com.app.Logger{:05} (Frame.java:123) - entry {}{}",
                (no / 60) % 60,
                no % 60,
                no,
                no,
                ".".repeat(40)
            );
            raw.push(format!("{header}\r"));
            expected.push(header);
            for cont in 1..=(1 + no % 4) {
                let line = format!(
                    "\tat com.app.Frame{}.run(Frame.java:{}) {}",
                    cont,
                    cont * 7 + no,
                    "x".repeat(150)
                );
                raw.push(format!("{line}\r"));
                expected.push(line);
            }
        }
        let bytes = file_bytes(&raw);
        assert!(
            bytes.len() > EXPORT_MAX_BYTES,
            "fixture must engage the byte cap: {}",
            bytes.len()
        );
        let source = MemoryFile::new(&bytes);
        let filter = level_filter(Level::Error);
        let mut cursor = ExportCursor::default();
        let mut union: Vec<String> = Vec::new();
        let mut chunks = 0;
        loop {
            chunks += 1;
            assert!(chunks < 20, "export did not terminate");
            let chunk = export_chunk(
                &source,
                ExportRequest {
                    parser: &Parser::Log4j,
                    filter: &filter,
                    cursor,
                },
            )
            .await
            .unwrap();
            union.extend(chunk.lines);
            let eof = chunk.eof;
            cursor = ExportCursor {
                line: chunk.next_line,
                offset: chunk.next_offset,
            };
            if eof {
                break;
            }
        }
        assert!(chunks >= 2, "byte cap splits the walk: {chunks}");
        assert_eq!(cursor.line, expected.len() as u64);
        assert_eq!(union, expected, "no fragment or lost line at boundaries");
    }

    #[tokio::test]
    async fn export_is_idempotent_for_the_same_cursor() {
        let lines: Vec<String> = (1..=50).map(|no| format!("line {no}")).collect();
        let filter = no_filter();
        let cursor = ExportCursor {
            line: 3,
            offset: 21,
        };
        let (source, req) = plain_export_request(&lines, &filter, cursor);
        let first = export_chunk(&source, req).await.unwrap();
        let (source2, req2) = plain_export_request(&lines, &filter, cursor);
        let second = export_chunk(&source2, req2).await.unwrap();
        assert_eq!(first.next_offset, second.next_offset);
        assert_eq!(first.next_line, second.next_line);
        assert_eq!(first.lines, second.lines);
    }

    #[tokio::test]
    async fn export_reports_eof_on_an_empty_file_and_past_the_end() {
        let filter = no_filter();
        let (source, req) = {
            let source = MemoryFile::new(b"");
            let req = ExportRequest {
                parser: &Parser::PlainText,
                filter: &filter,
                cursor: ExportCursor::default(),
            };
            (source, req)
        };
        let chunk = export_chunk(&source, req).await.unwrap();
        assert!(chunk.eof);
        assert!(chunk.lines.is_empty());
        assert_eq!(chunk.next_offset, 0);

        let lines = vec!["only".to_string()];
        let (source, req) = plain_export_request(
            &lines,
            &filter,
            ExportCursor {
                line: 0,
                offset: 999,
            },
        );
        let chunk = export_chunk(&source, req).await.unwrap();
        assert!(chunk.eof);
        assert!(chunk.lines.is_empty());
    }

    #[tokio::test]
    async fn export_splits_a_giant_entry_without_losing_bytes() {
        let mut lines = vec![log_line(1, "ERROR", "giant")];
        lines.extend((1..=6000).map(|no| format!("\tat frame {no}")));
        let source = MemoryFile::new(&file_bytes(&lines));
        let filter = no_filter();

        let req = ExportRequest {
            parser: &Parser::Log4j,
            filter: &filter,
            cursor: ExportCursor::default(),
        };
        let chunk = export_chunk(&source, req).await.unwrap();
        assert!(!chunk.eof);
        assert_eq!(chunk.lines.len(), EXPORT_MAX_LINES);

        let req = ExportRequest {
            parser: &Parser::Log4j,
            filter: &filter,
            cursor: ExportCursor {
                line: chunk.next_line,
                offset: chunk.next_offset,
            },
        };
        let tail = export_chunk(&source, req).await.unwrap();
        assert!(tail.eof);

        let mut union = chunk.lines;
        union.extend(tail.lines);
        assert_eq!(union.len(), 6001);
        assert_eq!(union, lines);
    }

    #[test]
    fn parse_cache_key_fingerprints_the_file_and_falls_back_to_the_path() {
        assert_eq!(parse_cache_key("/v/a.log", None), "/v/a.log");
        assert_eq!(
            parse_cache_key("/v/a.log", Some((10, Some(50u32)))),
            "/v/a.log\u{0}10\u{0}50"
        );
        assert_eq!(
            parse_cache_key("/v/a.log", Some((10, None))),
            "/v/a.log\u{0}10\u{0}0"
        );
        // A changed fingerprint must produce a different key, or the cache
        // would serve the old parse after an edit.
        assert_ne!(
            parse_cache_key("/v/a.log", Some((10, Some(50)))),
            parse_cache_key("/v/a.log", Some((11, Some(50))))
        );
        assert_ne!(
            parse_cache_key("/v/a.log", Some((10, Some(50)))),
            parse_cache_key("/v/a.log", Some((10, Some(51))))
        );
    }
}
