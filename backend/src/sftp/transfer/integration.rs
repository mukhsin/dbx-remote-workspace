// `#[ignore]` integration tests for the chunked transfer engine against the
// live M2 SSH test container (docs/E2E_M2.md environment step: OpenSSH on
// 127.0.0.1:2222, user `e2e`, ed25519 key auth — the container's password
// lane is broken). Run manually with `cargo test -- --ignored` from
// `backend/` while the container is up.
//
// Chunks go through the engine's binary-frame entry point exactly as the
// host sends them (`sftp/upload/<taskId>` frames `[offset BE | chunk]`), the
// push runs in the engine's own background task, and completion is observed
// the way the workbench observes it: a watchdog polling
// `sftp/transfer/status`. Integrity evidence is a byte-for-byte comparison
// through the download path plus a sha256 of both sides (the `sha2` crate
// already rides the dependency tree via russh, so it is dev-only here).

use std::sync::Arc;

use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::events::TransferEvents;
use super::registry::TransferEngine;
use super::test_support::RecordingEvents;
use super::TRANSFER_CHUNK_SIZE;
use crate::sftp::client::SftpClient;
use crate::sftp::container_env::{
    cleanup, env_with_key, mkdirs, unique_work_root, TestEnv, CONNECTION_ID,
};

/// Deterministic pseudo-random bytes (xorshift), so a corrupted region is
/// reproducible from the assertion message alone.
fn payload_bytes(len: usize) -> Vec<u8> {
    let mut state = 0x2545F4914F6CDD1D_u64;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect()
}

struct LiveTransfer {
    engine: Arc<TransferEngine>,
    events: RecordingEvents,
    /// Keeps the spool directory alive for the engine.
    _transfer_dir: TempDir,
}

async fn live_transfer(env: &TestEnv) -> LiveTransfer {
    let events = RecordingEvents::new();
    let transfer_dir = tempfile::tempdir().expect("temp transfer dir");
    let engine = Arc::new(TransferEngine::new(
        Arc::clone(&env.sessions),
        Arc::new(SftpClient::new()),
        transfer_dir.path().to_path_buf(),
        Arc::new(events.clone()) as Arc<dyn TransferEvents>,
    ));
    LiveTransfer {
        engine,
        events,
        _transfer_dir: transfer_dir,
    }
}

/// Pushes `payload[from..]` as binary frames through the engine's
/// `sftp/upload/<taskId>` entry point, one negotiated chunk per frame.
fn push_chunks(engine: &TransferEngine, task_id: &str, payload: &[u8], from: u64) {
    let start = from as usize;
    for (index, chunk) in payload[start..].chunks(TRANSFER_CHUNK_SIZE).enumerate() {
        let offset = start + index * TRANSFER_CHUNK_SIZE;
        let mut frame = Vec::with_capacity(8 + chunk.len());
        frame.extend_from_slice(&(offset as u64).to_be_bytes());
        frame.extend_from_slice(chunk);
        engine.append_upload(task_id, &frame).expect("chunk frame");
    }
}

