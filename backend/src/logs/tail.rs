// Live tail engine for the M4 log explorer, following
// yxlongery/dbx-logviewer backend/src/tail.rs (Apache-2.0): the initial probe
// (L203-212), the chunk read with half-line backtrack (L238-261), the 2 s
// remote poll cadence (L99), the last-N window (L32), and the prefix stop
// registry (L42). Modified from original: polling rides the M2 SFTP session
// lease instead of a local path, rotation is identity-based on size plus
// mtime so a same-size rewrite is detected (FR-4.12; the reference only
// caught a length shrink), payload lines ride the binary channel
// logs/tail/<streamId> with control events on logs/tail/event (PLAN_M4
// decision 6), the stop registry keys streams by streamId and cascades by
// connection prefix (decision 10), and probe line selection is a pure helper
// so it is unit-testable without a container.
#![allow(dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dbx_plugin_sdk::PluginEmitter;
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::logs::reader::{read_chunk, split_lines_with_offsets};
use crate::sessions::manager::SessionManager;
use crate::sftp::{SessionLease, SftpClient};

pub(crate) const POLL_INTERVAL: Duration = Duration::from_secs(2);
pub(crate) const INITIAL_PROBE_BYTES: usize = 256 * 1024;
pub(crate) const TAIL_CHUNK_BYTES: usize = 1024 * 1024;
pub(crate) const DEFAULT_LAST_N: usize = 200;
pub(crate) const MAX_LAST_N: usize = 1000;
pub(crate) const TAIL_CHANNEL_PREFIX: &str = "logs/tail/";
pub(crate) const TAIL_EVENT_METHOD: &str = "logs/tail/event";
// A classic `mv` rotation unlinks the path before the new file exists; three
// polls (six seconds) cover the gap without hiding a genuinely gone file.
const MISSING_POLL_GRACE: u32 = 3;

