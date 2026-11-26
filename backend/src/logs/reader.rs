// Incremental byte-offset reads for the M4 log explorer, following the
// bounded read pattern of yxlongery/dbx-logviewer backend/src/download.rs and
// the half-line backtrack of backend/src/tail.rs L238-261 (Apache-2.0).
// Modified from original: reads ride the M2 SFTP session lease instead of a
// local path, a 1 MiB ceiling with an oversize-line fallback keeps one huge
// line from stalling the reader (the reference backtracked the whole chunk
// and never advanced), the EOF flag comes from a one-byte read probe, and
// decoding is lossy so a bad byte never drops a line (FR-4.14). The
// logs/read dispatch consumes read_chunk (raw bounded bytes); read_slice
// stays for a framed-line paging consumer, so its allowance remains.
#![allow(dead_code)]

use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};

use crate::sftp::SessionLease;

// NFR-2.2 pins inline reads at 256 KiB with an offset and a truncated flag.
pub(crate) const DEFAULT_READ_BYTES: usize = 256 * 1024;

// One MiB is the hard ceiling for one read. A line longer than this is
// emitted in whole chunks and the reader advances past it, so no line can
// stall the stream (FR-4.14).
pub(crate) const MAX_READ_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub(crate) struct Slice {
    pub lines: Vec<String>,
    pub next_offset: u64,
    pub eof: bool,
    pub truncated: bool,
}

/// One bounded read at `offset`, framed into complete lines. The trailing
/// partial line is kept for the next call unless the read reached EOF.
pub(crate) async fn read_slice(
    lease: &SessionLease,
    path: &str,
    offset: u64,
    max_bytes: usize,
) -> Result<Slice, String> {
    let cap = max_bytes.clamp(1, MAX_READ_BYTES);
    let (mut data, mut at_eof) = read_chunk(lease, path, offset, cap).await?;
    if !at_eof && cap < MAX_READ_BYTES && !data.contains(&b'\n') {
        // No line boundary in the cap: extend once so a long line is framed
        // by one read instead of a pathological backtrack loop.
        let (mut tail, eof) = read_chunk(
            lease,
            path,
            offset + data.len() as u64,
            MAX_READ_BYTES - cap,
        )
        .await?;
        at_eof = eof;
        data.append(&mut tail);
    }
    let frame = frame_chunk(&data, at_eof);
    Ok(Slice {
        lines: frame.lines,
        next_offset: offset + frame.consumed as u64,
        eof: frame.eof,
        truncated: frame.truncated,
    })
}

/// One raw bounded read at `offset`: the bytes plus whether the read reached
/// end of file. The tail engine consumes the raw bytes because it has to
/// backtrack a half-cut line itself.
pub(crate) async fn read_chunk(
    lease: &SessionLease,
    path: &str,
    offset: u64,
    max_bytes: usize,
) -> Result<(Vec<u8>, bool), String> {
    let cap = max_bytes.clamp(1, MAX_READ_BYTES);
    let mut file = lease
        .sftp
        .lock()
        .await
        .open(path)
        .await
        .map_err(|error| format!("SFTP open failed: {error}"))?;
    if offset > 0 {
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|error| format!("SFTP seek failed: {error}"))?;
    }
    let mut data = Vec::with_capacity(cap + 1);
    file.take(cap as u64 + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| format!("SFTP read failed: {error}"))?;
    // The extra byte decides whether more content follows the cap.
    let more = data.len() > cap;
    data.truncate(cap);
    Ok((data, !more))
}

struct ChunkFrame {
    lines: Vec<String>,
    consumed: usize,
    eof: bool,
    truncated: bool,
}

/// Decides what one bounded chunk yields. A chunk with no newline at all is
/// a single oversized line: it is emitted whole and consumed, because waiting
/// for a boundary that never arrives would stall the reader.
fn frame_chunk(data: &[u8], at_eof: bool) -> ChunkFrame {
    if data.is_empty() {
        return ChunkFrame {
            lines: Vec::new(),
            consumed: 0,
            eof: at_eof,
            truncated: false,
        };
    }
    if !data.contains(&b'\n') {
        return ChunkFrame {
            lines: vec![decode_line(data)],
            consumed: data.len(),
            eof: at_eof,
            truncated: !at_eof,
        };
    }
    let (lines, consumed) = split_complete_lines(data, at_eof);
    ChunkFrame {
        lines,
        consumed,
        eof: at_eof,
        truncated: !at_eof,
    }
}

