// Upload spool files and their sidecar meta, ported from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright (c) 2026
// jinpy.he): read_upload_meta / write_upload_meta / remove_upload_meta
// (ssh.rs:12978-13004), the 7-day spool retention constant and the startup
// sweep sweep_stale_transfer_temps (ssh.rs:13006-13065), and
// open_resume_spool (ssh.rs:6840-6868). Modified from original: the
// `.part.gz` half-compressed branch of the sweep is cut with the compression
// channel (M33 lane, not taken in this milestone); resumable listing
// (`resumable_uploads`) and the transfer-history check inside it stay cut
// with the history lane.

use std::path::{Path, PathBuf};

use serde_json::Value;

/// Age cap for resumable upload spools: resume is designed to survive a
/// restart, but without an age bound 16 GiB-scale leftovers could accumulate
/// forever. Seven days covers "interrupted today, resumed tomorrow"; older
/// spools are reclaimed together with their meta in the startup sweep.
pub(crate) const UPLOAD_SPOOL_RETENTION: std::time::Duration =
    std::time::Duration::from_secs(7 * 24 * 60 * 60);

/// The local spool path of one upload task (`upload-<taskId>.part` inside
/// the transfer directory).
pub(crate) fn upload_spool_path(transfer_dir: &Path, task_id: &str) -> PathBuf {
    transfer_dir.join(format!("upload-{task_id}.part"))
}

fn upload_meta_path(transfer_dir: &Path, task_id: &str) -> PathBuf {
    transfer_dir.join(format!("upload-{task_id}.json"))
}