/// russh-sftp 3.0.1 exposes no inode or extended attributes, so identity is
/// size plus mtime seconds. A same-size rewrite inside one mtime second is
/// therefore undetectable at this crate version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileIdentity {
    pub size: u64,
    pub mtime: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Observation {
    Unchanged,
    Appended { from: u64, to: u64 },
    Rotated,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct TailCursor {
    pub offset: u64,
    pub identity: FileIdentity,
}

impl TailCursor {
    pub(crate) fn observe(&mut self, next: FileIdentity) -> Observation {
        let previous = self.identity;
        self.identity = next;
        if next.size < previous.size || next.size < self.offset {
            self.offset = 0;
            return Observation::Rotated;
        }
        if next.size == previous.size {
            if next.mtime != previous.mtime {
                self.offset = 0;
                return Observation::Rotated;
            }
            return Observation::Unchanged;
        }
        Observation::Appended {
            from: self.offset,
            to: next.size,
        }
    }
}

#[derive(Default)]
pub(crate) struct TailRegistry {
    streams: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl TailRegistry {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Registers one stream. A duplicate id stops the previous stream first.
    pub(crate) fn register(&self, stream_id: &str) -> watch::Receiver<bool> {
        let (sender, receiver) = watch::channel(false);
        let replaced = self
            .streams
            .lock()
            .expect("tail registry")
            .insert(stream_id.to_string(), sender);
        if let Some(previous) = replaced {
            let _ = previous.send(true);
        }
        receiver
    }

    pub(crate) fn stop(&self, stream_id: &str) -> bool {
        let removed = self
            .streams
            .lock()
            .expect("tail registry")
            .remove(stream_id);
        match removed {
            Some(sender) => {
                let _ = sender.send(true);
                true
            }
            None => false,
        }
    }

    /// Stops every stream of one connection (`{connectionId}:{file}:{millis}`).
    pub(crate) fn stop_prefix(&self, prefix: &str) -> usize {
        let prefix = format!("{prefix}:");
        let mut streams = self.streams.lock().expect("tail registry");
        let ids: Vec<String> = streams
            .keys()
            .filter(|stream_id| stream_id.starts_with(&prefix))
            .cloned()
            .collect();
        for stream_id in &ids {
            if let Some(sender) = streams.remove(stream_id) {
                let _ = sender.send(true);
            }
        }
        ids.len()
    }

    pub(crate) fn len(&self) -> usize {
        self.streams.lock().expect("tail registry").len()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TailRequest {
    pub stream_id: String,
    pub path: String,
    pub last_n: usize,
}

impl TailRequest {
    pub(crate) fn new(stream_id: String, path: String, last_n: Option<usize>) -> Self {
        Self {
            stream_id,
            path,
            last_n: clamp_last_n(last_n),
        }
    }
}

fn clamp_last_n(last_n: Option<usize>) -> usize {
    last_n.map_or(DEFAULT_LAST_N, |last_n| last_n.clamp(1, MAX_LAST_N))
}

#[derive(Debug, PartialEq, Eq)]
struct ProbeSelection {
    lines: Vec<String>,
    offsets: Vec<u64>,
    from_line: Option<u64>,
    to_line: Option<u64>,
}

/// The last `last_n` lines of the probe. The half-cut first line is dropped
/// when the probe did not start at offset 0. The final line is kept even
/// without a newline, because the cursor starts at EOF and dropping it would
/// lose the file's current last line. Line numbers are only reported when the
/// probe starts at 0; a mid-file probe cannot know them without scanning the
/// whole file, so it reports null instead of a plausible-looking lie.
fn select_probe_lines(probe: &[u8], starts_at_zero: bool, last_n: usize) -> ProbeSelection {
    let (mut lines, _) = split_lines_with_offsets(probe, true);
    if !starts_at_zero && !lines.is_empty() {
        lines.remove(0);
    }
    let total = lines.len();
    let start = total.saturating_sub(last_n);
    let selected = lines.split_off(start);
    let offsets = selected
        .iter()
        .map(|(offset, _)| *offset as u64)
        .collect();
    ProbeSelection {
        lines: selected.into_iter().map(|(_, line)| line).collect(),
        offsets,
        from_line: (starts_at_zero && total > 0).then(|| start as u64 + 1),
        to_line: (starts_at_zero && total > 0).then_some(total as u64),
    }
}

pub(crate) async fn run_tail(
    sftp: Arc<SftpClient>,
    sessions: Arc<SessionManager>,
    emitter: PluginEmitter,
    request: TailRequest,
    mut stop: watch::Receiver<bool>,
) {
    let last_n = clamp_last_n(Some(request.last_n));
    let connection_id = request
        .stream_id
        .split(':')
        .next()
        .unwrap_or_default()
        .to_string();
    let channel = format!("{TAIL_CHANNEL_PREFIX}{}", request.stream_id);
    let lease = match sftp.session(&sessions, &connection_id).await {
        Ok(lease) => lease,
        Err(message) => {
            emit_error(&emitter, &request.stream_id, message);
            return;
        }
    };
    let identity = match stat_identity(&lease, &request.path).await {
        Ok(identity) => identity,
        Err(message) => {
            emit_error(&emitter, &request.stream_id, message);
            return;
        }
    };

    let probe_len = identity.size.min(INITIAL_PROBE_BYTES as u64);
    let probe_start = identity.size - probe_len;
    let probe = if probe_len == 0 {
        Vec::new()
    } else {
        match read_chunk(&lease, &request.path, probe_start, probe_len as usize).await {
            Ok((data, _)) => data,
            Err(message) => {
                emit_error(&emitter, &request.stream_id, message);
                return;
            }
        }
    };
    let selection = select_probe_lines(&probe, probe_start == 0, last_n);
    if !emit_control(
        &emitter,
        &request.stream_id,
        json!({
            "type": "reset",
            "fromLine": selection.from_line,
            "toLine": selection.to_line,
            "size": identity.size,
        }),
    ) {
        return;
    }
    for (line, line_offset) in selection.lines.iter().zip(&selection.offsets) {
        if !emit_line(&emitter, &channel, probe_start + line_offset, line) {
            return;
        }
    }
    if !emit_control(
        &emitter,
        &request.stream_id,
        json!({ "type": "eof", "size": identity.size }),
    ) {
        return;
    }

    let mut cursor = TailCursor {
        offset: identity.size,
        identity,
    };
    let mut missing_polls = 0u32;
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    return;
                }
            }
            _ = tokio::time::sleep(POLL_INTERVAL) => {}
        }

        let next = match stat_identity(&lease, &request.path).await {
            Ok(identity) => {
                missing_polls = 0;
                identity
            }
            Err(message) => {
                // A classic `mv` rotation leaves a short window where the path
                // does not exist; keep the stream alive across a few polls
                // before declaring the file gone.
                if missing_polls < MISSING_POLL_GRACE {
                    missing_polls += 1;
                    continue;
                }
                emit_error(&emitter, &request.stream_id, message);
                return;
            }
        };
        let (from, to) = match cursor.observe(next) {
            Observation::Unchanged => continue,
            Observation::Rotated => {
                if !emit_control(
                    &emitter,
                    &request.stream_id,
                    json!({ "type": "rotated", "size": next.size, "mtime": next.mtime }),
                ) {
                    return;
                }
                (0, next.size)
            }
            Observation::Appended { from, to } => (from, to),
        };

        let mut offset = from;
        while offset < to {
            if *stop.borrow() {
                return;
            }
            let take = (to - offset).min(TAIL_CHUNK_BYTES as u64);
            let (data, at_eof) =
                match read_chunk(&lease, &request.path, offset, take as usize).await {
                    Ok(chunk) => chunk,
                    Err(message) => {
                        emit_error(&emitter, &request.stream_id, message);
                        return;
                    }
                };
            if data.is_empty() {
                break;
            }
            let (lines, consumed) = split_lines_with_offsets(&data, false);
            if consumed == 0 {
                if take == TAIL_CHUNK_BYTES as u64 && !at_eof {
                    // One line longer than the chunk: emit it whole and
                    // advance, so an oversized line cannot stall the tail.
                    if !emit_line(&emitter, &channel, offset, &String::from_utf8_lossy(&data)) {
                        return;
                    }
                    offset += data.len() as u64;
                } else {
                    // The writer has not finished this line yet; the next
                    // growth re-reads it from the same offset.
                    break;
                }
            } else {
                for (line_offset, line) in &lines {
                    if !emit_line(&emitter, &channel, offset + *line_offset as u64, line) {
                        return;
                    }
                }
                offset += consumed as u64;
            }
            if (data.len() as u64) < take {
                break;
            }
        }
        cursor.offset = offset;

        if !emit_control(
            &emitter,
            &request.stream_id,
            json!({ "type": "eof", "size": to }),
        ) {
            return;
        }
    }
}

