// Upload push lane, extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs
// (MIT, Copyright (c) 2026 jinpy.he): start_upload (ssh.rs:6563-6750),
// append_upload with its offset validation (ssh.rs:6896-6964), finish_upload
// with the non-blocking background push (ssh.rs:6974-7620, push loop
// 7474-7548) and the resume re-registration (open_resume_spool, spool.rs).
// Modified from original: the sudo lane (ensure_writable, home staging,
// commit_sudo_upload), the gzip/lzpack compression channel, the latin-1 raw
// byte lane, the per-session transfer depth limit and the bandwidth-metrics
// feedback are cut with those lanes; the session id keys are connection ids
// (M2 decision #1); the background push acquires its SFTP session through
// the M1 registry via a SessionLease so the transport cannot be torn down
// mid-push. The finish RPC still returns before the push completes and the
// push reports only through progress events (issue #60 / audit gotcha #4).

use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use uuid::Uuid;

use crate::security::path_validation::normalize_remote_path;
use crate::sftp::client::sftp_error;
use crate::sftp::operations::{commit_remote_file, remote_transfer_paths};

use super::events::{remote_file_name, upload_cancel_error, upload_progress_payload, UploadPhase};
use super::registry::{FinishingUpload, TransferEngine, UploadState};
use super::spool::{open_resume_spool, remove_upload_meta, upload_spool_path, write_upload_meta};
use super::throttle::ProgressThrottle;
use super::{MAX_TRANSFER_SIZE, TRANSFER_CHUNK_SIZE, TRANSFER_PROGRESS_EVENT};

/// The declared-size gate of `start_upload` (reference: ssh.rs:6575).
pub(crate) fn ensure_transfer_size(size: u64) -> Result<(), String> {
    if size > MAX_TRANSFER_SIZE {
        Err(format!(
            "Transfers are limited to {MAX_TRANSFER_SIZE} bytes"
        ))
    } else {
        Ok(())
    }
}

/// Parsed shape of one binary upload frame: `[offset: u64 big-endian 8B |
/// chunk bytes]` (reference: ssh.rs:6902-6910).
fn parse_upload_frame(frame: &[u8]) -> Result<(u64, &[u8]), String> {
    if frame.len() < 8 {
        return Err("Upload chunk is missing its offset".to_string());
    }
    let offset = u64::from_be_bytes(
        frame[..8]
            .try_into()
            .map_err(|_| "Invalid upload offset".to_string())?,
    );
    Ok((offset, &frame[8..]))
}

/// Chunk admission decision (pure, reference ssh.rs:6921-6929): the offset
/// must equal the spooled prefix (a gap or a rewind both mismatch), and the
/// chunk must fit inside the declared file.
fn validate_chunk(
    received: u64,
    expected_size: u64,
    offset: u64,
    chunk_len: usize,
) -> Result<(), String> {
    if received != offset {
        return Err(format!(
            "Upload offset mismatch: expected {received}, received {offset}"
        ));
    }
    if received.saturating_add(chunk_len as u64) > expected_size {
        return Err("Upload exceeds the declared file size".to_string());
    }
    Ok(())
}