/// Reads an upload spool meta file (`upload-<taskId>.json`). Corrupt or
/// missing files yield `None` — a resume request against them is rejected.
pub(crate) fn read_upload_meta(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

/// Writes an upload spool meta file atomically (tmp + rename, 0600).
pub(crate) fn write_upload_meta(path: &Path, meta: &Value) -> Result<(), String> {
    let text = serde_json::to_string(meta)
        .map_err(|error| format!("Failed to encode upload meta: {error}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)
        .map_err(|error| format!("Failed to write {}: {error}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
        .map_err(|error| format!("Failed to write {}: {error}", path.display()))
}

/// Removes the upload spool meta file when it is no longer resumable.
pub(crate) fn remove_upload_meta(transfer_dir: &Path, task_id: &str) {
    let _ = std::fs::remove_file(upload_meta_path(transfer_dir, task_id));
}

/// Reopens an interrupted upload's spool file for appending, validating
/// the resume request against the persisted sidecar meta so a stale or
/// mismatched resumeTaskId cannot splice the wrong file tail onto the
/// spooled prefix. Returns the spool path and its byte length (the resume
/// offset).
pub(crate) fn open_resume_spool(
    transfer_dir: &Path,
    task_id: &str,
    remote_path: &str,
    size: u64,
) -> Result<(PathBuf, u64), String> {
    let spool = upload_spool_path(transfer_dir, task_id);
    let meta = read_upload_meta(&upload_meta_path(transfer_dir, task_id))
        .ok_or("No resumable upload found for this task")?;
    if meta.get("remotePath").and_then(Value::as_str) != Some(remote_path) {
        return Err(
            "Resume target does not match the interrupted upload's remote path".to_string(),
        );
    }
    if meta.get("size").and_then(Value::as_u64) != Some(size) {
        return Err("Resume file size does not match the interrupted upload".to_string());
    }
    let spool_len = std::fs::metadata(&spool)
        .map_err(|error| format!("Upload spool file is gone: {error}"))?
        .len();
    if spool_len > size {
        return Err("Spooled data exceeds the declared file size".to_string());
    }
    Ok((spool, spool_len))
}

/// Startup sweep of the sidecar's previous lifecycle's orphan temporary
/// files: the download scratch tree (`downloads/`) is never resumable and
/// dies with the process, so it is cleared wholesale; upload spools survive
/// restarts by design, so only three classes go — orphan metas whose spool
/// is gone, and spools older than [`UPLOAD_SPOOL_RETENTION`] (together with
/// their meta). All best-effort; a failed sweep never blocks startup.
pub(crate) fn sweep_stale_transfer_temps(transfer_dir: &Path) {
    let downloads = transfer_dir.join("downloads");
    if let Ok(entries) = std::fs::read_dir(&downloads) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(&path);
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    if let Ok(entries) = std::fs::read_dir(transfer_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let spool_id = name
                .strip_prefix("upload-")
                .and_then(|rest| rest.strip_suffix(".json"));
            if let Some(id) = spool_id {
                if !upload_spool_path(transfer_dir, id).exists() {
                    let _ = std::fs::remove_file(entry.path());
                }
            } else if let Some(id) = name
                .strip_prefix("upload-")
                .and_then(|rest| rest.strip_suffix(".part"))
            {
                // Over-age spool (together with its meta): a clock-skewed
                // mtime in the future keeps the file (conservative side).
                let stale = std::fs::metadata(entry.path())
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|age| age > UPLOAD_SPOOL_RETENTION);
                if stale {
                    let _ = std::fs::remove_file(entry.path());
                    let _ = std::fs::remove_file(upload_meta_path(transfer_dir, id));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn spool_meta_round_trips_through_the_atomic_writer() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("upload-task-1.json");
        let meta = json!({ "remotePath": "/tmp/e2e-m2/file.bin", "size": 123_u64 });
        write_upload_meta(&path, &meta).expect("write meta");
        assert_eq!(read_upload_meta(&path).as_ref(), Some(&meta));
        remove_upload_meta(dir.path(), "task-1");
        assert_eq!(read_upload_meta(&path), None);
    }

    #[test]
    fn corrupt_meta_reads_as_none_so_resume_is_rejected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("upload-task-2.json");
        std::fs::write(&path, "{not json").expect("write junk");
        assert_eq!(read_upload_meta(&path), None);
        let error =
            open_resume_spool(dir.path(), "task-2", "/x", 4).expect_err("missing meta must reject");
        assert!(error.contains("No resumable upload"), "{error}");
    }

    #[test]
    fn open_resume_spool_validates_identity_size_and_prefix_length() {
        let dir = tempfile::tempdir().expect("tempdir");
        let spool = upload_spool_path(dir.path(), "task-3");
        std::fs::write(&spool, b"abc").expect("spool prefix");
        write_upload_meta(
            &upload_meta_path(dir.path(), "task-3"),
            &json!({ "remotePath": "/remote/file.bin", "size": 8_u64 }),
        )
        .expect("meta");

        // Wrong remote path / wrong declared size both refuse to splice.
        let error = open_resume_spool(dir.path(), "task-3", "/remote/other.bin", 8)
            .expect_err("path mismatch");
        assert!(error.contains("remote path"), "{error}");
        let error = open_resume_spool(dir.path(), "task-3", "/remote/file.bin", 9)
            .expect_err("size mismatch");
        assert!(error.contains("file size"), "{error}");
        // The happy path: offset is the spooled prefix length.
        let (path, offset) =
            open_resume_spool(dir.path(), "task-3", "/remote/file.bin", 8).expect("resume");
        assert_eq!(path, spool);
        assert_eq!(offset, 3);
        // A missing spool with intact meta fails the reopen, not the offset.
        std::fs::remove_file(&spool).expect("remove spool");
        let error = open_resume_spool(dir.path(), "task-3", "/remote/file.bin", 8)
            .expect_err("missing spool");
        assert!(error.contains("spool file is gone"), "{error}");
    }

    #[test]
    fn spool_longer_than_the_declared_size_is_never_resumable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let spool = upload_spool_path(dir.path(), "task-4");
        std::fs::write(&spool, b"abc").expect("spool prefix");
        write_upload_meta(
            &upload_meta_path(dir.path(), "task-4"),
            &json!({ "remotePath": "/remote/file.bin", "size": 2_u64 }),
        )
        .expect("meta");
        let error = open_resume_spool(dir.path(), "task-4", "/remote/file.bin", 2)
            .expect_err("oversized spool");
        assert!(error.contains("exceeds the declared file size"), "{error}");
    }

    #[test]
    fn sweep_clears_downloads_orphan_metas_and_keeps_live_spools() {
        let dir = tempfile::tempdir().expect("tempdir");
        // A fresh spool with meta survives the sweep.
        std::fs::write(upload_spool_path(dir.path(), "live"), b"data").expect("spool");
        write_upload_meta(
            &upload_meta_path(dir.path(), "live"),
            &json!({ "remotePath": "/x", "size": 4_u64 }),
        )
        .expect("meta");
        // An orphan meta (spool gone) is removed.
        write_upload_meta(
            &upload_meta_path(dir.path(), "orphan"),
            &json!({ "remotePath": "/y", "size": 4_u64 }),
        )
        .expect("orphan meta");
        // The download scratch tree dies with the process.
        let downloads = dir.path().join("downloads");
        std::fs::create_dir_all(&downloads).expect("downloads dir");
        std::fs::write(downloads.join("download-x.part"), b"junk").expect("download temp");

        sweep_stale_transfer_temps(dir.path());

        assert!(
            upload_spool_path(dir.path(), "live").exists(),
            "live spool kept"
        );
        assert!(
            upload_meta_path(dir.path(), "live").exists(),
            "live meta kept"
        );
        assert!(
            !upload_meta_path(dir.path(), "orphan").exists(),
            "orphan meta swept"
        );
        assert!(
            !downloads.exists() || std::fs::read_dir(&downloads).unwrap().next().is_none(),
            "downloads scratch tree cleared"
        );
    }
}