/// The workbench's completion watchdog: poll `sftp/transfer/status` until a
/// terminal status shows up (the progress event is the primary signal, this
/// is the fallback ladder).
async fn await_terminal(engine: &TransferEngine, task_id: &str) -> Value {
    for _ in 0..300 {
        if let Ok(status) = engine.transfer_status(task_id) {
            if matches!(
                status["status"].as_str().unwrap_or_default(),
                "completed" | "failed" | "cancelled"
            ) {
                return engine.transfer_status(task_id).expect("terminal status");
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("transfer {task_id} never reached a terminal state");
}

fn assert_sha256_matches(downloaded: &[u8], local: &[u8]) {
    let remote_hash = Sha256::digest(downloaded);
    let local_hash = Sha256::digest(local);
    assert_eq!(
        remote_hash, local_hash,
        "sha256 of the transferred bytes must match the local payload"
    );
}

#[tokio::test]
#[ignore]
async fn upload_round_trip_commits_the_exact_bytes() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u3");
    mkdirs(&env, &root).await.expect("work root");
    let live = live_transfer(&env).await;
    let target = format!("{root}/uploaded.bin");
    let payload = payload_bytes(1024 * 1024 + 123_456);

    let started = live
        .engine
        .start_upload(CONNECTION_ID, &target, payload.len() as u64, None)
        .await
        .expect("start upload");
    let task_id = started["taskId"].as_str().unwrap().to_string();
    assert_eq!(started["chunkSize"], TRANSFER_CHUNK_SIZE);
    assert_eq!(started["resumeOffset"], 0);

    push_chunks(&live.engine, &task_id, &payload, 0);

    // One ack per chunk, chained: each nextOffset is the next frame's
    // offset, and the final ack lands on the declared size.
    let acks = live.events.acks();
    let expected_chunks = payload.len().div_ceil(TRANSFER_CHUNK_SIZE);
    assert_eq!(acks.len(), expected_chunks);
    let mut expected_offset = 0_u64;
    for ack in &acks {
        assert_eq!(ack["taskId"], task_id);
        assert_eq!(ack["offset"], expected_offset);
        expected_offset = ack["nextOffset"].as_u64().unwrap();
    }
    assert_eq!(expected_offset, payload.len() as u64);

    // finish returns before the push completes; completion arrives through
    // the watchdog.
    let finished = live.engine.finish_upload(&task_id).await.expect("finish");
    assert_eq!(finished["success"], true);
    assert_eq!(finished["taskId"], task_id);
    assert_eq!(finished["phase"], "uploading");
    let terminal = await_terminal(&live.engine, &task_id).await;
    assert_eq!(terminal["status"], "completed", "{terminal}");
    assert_eq!(terminal["direction"], "upload");
    assert_eq!(terminal["transferred"], payload.len() as u64);

    // Integrity: stat, byte-compare through the read path, and sha256.
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &target)
        .await
        .expect("committed file stat");
    assert_eq!(stat["size"], payload.len() as u64);
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &target, 0, payload.len())
        .await
        .expect("read committed file");
    assert!(!truncated);
    assert_eq!(
        data, payload,
        "committed bytes must equal the local payload"
    );
    assert_sha256_matches(&data, &payload);

    // No staging leftovers beside the target.
    let leftovers = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list root");
    assert!(
        leftovers
            .iter()
            .all(|entry| !entry.name.contains(".dbx-upload-")),
        "staging files must be gone after the commit: {:?}",
        leftovers
            .iter()
            .map(|entry| &entry.name)
            .collect::<Vec<_>>()
    );
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn download_round_trip_reassembles_the_exact_bytes() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u3");
    mkdirs(&env, &root).await.expect("work root");
    let live = live_transfer(&env).await;
    let remote = format!("{root}/pattern.bin");
    let payload = payload_bytes(700 * 1024 + 999);
    env.client
        .write(&env.sessions, CONNECTION_ID, &remote, &payload)
        .await
        .expect("seed remote file");

    let started = live
        .engine
        .start_download(CONNECTION_ID, &remote, 0)
        .await
        .expect("start download");
    let task_id = started["taskId"].as_str().unwrap().to_string();
    assert_eq!(started["fileName"], "pattern.bin");
    assert_eq!(started["size"], payload.len() as u64);
    assert_eq!(started["chunkSize"], TRANSFER_CHUNK_SIZE);
    assert_eq!(started["resumeOffset"], 0);

    // Walk next/eof to the end, reassembling from the binary frames.
    let channel = format!("sftp/download/{task_id}");
    let mut assembled: Vec<u8> = Vec::with_capacity(payload.len());
    let mut expected_offset = 0_u64;
    loop {
        let next = live
            .engine
            .next_chunk(&task_id, expected_offset)
            .await
            .expect("next chunk");
        assert_eq!(next["taskId"], task_id);
        assert_eq!(next["offset"], expected_offset);
        let frames: Vec<Vec<u8>> = live
            .events
            .binary_frames()
            .into_iter()
            .filter(|(sent, _)| *sent == channel)
            .map(|(_, data)| data)
            .collect();
        assert_eq!(
            frames.len(),
            assembled.chunks(TRANSFER_CHUNK_SIZE).count() + 1,
            "exactly one binary frame per next() call"
        );
        let frame = frames.last().expect("frame emitted");
        let (frame_offset, data) = frame.split_at(8);
        let frame_offset = u64::from_be_bytes(frame_offset.try_into().unwrap());
        assert_eq!(frame_offset, expected_offset, "frame offset continuity");
        assembled.extend_from_slice(data);
        assert_eq!(data.len() as u64, next["length"]);
        expected_offset += data.len() as u64;
        if next["eof"].as_bool().unwrap() {
            break;
        }
    }
    assert_eq!(expected_offset, payload.len() as u64);
    assert_eq!(assembled, payload, "reassembled bytes must equal the seed");
    assert_sha256_matches(&assembled, &payload);

    let finished = live
        .engine
        .complete_download(&task_id)
        .await
        .expect("finish");
    assert_eq!(finished["success"], true);
    assert_eq!(finished["taskId"], task_id);
    let terminal = live
        .engine
        .transfer_status(&task_id)
        .expect("terminal status kept");
    assert_eq!(terminal["status"], "completed");
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn cancel_mid_upload_cleans_remote_and_local_state() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u3");
    mkdirs(&env, &root).await.expect("work root");
    let live = live_transfer(&env).await;
    let target = format!("{root}/cancelled.bin");
    let payload = payload_bytes(4 * 1024 * 1024);

    let started = live
        .engine
        .start_upload(CONNECTION_ID, &target, payload.len() as u64, None)
        .await
        .expect("start upload");
    let task_id = started["taskId"].as_str().unwrap().to_string();
    // Three chunks spooled, none finished: the task sits in staging.
    let spool = live
        .engine
        .transfer_dir
        .join(format!("upload-{task_id}.part"));
    push_chunks(
        &live.engine,
        &task_id,
        &payload[..3 * TRANSFER_CHUNK_SIZE],
        0,
    );
    assert!(spool.exists(), "spool holds the prefix");

    let cancelled = live
        .engine
        .cancel_transfer(&task_id, Some("user"))
        .await
        .expect("cancel");
    assert_eq!(cancelled["success"], true);
    let status = live
        .engine
        .transfer_status(&task_id)
        .expect("cancelled task stays answerable");
    assert_eq!(status["status"], "cancelled", "{status}");
    assert_eq!(status["error"], "Upload cancelled by user");

    // Local: spool and meta are gone.
    assert!(!spool.exists(), "spool removed");
    assert!(
        !live
            .engine
            .transfer_dir
            .join(format!("upload-{task_id}.json"))
            .exists(),
        "meta removed"
    );
    // Remote: no staging file beside the target (cancel removes it early,
    // without waiting for the push loop — the task never reached finishing,
    // so nothing was pushed at all).
    let entries = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list root");
    assert!(
        entries
            .iter()
            .all(|entry| !entry.name.contains(".dbx-upload-")),
        "no staging leftovers on the remote: {:?}",
        entries.iter().map(|entry| &entry.name).collect::<Vec<_>>()
    );

    // The engine keeps working after the cancel.
    let second_target = format!("{root}/after-cancel.bin");
    let second_payload = payload_bytes(1024);
    let second = live
        .engine
        .start_upload(
            CONNECTION_ID,
            &second_target,
            second_payload.len() as u64,
            None,
        )
        .await
        .expect("start after cancel");
    let second_task = second["taskId"].as_str().unwrap().to_string();
    push_chunks(&live.engine, &second_task, &second_payload, 0);
    live.engine
        .finish_upload(&second_task)
        .await
        .expect("finish after cancel");
    let terminal = await_terminal(&live.engine, &second_task).await;
    assert_eq!(terminal["status"], "completed", "{terminal}");
    let (data, _) = env
        .client
        .read(
            &env.sessions,
            CONNECTION_ID,
            &second_target,
            0,
            second_payload.len(),
        )
        .await
        .expect("read back after cancel");
    assert_eq!(data, second_payload);
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn resume_completes_an_interrupted_upload() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u3");
    mkdirs(&env, &root).await.expect("work root");
    let live = live_transfer(&env).await;
    let target = format!("{root}/resumed.bin");
    let payload = payload_bytes(1024 * 1024 + 5);

    // First attempt: one chunk spooled, finish refuses as incomplete.
    let started = live
        .engine
        .start_upload(CONNECTION_ID, &target, payload.len() as u64, None)
        .await
        .expect("start upload");
    let task_id = started["taskId"].as_str().unwrap().to_string();
    push_chunks(&live.engine, &task_id, &payload[..TRANSFER_CHUNK_SIZE], 0);
    let incomplete = live
        .engine
        .finish_upload(&task_id)
        .await
        .expect_err("incomplete finish");
    assert!(
        incomplete.contains(&format!(
            "Upload is incomplete: expected {}, received {TRANSFER_CHUNK_SIZE}",
            payload.len()
        )),
        "{incomplete}"
    );

    // The resumable state survived: spool + meta on the transfer dir.
    let spool = live
        .engine
        .transfer_dir
        .join(format!("upload-{task_id}.part"));
    assert!(spool.exists(), "spool kept for resume");
    assert!(
        live.engine
            .transfer_dir
            .join(format!("upload-{task_id}.json"))
            .exists(),
        "meta kept for resume"
    );

    // Resume under the same task id: the offset is the spooled prefix.
    let resumed = live
        .engine
        .start_upload(
            CONNECTION_ID,
            &target,
            payload.len() as u64,
            Some(task_id.clone()),
        )
        .await
        .expect("resume");
    assert_eq!(resumed["taskId"], task_id);
    assert_eq!(resumed["resumeOffset"], TRANSFER_CHUNK_SIZE as u64);
    push_chunks(&live.engine, &task_id, &payload, TRANSFER_CHUNK_SIZE as u64);
    live.engine
        .finish_upload(&task_id)
        .await
        .expect("resumed finish");
    let terminal = await_terminal(&live.engine, &task_id).await;
    assert_eq!(terminal["status"], "completed", "{terminal}");

    // The committed file is the whole payload, not a spliced tail.
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &target, 0, payload.len())
        .await
        .expect("read committed resume");
    assert_eq!(data, payload, "resumed bytes must equal the full payload");
    assert_sha256_matches(&data, &payload);
    cleanup(&env, &root).await;
}