impl TransferEngine {
    /// `sftp/upload/start`: creates (or re-opens, via `resumeTaskId`) the
    /// local spool and registers the task. Pure local work — no SFTP traffic
    /// happens until `finish_upload` spawns the push.
    pub(crate) async fn start_upload(
        &self,
        connection_id: &str,
        remote_path: &str,
        size: u64,
        resume_task_id: Option<String>,
    ) -> Result<Value, String> {
        ensure_transfer_size(size)?;
        let remote_path = normalize_remote_path(remote_path)?;
        // Resume path: re-register a previously interrupted upload job. The
        // spool file and its sidecar meta (written on the first start) hold
        // the received prefix; the caller re-streams only the missing tail.
        if let Some(task_id) = resume_task_id {
            let (local_path, resume_offset) =
                open_resume_spool(&self.transfer_dir, &task_id, &remote_path, size)?;
            let file = std::fs::OpenOptions::new()
                .append(true)
                .open(&local_path)
                .map_err(|error| format!("Failed to open upload spool file: {error}"))?;
            self.uploads().insert(
                task_id.clone(),
                UploadState {
                    connection_id: connection_id.to_string(),
                    remote_path: remote_path.clone(),
                    expected_size: size,
                    received: resume_offset,
                    local_path,
                    file,
                    progress_throttle: ProgressThrottle::default(),
                },
            );
            let file_name = remote_file_name(&remote_path, "upload");
            self.events
                .event(
                    TRANSFER_PROGRESS_EVENT,
                    upload_progress_payload(
                        &task_id,
                        connection_id,
                        Some(&file_name),
                        resume_offset,
                        size,
                        UploadPhase::Staging,
                        "running",
                    ),
                )
                .map_err(|error| format!("Failed to emit upload start: {error}"))?;
            return Ok(json!({
                "taskId": task_id,
                "chunkSize": TRANSFER_CHUNK_SIZE,
                "resumeOffset": resume_offset,
            }));
        }
        let task_id = Uuid::new_v4().to_string();
        let local_path = upload_spool_path(&self.transfer_dir, &task_id);
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&local_path)
            .map_err(|error| format!("Failed to create upload spool file: {error}"))?;
        // Sidecar meta: lets a later resume validate the file identity
        // (remote path + size) without trusting caller-supplied values.
        write_upload_meta(
            &self.transfer_dir.join(format!("upload-{task_id}.json")),
            &json!({ "remotePath": remote_path, "size": size }),
        )?;
        self.uploads().insert(
            task_id.clone(),
            UploadState {
                connection_id: connection_id.to_string(),
                remote_path: remote_path.clone(),
                expected_size: size,
                received: 0,
                local_path,
                file,
                progress_throttle: ProgressThrottle::default(),
            },
        );
        let file_name = remote_file_name(&remote_path, "upload");
        self.events
            .event(
                TRANSFER_PROGRESS_EVENT,
                upload_progress_payload(
                    &task_id,
                    connection_id,
                    Some(&file_name),
                    0,
                    size,
                    UploadPhase::Staging,
                    "queued",
                ),
            )
            .map_err(|error| format!("Failed to emit upload start: {error}"))?;
        Ok(json!({
            "taskId": task_id,
            "chunkSize": TRANSFER_CHUNK_SIZE,
            "resumeOffset": 0_u64,
        }))
    }

    /// The binary-frame entry point (`sftp/upload/<taskId>` frames): spools
    /// one chunk and answers with an `sftp/upload/ack` event. Sync by
    /// design — the SDK runs one binary lane per channel in order, so
    /// chunks arrive sequentially and the spool append is ordered.
    pub(crate) fn append_upload(&self, task_id: &str, frame: &[u8]) -> Result<(), String> {
        let (offset, chunk) = parse_upload_frame(frame)?;
        if chunk.len() > TRANSFER_CHUNK_SIZE {
            return Err("Upload chunk exceeds the negotiated chunk size".to_string());
        }
        let mut uploads = self.uploads();
        let upload = uploads
            .get_mut(task_id)
            .ok_or("Upload task was not found")?;
        validate_chunk(upload.received, upload.expected_size, offset, chunk.len())?;
        upload
            .file
            .write_all(chunk)
            .map_err(|error| format!("Failed to spool upload chunk: {error}"))?;
        upload.received = upload.received.saturating_add(chunk.len() as u64);
        // Progress throttle: one IPC event per 256 KiB chunk is ~200 events
        // per second on a 1 GiB upload; the final chunk (received reaching
        // the declared total) always emits, acks never throttle.
        if upload
            .progress_throttle
            .should_emit(upload.expected_size > 0 && upload.received >= upload.expected_size)
        {
            self.events
                .event(
                    TRANSFER_PROGRESS_EVENT,
                    upload_progress_payload(
                        task_id,
                        &upload.connection_id,
                        None,
                        upload.received,
                        upload.expected_size,
                        UploadPhase::Staging,
                        "running",
                    ),
                )
                .map_err(|error| format!("Failed to emit upload progress: {error}"))?;
        }
        self.events
            .event(
                "sftp/upload/ack",
                json!({
                    "taskId": task_id,
                    "offset": offset,
                    "length": chunk.len(),
                    "nextOffset": upload.received,
                }),
            )
            .map_err(|error| format!("Failed to emit upload ack: {error}"))
    }

    /// `sftp/upload/finish`: the spool holds the complete file, so hand the
    /// remote push to a background task and return at once. Holding this RPC
    /// open for the whole push used to expose every multi-GB upload to RPC
    /// deadlines anywhere on the bridge (issue #60): once the deadline fired
    /// the upload was cancelled mid-flight even though nothing was wrong.
    /// The background task reports exclusively through progress events,
    /// which no deadline can kill; `phase: "uploading"` marks its events.
    pub(crate) async fn finish_upload(self: &Arc<Self>, task_id: &str) -> Result<Value, String> {
        let upload = self
            .uploads()
            .remove(task_id)
            .ok_or("Upload task was not found")?;
        if upload.received != upload.expected_size {
            // Keep the spool + meta: the received prefix stays resumable via
            // `sftp/upload/start` with `resumeTaskId`.
            let error = format!(
                "Upload is incomplete: expected {}, received {}",
                upload.expected_size, upload.received
            );
            // The task dies here without reaching the commit path, so the
            // failure is recorded explicitly (the watchdog's terminal row).
            let mut failed = upload_progress_payload(
                task_id,
                &upload.connection_id,
                Some(&remote_file_name(&upload.remote_path, "upload")),
                upload.received,
                upload.expected_size,
                UploadPhase::Staging,
                "failed",
            );
            failed["error"] = json!(error);
            self.record_terminal(task_id, &failed);
            return Err(error);
        }
        let UploadState {
            connection_id,
            remote_path,
            expected_size,
            received: _,
            local_path,
            file,
            progress_throttle: _,
        } = upload;
        drop(file);
        let transferred_bytes = Arc::new(AtomicU64::new(0));
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_reason = Arc::new(Mutex::new(None::<String>));
        self.finishing().insert(
            task_id.to_string(),
            FinishingUpload {
                connection_id: connection_id.clone(),
                remote_path: remote_path.clone(),
                size: expected_size,
                transferred: transferred_bytes.clone(),
                cancelled: cancelled.clone(),
                cancel_reason: cancel_reason.clone(),
            },
        );
        let this = self.clone();
        let push_task_id = task_id.to_string();
        let response_task_id = task_id.to_string();
        tokio::spawn(async move {
            let result = this
                .push_spool_to_remote(
                    &push_task_id,
                    &connection_id,
                    &remote_path,
                    expected_size,
                    &local_path,
                    &transferred_bytes,
                    &cancelled,
                    &cancel_reason,
                )
                .await;
            this.record_push_terminal(
                &push_task_id,
                &connection_id,
                &remote_path,
                expected_size,
                &local_path,
                &transferred_bytes,
                &cancelled,
                result,
            );
        });
        Ok(json!({
            "success": true,
            "taskId": response_task_id,
            "phase": UploadPhase::Uploading.as_str(),
            "accepted": expected_size,
        }))
    }

    /// The background push body: stream the spool into the remote staging
    /// file `.dbx-upload-<task>.part` beside the target, then hand the
    /// atomic commit to the shared `commit_remote_file` machinery. The
    /// `SessionLease` acquired here keeps the transport alive for the whole
    /// push even if `ssh/disconnect` runs concurrently.
    #[allow(clippy::too_many_arguments)]
    async fn push_spool_to_remote(
        &self,
        task_id: &str,
        connection_id: &str,
        remote_path: &str,
        expected_size: u64,
        local_path: &std::path::Path,
        transferred_bytes: &Arc<AtomicU64>,
        cancelled: &Arc<AtomicBool>,
        cancel_reason: &Arc<Mutex<Option<String>>>,
    ) -> Result<(), String> {
        let session = self.client.session(&self.sessions, connection_id).await?;
        let (temporary, backup) = remote_transfer_paths(remote_path, task_id)?;
        let mut source = tokio::fs::File::open(local_path)
            .await
            .map_err(|error| format!("Failed to open upload spool file: {error}"))?;
        let mut target = session
            .sftp
            .lock()
            .await
            .create(temporary.clone())
            .await
            .map_err(sftp_error)?;
        let mut transferred = 0_u64;
        let mut buffer = vec![0_u8; TRANSFER_CHUNK_SIZE];
        // Fresh throttle for the push phase: its window starts now, and the
        // terminal events after the loop emit unconditionally anyway.
        let mut progress_throttle = ProgressThrottle::default();
        loop {
            if cancelled.load(Ordering::Acquire) {
                let reason = cancel_reason
                    .lock()
                    .map(|reason| reason.clone())
                    .unwrap_or_default();
                let error = upload_cancel_error(reason.as_deref());
                eprintln!("[sftp] upload {task_id} aborted by cancel ({error})");
                drop(target);
                let _ = session
                    .sftp
                    .lock()
                    .await
                    .remove_file(temporary.clone())
                    .await;
                return Err(error);
            }
            let read = source
                .read(&mut buffer)
                .await
                .map_err(|error| format!("Failed to read upload spool file: {error}"))?;
            if read == 0 {
                break;
            }
            if let Err(error) = target.write_all(&buffer[..read]).await {
                drop(target);
                let _ = session
                    .sftp
                    .lock()
                    .await
                    .remove_file(temporary.clone())
                    .await;
                return Err(format!("SFTP upload failed: {error}"));
            }
            transferred = transferred.saturating_add(read as u64);
            transferred_bytes.store(transferred, Ordering::Release);
            if !progress_throttle.should_emit(expected_size > 0 && transferred >= expected_size) {
                continue;
            }
            self.events
                .event(
                    TRANSFER_PROGRESS_EVENT,
                    upload_progress_payload(
                        task_id,
                        connection_id,
                        None,
                        transferred,
                        expected_size,
                        UploadPhase::Uploading,
                        "running",
                    ),
                )
                .map_err(|error| format!("Failed to emit push progress: {error}"))?;
        }
        target
            .flush()
            .await
            .map_err(|error| format!("SFTP upload flush failed: {error}"))?;
        drop(target);
        commit_remote_file(&session.sftp, &temporary, remote_path, &backup).await
    }

    /// Terminal bookkeeping of the background push (reference ssh.rs:7551-
    /// 7616): drop the finishing entry, remove the spool and meta, then
    /// record and emit the terminal progress event — completed, or
    /// cancelled vs failed when the push ended in an error.
    #[allow(clippy::too_many_arguments)]
    fn record_push_terminal(
        &self,
        task_id: &str,
        connection_id: &str,
        remote_path: &str,
        expected_size: u64,
        local_path: &std::path::Path,
        transferred_bytes: &Arc<AtomicU64>,
        cancelled: &Arc<AtomicBool>,
        result: Result<(), String>,
    ) {
        let _ = self.finishing().remove(task_id);
        let _ = std::fs::remove_file(local_path);
        remove_upload_meta(&self.transfer_dir, task_id);
        let file_name = remote_file_name(remote_path, "upload");
        match result {
            Ok(()) => {
                let task = upload_progress_payload(
                    task_id,
                    connection_id,
                    Some(&file_name),
                    expected_size,
                    expected_size,
                    UploadPhase::Uploading,
                    "completed",
                );
                self.record_terminal(task_id, &task);
                if let Err(error) = self.events.event(TRANSFER_PROGRESS_EVENT, task) {
                    eprintln!("[sftp] upload {task_id} completion event failed: {error}");
                }
            }
            Err(error) => {
                eprintln!("[sftp] upload {task_id} push failed: {error}");
                let status = if cancelled.load(Ordering::Acquire) {
                    "cancelled"
                } else {
                    "failed"
                };
                let mut task = upload_progress_payload(
                    task_id,
                    connection_id,
                    Some(&file_name),
                    transferred_bytes.load(Ordering::Acquire),
                    expected_size,
                    UploadPhase::Uploading,
                    status,
                );
                task["error"] = json!(error);
                self.record_terminal(task_id, &task);
                let _ = self.events.event(TRANSFER_PROGRESS_EVENT, task);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::test_support::{test_engine, TestEngine};
    use super::*;

    /// Builds the binary frame `[offset BE | chunk]` exactly as the host
    /// sends it on `sftp/upload/<taskId>`.
    fn frame(offset: u64, chunk: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(8 + chunk.len());
        frame.extend_from_slice(&offset.to_be_bytes());
        frame.extend_from_slice(chunk);
        frame
    }

    fn spool_files(engine: &TransferEngine, task_id: &str) -> (bool, bool) {
        let spool = upload_spool_path(&engine.transfer_dir, task_id);
        let meta = engine.transfer_dir.join(format!("upload-{task_id}.json"));
        (spool.exists(), meta.exists())
    }

    /// Polls `transfer_status` until the task reports a terminal status.
    /// This is the watchdog the workbench runs (`sftp/transfer/status`
    /// ladder), driven over the same seam U5/U7 will use.
    async fn await_terminal(engine: &TransferEngine, task_id: &str) -> Value {
        for _ in 0..300 {
            if let Ok(status) = engine.transfer_status(task_id) {
                let status = status["status"].as_str().unwrap_or_default();
                if matches!(status, "completed" | "failed" | "cancelled") {
                    return engine.transfer_status(task_id).expect("terminal status");
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("transfer {task_id} never reached a terminal state");
    }

    #[test]
    fn transfer_size_gate_rejects_past_the_16_gib_limit() {
        assert!(ensure_transfer_size(0).is_ok());
        assert!(ensure_transfer_size(MAX_TRANSFER_SIZE).is_ok());
        let error = ensure_transfer_size(MAX_TRANSFER_SIZE + 1).unwrap_err();
        assert!(error.contains("Transfers are limited to"), "{error}");
        assert!(error.contains(&MAX_TRANSFER_SIZE.to_string()), "{error}");
    }

    #[test]
    fn upload_frames_reject_short_payloads() {
        let error = parse_upload_frame(&[0, 1, 2]).unwrap_err();
        assert!(error.contains("missing its offset"), "{error}");
        // Exactly 8 bytes is a valid (empty-chunk) frame at offset 0.
        assert_eq!(parse_upload_frame(&[0; 8]).unwrap(), (0, &b""[..]));
    }

    #[tokio::test]
    async fn append_upload_rejects_oversized_chunks() {
        let TestEngine { engine, .. } = &test_engine();
        let started = engine
            .start_upload(
                "conn-1",
                "/remote/f.bin",
                (TRANSFER_CHUNK_SIZE + 1) as u64,
                None,
            )
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        let error = engine
            .append_upload(&task_id, &frame(0, &[0u8; TRANSFER_CHUNK_SIZE + 1]))
            .expect_err("oversize chunk refused before the write");
        assert_eq!(error, "Upload chunk exceeds the negotiated chunk size");
    }

    #[test]
    fn chunk_validation_rejects_mismatch_gap_rewind_and_overrun() {
        // Rewind: an offset below the spooled prefix.
        let error = validate_chunk(256 * 1024, 1024 * 1024, 0, 256 * 1024).unwrap_err();
        assert!(
            error.contains("Upload offset mismatch: expected 262144, received 0"),
            "{error}"
        );
        // Gap: an offset past the spooled prefix.
        let error = validate_chunk(256 * 1024, 1024 * 1024, 512 * 1024, 256 * 1024).unwrap_err();
        assert!(
            error.contains("expected 262144, received 524288"),
            "{error}"
        );
        // Exact continuation passes.
        assert!(validate_chunk(256 * 1024, 1024 * 1024, 256 * 1024, 256 * 1024).is_ok());
        // Overrun past the declared size is refused even when aligned.
        let error = validate_chunk(768 * 1024, 1024 * 1024, 768 * 1024, 512 * 1024).unwrap_err();
        assert!(
            error.contains("Upload exceeds the declared file size"),
            "{error}"
        );
        // The final chunk may land exactly on the declared size.
        assert!(validate_chunk(768 * 1024, 1024 * 1024, 768 * 1024, 256 * 1024).is_ok());
    }

    #[tokio::test]
    async fn upload_start_spools_locally_and_reports_chunk_size() {
        let TestEngine { engine, events, .. } = &test_engine();
        let started = engine
            .start_upload("conn-1", "/tmp/e2e-m2/u3/file.bin", 1024, None)
            .await
            .expect("start upload");
        assert_eq!(started["chunkSize"], TRANSFER_CHUNK_SIZE);
        assert_eq!(started["resumeOffset"], 0);
        let task_id = started["taskId"].as_str().unwrap().to_string();
        // The spool and meta exist before any chunk arrives.
        let (spool, meta) = spool_files(engine, &task_id);
        assert!(spool, "spool file created at start");
        assert!(meta, "sidecar meta created at start");
        let progress = events.progress();
        assert_eq!(progress.len(), 1, "exactly the queued event");
        assert_eq!(progress[0]["status"], "queued");
        assert_eq!(progress[0]["phase"], "staging");
        assert_eq!(progress[0]["fileName"], "file.bin");
        assert_eq!(progress[0]["connectionId"], "conn-1");

        // Traversal-shaped and relative targets are refused by the
        // normalizer before any spool is created.
        assert!(engine
            .start_upload("conn-1", "relative/path.bin", 10, None)
            .await
            .is_err());
        assert!(engine
            .start_upload("conn-1", "/tmp/../etc/passwd", 10, None)
            .await
            .is_err());
        let size_error = engine
            .start_upload("conn-1", "/tmp/big.bin", MAX_TRANSFER_SIZE + 1, None)
            .await
            .expect_err("over-limit size refused");
        assert!(
            size_error.contains("Transfers are limited to"),
            "{size_error}"
        );
    }

    #[tokio::test]
    async fn append_upload_acks_every_chunk_and_enforces_offset_order() {
        let TestEngine { engine, events, .. } = &test_engine();
        let payload: Vec<u8> = (0..700_u32).map(|byte| (byte % 253) as u8).collect();
        let started = engine
            .start_upload("conn-1", "/remote/file.bin", payload.len() as u64, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();

        // Two chunks + one gap + one rewind + one overrun.
        engine
            .append_upload(&task_id, &frame(0, &payload[..400]))
            .expect("first chunk");
        engine
            .append_upload(&task_id, &frame(400, &payload[400..]))
            .expect("second chunk");
        let gap = engine
            .append_upload(&task_id, &frame(500, &payload[..10]))
            .expect_err("gap must mismatch");
        assert!(gap.contains("expected 700, received 500"), "{gap}");
        let rewind = engine
            .append_upload(&task_id, &frame(0, &payload[..10]))
            .expect_err("rewind must mismatch");
        assert!(rewind.contains("expected 700, received 0"), "{rewind}");
        let overrun = engine
            .append_upload(&task_id, &frame(700, &payload[..10]))
            .expect_err("past-size chunk must be refused");
        assert!(
            overrun.contains("Upload exceeds the declared file size"),
            "{overrun}"
        );
        let unknown = engine
            .append_upload("no-such-task", &frame(0, &payload[..10]))
            .expect_err("unknown task");
        assert_eq!(unknown, "Upload task was not found");
        let no_offset = engine
            .append_upload(&task_id, &[1, 2, 3])
            .expect_err("frame without offset");
        assert!(no_offset.contains("missing its offset"), "{no_offset}");

        // Exactly one ack per accepted chunk, carrying the wire math.
        let acks = events.acks();
        assert_eq!(acks.len(), 2, "only accepted chunks ack");
        assert_eq!(acks[0]["offset"], 0);
        assert_eq!(acks[0]["length"], 400);
        assert_eq!(acks[0]["nextOffset"], 400);
        assert_eq!(acks[1]["offset"], 400);
        assert_eq!(acks[1]["length"], 300);
        assert_eq!(acks[1]["nextOffset"], 700);
        // The final accepted chunk forces a progress frame past the throttle
        // window (final-frame semantics).
        let progress = events.progress();
        assert!(
            progress
                .iter()
                .any(|event| event["status"] == "running" && event["transferred"] == 700),
            "final staging frame must emit: {progress:?}"
        );
    }

    #[tokio::test]
    async fn staging_progress_is_throttled_but_first_and_last_emit() {
        let TestEngine { engine, events, .. } = &test_engine();
        // 8 chunks: first frame + final frame must emit; the six middle
        // frames land inside the 250 ms window and are dropped.
        let payload = vec![7_u8; 8 * TRANSFER_CHUNK_SIZE];
        let started = engine
            .start_upload("conn-1", "/remote/big.bin", payload.len() as u64, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        for (index, chunk) in payload.chunks(TRANSFER_CHUNK_SIZE).enumerate() {
            engine
                .append_upload(
                    &task_id,
                    &frame((index * TRANSFER_CHUNK_SIZE) as u64, chunk),
                )
                .expect("chunk");
        }
        let staging: Vec<u64> = events
            .progress()
            .into_iter()
            .filter(|event| event["phase"] == "staging" && event["status"] == "running")
            .map(|event| event["transferred"].as_u64().unwrap())
            .collect();
        assert_eq!(
            staging,
            vec![TRANSFER_CHUNK_SIZE as u64, payload.len() as u64],
            "only the first and final staging frames pass the 250 ms window"
        );
    }

    #[tokio::test]
    async fn finish_requires_the_full_spool_and_keeps_it_resumable() {
        let TestEngine { engine, events, .. } = &test_engine();
        let started = engine
            .start_upload("conn-1", "/remote/file.bin", 8, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        engine
            .append_upload(&task_id, &frame(0, b"ab"))
            .expect("partial chunk");
        let error = engine
            .finish_upload(&task_id)
            .await
            .expect_err("incomplete finish");
        assert!(
            error.contains("Upload is incomplete: expected 8, received 2"),
            "{error}"
        );
        // The registry entry is gone but the resumable state survives.
        assert!(
            engine.uploads().get(&task_id).is_none(),
            "task left the registry"
        );
        let (spool, meta) = spool_files(engine, &task_id);
        assert!(spool && meta, "spool and meta kept for resume");
        // The failure is visible to the watchdog as a terminal row.
        let status = engine.transfer_status(&task_id).expect("terminal row");
        assert_eq!(status["status"], "failed");
        assert_eq!(status["phase"], "staging");
        assert_eq!(status["error"], error);
        assert!(events
            .progress()
            .iter()
            .all(|event| event["status"] != "completed"));
    }

    #[tokio::test]
    async fn finish_returns_immediately_and_the_background_push_reaches_a_terminal_state() {
        let TestEngine { engine, .. } = &test_engine();
        let started = engine
            .start_upload("conn-1", "/remote/file.bin", 4, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        engine
            .append_upload(&task_id, &frame(0, b"abcd"))
            .expect("chunk");
        let finished = engine
            .finish_upload(&task_id)
            .await
            .expect("finish returns before the push");
        assert_eq!(finished["success"], true);
        assert_eq!(finished["taskId"], task_id);
        assert_eq!(finished["phase"], "uploading");
        assert_eq!(finished["accepted"], 4);

        // No session exists behind "conn-1": the background push must fail,
        // clean up, and land a terminal row the watchdog can observe.
        let status = await_terminal(engine, &task_id).await;
        assert_eq!(status["status"], "failed", "{status}");
        assert!(
            status["error"]
                .as_str()
                .is_some_and(|error| error.contains("No active SSH session")),
            "the push failed at the registry lookup: {status}"
        );
        // The push's terminal path swept the spool, meta and finishing entry.
        let (spool, meta) = spool_files(engine, &task_id);
        assert!(!spool && !meta, "spool and meta removed on terminal");
        assert!(engine.finishing().get(&task_id).is_none());
        // Unknown ids keep erroring so the watchdog never mistakes a lost
        // task for progress.
        assert!(engine.transfer_status("never-existed").is_err());
    }

    #[tokio::test]
    async fn resume_reregisters_the_spooled_prefix_and_completes_the_tail() {
        let TestEngine { engine, .. } = &test_engine();
        let started = engine
            .start_upload("conn-1", "/remote/resume.bin", 6, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        engine
            .append_upload(&task_id, &frame(0, b"abc"))
            .expect("prefix");
        engine
            .finish_upload(&task_id)
            .await
            .expect_err("incomplete finish keeps the spool");

        let resumed = engine
            .start_upload("conn-1", "/remote/resume.bin", 6, Some(task_id.clone()))
            .await
            .expect("resume");
        assert_eq!(resumed["taskId"], task_id, "resume keeps the task id");
        assert_eq!(resumed["resumeOffset"], 3, "offset is the spooled prefix");
        engine
            .append_upload(&task_id, &frame(3, b"def"))
            .expect("tail chunk");
        // Wrong identity / size never re-registers.
        let mismatch = engine
            .start_upload(
                "conn-1",
                "/remote/other.bin",
                6,
                Some("no-such".to_string()),
            )
            .await
            .expect_err("no resumable state behind the id");
        assert!(mismatch.contains("No resumable upload"), "{mismatch}");
        let size_mismatch = engine
            .start_upload("conn-1", "/remote/resume.bin", 7, Some(task_id.clone()))
            .await
            .expect_err("declared size must match");
        assert!(
            size_mismatch.contains("file size does not match"),
            "{size_mismatch}"
        );
    }

    #[tokio::test]
    async fn cancel_of_a_staging_upload_removes_spool_meta_and_emits_cancelled() {
        let TestEngine { engine, events, .. } = &test_engine();
        let started = engine
            .start_upload("conn-1", "/remote/cancel.bin", 10, None)
            .await
            .expect("start upload");
        let task_id = started["taskId"].as_str().unwrap().to_string();
        engine
            .append_upload(&task_id, &frame(0, b"abc"))
            .expect("chunk");

        let cancelled = engine
            .cancel_transfer(&task_id, Some("user"))
            .await
            .expect("cancel");
        assert_eq!(cancelled["success"], true);
        let (spool, meta) = spool_files(engine, &task_id);
        assert!(!spool && !meta, "cancel removes the spool and meta");
        let status = engine.transfer_status(&task_id).expect("terminal row");
        assert_eq!(status["status"], "cancelled");
        assert_eq!(status["phase"], "staging");
        assert_eq!(status["transferred"], 3);
        assert_eq!(status["error"], "Upload cancelled by user");
        let emitted = events.progress();
        assert!(
            emitted.iter().any(|event| event["status"] == "cancelled"),
            "cancel emits its event: {emitted:?}"
        );
    }
}