/// Splits on `\n`, strips a trailing `\r` from each line, and returns each
/// line with its start byte index plus the bytes consumed by the lines kept.
/// The final unterminated line is dropped unless `at_eof`.
pub(crate) fn split_lines_with_offsets(
    bytes: &[u8],
    at_eof: bool,
) -> (Vec<(usize, String)>, usize) {
    let mut lines = Vec::new();
    let mut start = 0;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            lines.push((start, decode_line(&bytes[start..index])));
            start = index + 1;
        }
    }
    if at_eof && start < bytes.len() {
        lines.push((start, decode_line(&bytes[start..])));
        start = bytes.len();
    }
    (lines, start)
}

pub(crate) fn split_complete_lines(bytes: &[u8], at_eof: bool) -> (Vec<String>, usize) {
    let (lines, consumed) = split_lines_with_offsets(bytes, at_eof);
    (lines.into_iter().map(|(_, line)| line).collect(), consumed)
}

fn decode_line(bytes: &[u8]) -> String {
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_crlf_and_strips_carriage_returns() {
        let (lines, consumed) = split_complete_lines(b"one\r\ntwo\r\n", true);
        assert_eq!(lines, vec!["one", "two"]);
        assert_eq!(consumed, 10);
    }

    #[test]
    fn keeps_the_trailing_line_only_at_eof() {
        let (lines, consumed) = split_complete_lines(b"one\ntwo", false);
        assert_eq!(lines, vec!["one"]);
        assert_eq!(consumed, 4);

        let (lines, consumed) = split_complete_lines(b"one\ntwo", true);
        assert_eq!(lines, vec!["one", "two"]);
        assert_eq!(consumed, 7);
    }

    #[test]
    fn empty_input_yields_no_lines() {
        let (lines, consumed) = split_complete_lines(b"", true);
        assert!(lines.is_empty());
        assert_eq!(consumed, 0);
    }

    #[test]
    fn keeps_a_complete_line_and_backtracks_the_partial() {
        let (lines, consumed) = split_complete_lines(b"done\nhalf", false);
        assert_eq!(lines, vec!["done"]);
        assert_eq!(consumed, 5);
    }

    #[test]
    fn multi_line_chunk_consumes_every_terminated_line() {
        let (lines, consumed) = split_complete_lines(b"a\nb\nc\n", false);
        assert_eq!(lines, vec!["a", "b", "c"]);
        assert_eq!(consumed, 6);
    }

    #[test]
    fn line_offsets_are_start_indices_in_the_chunk() {
        let (lines, consumed) = split_lines_with_offsets(b"aa\nbbb\r\nc", true);
        assert_eq!(
            lines,
            vec![
                (0, "aa".to_string()),
                (3, "bbb".to_string()),
                (8, "c".to_string())
            ]
        );
        assert_eq!(consumed, 9);
    }

    #[test]
    fn invalid_utf8_stays_lossy_without_losing_the_line() {
        let (lines, _) = split_complete_lines(b"ok\n\xff\xfe\n", true);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "ok");
        assert!(lines[1].contains('\u{FFFD}'), "{:?}", lines[1]);
    }

    #[test]
    fn frame_chunk_keeps_an_eof_partial_as_a_line() {
        let frame = frame_chunk(b"a\nb", true);
        assert_eq!(frame.lines, vec!["a", "b"]);
        assert_eq!(frame.consumed, 3);
        assert!(frame.eof);
        assert!(!frame.truncated);
    }

    #[test]
    fn frame_chunk_reports_more_bytes_as_truncated() {
        let frame = frame_chunk(b"a\n", false);
        assert_eq!(frame.lines, vec!["a"]);
        assert_eq!(frame.consumed, 2);
        assert!(!frame.eof);
        assert!(frame.truncated);
    }

    #[test]
    fn oversized_single_line_advances_the_reader() {
        let chunk = vec![b'x'; MAX_READ_BYTES];
        let frame = frame_chunk(&chunk, false);
        assert_eq!(frame.lines.len(), 1);
        assert_eq!(frame.consumed, MAX_READ_BYTES);
        assert!(!frame.eof);
        assert!(frame.truncated);
    }

    #[test]
    fn oversized_single_line_at_eof_is_not_truncated() {
        let chunk = vec![b'x'; MAX_READ_BYTES];
        let frame = frame_chunk(&chunk, true);
        assert_eq!(frame.lines.len(), 1);
        assert_eq!(frame.consumed, MAX_READ_BYTES);
        assert!(frame.eof);
        assert!(!frame.truncated);
    }
}