pub(crate) async fn stat_identity(lease: &SessionLease, path: &str) -> Result<FileIdentity, String> {
    let attributes = lease
        .sftp
        .lock()
        .await
        .metadata(path)
        .await
        .map_err(|error| format!("SFTP stat failed: {error}"))?;
    Ok(FileIdentity {
        size: attributes.size.unwrap_or(0),
        mtime: attributes.mtime,
    })
}

fn emit_control(emitter: &PluginEmitter, stream_id: &str, mut params: Value) -> bool {
    if let Some(object) = params.as_object_mut() {
        object.insert("streamId".to_string(), json!(stream_id));
    }
    emitter.event(TAIL_EVENT_METHOD, params).is_ok()
}

fn emit_error(emitter: &PluginEmitter, stream_id: &str, message: String) {
    let _ = emit_control(
        emitter,
        stream_id,
        json!({ "type": "error", "message": message }),
    );
}

// REQUIREMENTS section 6 pins an 8-byte big-endian offset at the start of every
// binary frame; for a line frame it is the line's byte offset in the file, so a
// receiver can order and dedupe without a second index.
fn emit_line(emitter: &PluginEmitter, channel: &str, offset: u64, line: &str) -> bool {
    let mut frame = Vec::with_capacity(8 + line.len() + 1);
    frame.extend_from_slice(&offset.to_be_bytes());
    frame.extend_from_slice(line.as_bytes());
    frame.push(b'\n');
    emitter.binary(channel, &frame).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_reads_the_first_growth_from_zero() {
        let mut cursor = TailCursor {
            offset: 0,
            identity: FileIdentity {
                size: 0,
                mtime: None,
            },
        };
        let observation = cursor.observe(FileIdentity {
            size: 12,
            mtime: Some(100),
        });
        assert_eq!(observation, Observation::Appended { from: 0, to: 12 });
        assert_eq!(cursor.identity.size, 12);
    }

    #[test]
    fn cursor_reports_an_append_from_the_consumed_offset() {
        let mut cursor = TailCursor {
            offset: 40,
            identity: FileIdentity {
                size: 40,
                mtime: Some(100),
            },
        };
        let observation = cursor.observe(FileIdentity {
            size: 64,
            mtime: Some(101),
        });
        assert_eq!(observation, Observation::Appended { from: 40, to: 64 });
    }

    #[test]
    fn cursor_reads_a_completed_partial_line_on_growth() {
        // The previous read dropped a partial line, so the consumed offset
        // trails the file size; growth must re-read from that offset.
        let mut cursor = TailCursor {
            offset: 35,
            identity: FileIdentity {
                size: 40,
                mtime: Some(100),
            },
        };
        let observation = cursor.observe(FileIdentity {
            size: 48,
            mtime: Some(100),
        });
        assert_eq!(observation, Observation::Appended { from: 35, to: 48 });
    }

    #[test]
    fn cursor_treats_a_shrinking_file_as_rotation() {
        let mut cursor = TailCursor {
            offset: 100,
            identity: FileIdentity {
                size: 100,
                mtime: Some(100),
            },
        };
        assert_eq!(
            cursor.observe(FileIdentity {
                size: 40,
                mtime: Some(101),
            }),
            Observation::Rotated
        );
        assert_eq!(cursor.offset, 0);
        assert_eq!(cursor.identity.size, 40);
    }

    #[test]
    fn cursor_treats_a_same_size_mtime_change_as_rotation() {
        let mut cursor = TailCursor {
            offset: 100,
            identity: FileIdentity {
                size: 100,
                mtime: Some(100),
            },
        };
        assert_eq!(
            cursor.observe(FileIdentity {
                size: 100,
                mtime: Some(101),
            }),
            Observation::Rotated
        );
        assert_eq!(cursor.offset, 0);
    }

    #[test]
    fn cursor_ignores_an_unchanged_identity() {
        let mut cursor = TailCursor {
            offset: 100,
            identity: FileIdentity {
                size: 100,
                mtime: Some(100),
            },
        };
        assert_eq!(
            cursor.observe(FileIdentity {
                size: 100,
                mtime: Some(100),
            }),
            Observation::Unchanged
        );
        assert_eq!(cursor.offset, 100);
    }

    #[test]
    fn registry_stops_an_exact_stream() {
        let registry = TailRegistry::new();
        let _receiver = registry.register("conn:file:1");
        assert_eq!(registry.len(), 1);
        assert!(registry.stop("conn:file:1"));
        assert!(!registry.stop("conn:file:1"));
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn registry_prefix_stop_spares_other_connections() {
        let registry = TailRegistry::new();
        let mut first = registry.register("conn-a:f1:1");
        let mut second = registry.register("conn-a:f2:2");
        let _other = registry.register("conn-b:f1:3");
        let _lookalike = registry.register("conn-ab:f1:4");

        assert_eq!(registry.stop_prefix("conn-a"), 2);
        assert_eq!(registry.len(), 2);
        assert!(*first.borrow_and_update());
        assert!(*second.borrow_and_update());
    }

    #[test]
    fn registry_duplicate_register_stops_the_previous_stream() {
        let registry = TailRegistry::new();
        let mut previous = registry.register("conn:file:1");
        let _current = registry.register("conn:file:1");
        assert_eq!(registry.len(), 1);
        // Replacing drops the old sender, so read the retained stop value
        // rather than probing for a pending change.
        assert!(*previous.borrow_and_update());
    }

    #[test]
    fn last_n_clamps_to_the_pinned_window() {
        assert_eq!(clamp_last_n(None), DEFAULT_LAST_N);
        assert_eq!(clamp_last_n(Some(0)), 1);
        assert_eq!(clamp_last_n(Some(50)), 50);
        assert_eq!(clamp_last_n(Some(MAX_LAST_N)), MAX_LAST_N);
        assert_eq!(clamp_last_n(Some(MAX_LAST_N + 1)), MAX_LAST_N);
    }

    #[test]
    fn probe_takes_the_last_lines_and_numbers_them_from_the_window_start() {
        let selection = select_probe_lines(b"one\ntwo\nthree\n", true, 2);
        assert_eq!(selection.lines, vec!["two", "three"]);
        assert_eq!(selection.offsets, vec![4, 8]);
        assert_eq!(selection.from_line, Some(2));
        assert_eq!(selection.to_line, Some(3));
    }

    #[test]
    fn probe_drops_the_half_cut_first_line() {
        let selection = select_probe_lines(b"alf-cut\ntwo\nthree\n", false, 2);
        assert_eq!(selection.lines, vec!["two", "three"]);
        assert_eq!(selection.offsets, vec![8, 12]);
        // Mid-file the line numbers are unknowable without a full scan, so
        // they are reported as absent rather than as a plausible guess.
        assert_eq!(selection.from_line, None);
        assert_eq!(selection.to_line, None);
    }

    #[test]
    fn probe_keeps_a_final_line_without_a_newline() {
        let selection = select_probe_lines(b"one\ntwo", true, 5);
        assert_eq!(selection.lines, vec!["one", "two"]);
        assert_eq!(selection.offsets, vec![0, 4]);
        assert_eq!(selection.from_line, Some(1));
        assert_eq!(selection.to_line, Some(2));
    }

    #[test]
    fn probe_of_an_empty_file_emits_no_lines() {
        let selection = select_probe_lines(b"", true, 200);
        assert!(selection.lines.is_empty());
        assert_eq!(selection.from_line, None);
        assert_eq!(selection.to_line, None);
    }

    // `#[ignore]` integration test for the live M2 SSH test container
    // (docs/E2E_M2.md environment step: OpenSSH on 127.0.0.1:2222, user
    // `e2e`, ed25519 key auth). Run manually with `cargo test -- --ignored`
    // from `backend/` while the container is up. The tail runs as its own
    // task, payload frames are decoded from the framed emitter sink, and the
    // same-size rewrite is separated by more than one mtime second so the
    // identity change is visible at this crate version.
    #[tokio::test]
    #[ignore]
    async fn tail_streams_appends_and_detects_a_same_size_rotation() {
        use dbx_plugin_sdk::PluginTransport;

        use crate::sftp::container_env::{
            cleanup, env_with_key, mkdirs, unique_work_root, CONNECTION_ID,
        };

        #[derive(Debug)]
        enum Frame {
            Event(Value),
            Binary { channel: String, data: Vec<u8> },
        }

        fn decode_frames(bytes: &[u8]) -> Vec<Frame> {
            let mut frames = Vec::new();
            let mut index = 0;
            while index + 5 <= bytes.len() {
                let kind = bytes[index];
                let length =
                    u32::from_be_bytes(bytes[index + 1..index + 5].try_into().unwrap()) as usize;
                let start = index + 5;
                let end = start + length;
                if end > bytes.len() {
                    break;
                }
                let payload = &bytes[start..end];
                match kind {
                    0 => frames.push(Frame::Event(
                        serde_json::from_slice(payload).expect("event frame"),
                    )),
                    1 => {
                        let channel_len =
                            u16::from_be_bytes(payload[..2].try_into().unwrap()) as usize;
                        let channel = String::from_utf8(payload[2..2 + channel_len].to_vec())
                            .expect("binary channel");
                        frames.push(Frame::Binary {
                            channel,
                            data: payload[2 + channel_len..].to_vec(),
                        });
                    }
                    _ => {}
                }
                index = end;
            }
            frames
        }

        fn lines_on(frames: &[Frame], channel: &str) -> Vec<String> {
            frames
                .iter()
                .filter_map(|frame| match frame {
                    Frame::Binary {
                        channel: sent,
                        data,
                    } if sent == channel && data.len() >= 8 => Some(
                        String::from_utf8_lossy(&data[8..])
                            .trim_end_matches('\n')
                            .to_string(),
                    ),
                    _ => None,
                })
                .collect()
        }

        fn line_offsets(frames: &[Frame], channel: &str) -> Vec<u64> {
            frames
                .iter()
                .filter_map(|frame| match frame {
                    Frame::Binary {
                        channel: sent,
                        data,
                    } if sent == channel && data.len() >= 8 => {
                        Some(u64::from_be_bytes(data[..8].try_into().unwrap()))
                    }
                    _ => None,
                })
                .collect()
        }

        async fn wait_for(
            sink: &Arc<Mutex<Vec<u8>>>,
            predicate: impl Fn(&[Frame]) -> bool,
        ) -> Vec<Frame> {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let frames = decode_frames(&sink.lock().expect("sink"));
                if predicate(&frames) {
                    return frames;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "tail did not reach the expected state in time"
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }

        struct Sink(Arc<Mutex<Vec<u8>>>);

        impl std::io::Write for Sink {
            fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
                self.0.lock().expect("sink").extend_from_slice(buffer);
                Ok(buffer.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let env = env_with_key().await.expect("container env");
        let root = unique_work_root("u4");
        mkdirs(&env, &root).await.expect("work root");
        let path = format!("{root}/live.log");
        env.client
            .write(
                &env.sessions,
                CONNECTION_ID,
                &path,
                b"first line\nsecond line\n",
            )
            .await
            .expect("seed log");

        let stream_id = format!("{CONNECTION_ID}:{path}:1");
        let channel = format!("{TAIL_CHANNEL_PREFIX}{stream_id}");
        let sink = Arc::new(Mutex::new(Vec::new()));
        let emitter = PluginEmitter::for_tests(
            Arc::new(Mutex::new(
                Box::new(Sink(Arc::clone(&sink))) as Box<dyn std::io::Write + Send>
            )),
            PluginTransport::Framed,
        );
        let registry = TailRegistry::new();
        let stop = registry.register(&stream_id);
        let handle = tokio::spawn(run_tail(
            Arc::new(SftpClient::new()),
            Arc::clone(&env.sessions),
            emitter,
            TailRequest::new(stream_id.clone(), path.clone(), Some(2)),
            stop,
        ));

        let frames = wait_for(&sink, |frames| lines_on(frames, &channel).len() >= 2).await;
        assert_eq!(
            lines_on(&frames, &channel),
            vec!["first line", "second line"]
        );
        assert_eq!(line_offsets(&frames, &channel), vec![0, 11]);
        assert!(frames.iter().any(|frame| matches!(
            frame,
            Frame::Event(event)
                if event["type"] == "reset"
                    && event["streamId"].as_str() == Some(stream_id.as_str())
                    && event["fromLine"] == 1
                    && event["toLine"] == 2
        )));

        env.client
            .write(
                &env.sessions,
                CONNECTION_ID,
                &path,
                b"first line\nsecond line\nthird line\n",
            )
            .await
            .expect("append line");
        let frames = wait_for(&sink, |frames| {
            lines_on(frames, &channel)
                .iter()
                .any(|line| line == "third line")
        })
        .await;
        assert!(frames.iter().all(|frame| match frame {
            Frame::Binary { channel: sent, .. } => sent == &channel,
            Frame::Event(_) => true,
        }));

        tokio::time::sleep(Duration::from_millis(1100)).await;
        env.client
            .write(
                &env.sessions,
                CONNECTION_ID,
                &path,
                b"first line\nsecond line\nROTATED!!!\n",
            )
            .await
            .expect("same-size rewrite");
        let frames = wait_for(&sink, |frames| {
            frames.iter().any(|frame| {
                matches!(
                    frame,
                    Frame::Event(event) if event["type"] == "rotated"
                )
            })
        })
        .await;
        assert!(frames.iter().any(|frame| matches!(
            frame,
            Frame::Event(event)
                if event["type"] == "rotated" && event["size"] == 34
        )));
        assert!(lines_on(&frames, &channel)
            .iter()
            .any(|line| line == "ROTATED!!!"));

        assert!(registry.stop(&stream_id));
        handle.await.expect("tail task");
        cleanup(&env, &root).await;
    }
}
