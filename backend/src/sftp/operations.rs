// File operations, extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs
// (MIT, Copyright (c) 2026 jinpy.he): sftp_create_directory (ssh.rs:5681),
// sftp_rename (ssh.rs:5755), sftp_delete + delete_directory_tree
// (ssh.rs:5792, 12619), sftp_read_path (ssh.rs:5653), sftp_write_path
// (ssh.rs:5711), remote_transfer_paths (ssh.rs:13144) and the atomic commit
// machinery commit_remote_file / commit_plan / preserved_target_permissions
// (ssh.rs:13197-13341). All MIT, Copyright (c) 2026 jinpy.he. Modified from
// original: the reference's duplicate direct-write path (sftp_ext
// write_bytes/commit_temporary_file with `.dbx-part` staging) is not ported —
// this milestone has one write lane, the `sftp_write_path` mechanics with
// the 1 MiB inline cap and `.dbx-upload` staging; the sudo ensure_writable
// gate is cut; the write's create/overwrite flags are cut because this
// milestone's `sftp/write` contract carries neither, matching the
// reference's own `sftp/write` RPC (always creates or atomically
// overwrites); the read truncation decision and the root refusals are
// extracted into pure functions for unit tests, with the reference's
// messages preserved. U6 wires the latin-1 raw byte lanes back in for
// mkdir/rename/delete (ssh.rs latin-1 branches) plus raw_delete_path /
// raw_delete_tree (ssh.rs:12860-12899); `sftp/read` rides raw read_file and
// `sftp/write` stays high-level only (ASCII staging names are the U3
// design). Path-byte decoding is the whole-path `unescape_wire` — a
// divergence from the reference's write_path_bytes (wire dir prefix +
// latin1-encoded display last segment), because this milestone's wire
// surface is the escaped form itself (self-consistent `%25` escaping), so
// there is no display segment to re-encode.

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use russh_sftp::protocol::{FileAttributes, FileType};
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _, AsyncWriteExt as _};
use uuid::Uuid;

use super::client::{name_encoding, sftp_error, SftpClient};
use super::metadata::{classify_raw_kind, format_permissions};
use super::sftp_name::{join_raw_path, unescape_wire, NameEncoding};
use super::sftp_raw::RawSftpClient;
use crate::security::path_validation::normalize_remote_path;
use crate::sessions::manager::SessionManager;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

/// The path bytes the server will actually see on the latin-1 raw lane.
/// Unescape FIRST, then run the normalizer on the unescaped path: the
/// `..`/backslash guards must judge the real path, not the escaped wire
/// form. The reverse order let a hand-crafted `%2e%2e` pass as a literal
/// name and become traversal at the SFTP call (S28 hardening finding).
fn latin1_path_bytes(wire: &str) -> Result<Vec<u8>, String> {
    let bytes = unescape_wire(wire);
    let text: String = bytes.iter().map(|&byte| byte as char).collect();
    normalize_remote_path(&text)?;
    Ok(bytes)
}

/// Largest payload [`SftpClient::write`] accepts in one call; bigger files
/// must go through the streaming transfer slot (`sftp/upload/start`, U3).
/// The reference's `sftp_ext::MAX_DIRECT_WRITE_SIZE` is 4 MiB, but its own
/// `sftp_write_path` gates at 1 MiB and the E2E matrix pins that behavior.
const MAX_INLINE_WRITE_SIZE: usize = 1024 * 1024;

impl SftpClient {
    /// `sftp/mkdir` (reference: sftp/createDirectory) — one level; servers
    /// reject an existing target. Latin-1 policy: the whole path is wire
    /// form, unescaped to server bytes for the raw MKDIR; only a raw
    /// establish failure falls back to the high-level path (an operation
    /// error after establish propagates — the write already happened or the
    /// server refused it, and re-running it could double-execute).
    pub(crate) async fn mkdir(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<(), String> {
        let path = normalize_remote_path(path)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self.raw_session(sessions, connection_id).await {
                Ok(mut raw) => return raw.client.mkdir(&latin1_path_bytes(&path)?).await,
                Err(error) => {
                    eprintln!("[sftp] raw byte mkdir unavailable, falling back: {error}");
                }
            }
        }
        let session = self.session(sessions, connection_id).await?;
        let sftp = session.sftp.lock().await;
        sftp.create_dir(path).await.map_err(sftp_error)
    }

    /// `sftp/rename` — SFTP rename does not overwrite; targets must be free.
    /// Latin-1 policy: source and target are both wire form, unescaped to
    /// server bytes for the raw RENAME so non-UTF-8 bytes survive; only a
    /// raw establish failure falls back.
    pub(crate) async fn rename(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        source: &str,
        target: &str,
    ) -> Result<(), String> {
        let source = normalize_remote_path(source)?;
        let target = normalize_remote_path(target)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self.raw_session(sessions, connection_id).await {
                Ok(mut raw) => {
                    return raw
                        .client
                        .rename(&latin1_path_bytes(&source)?, &latin1_path_bytes(&target)?)
                        .await
                }
                Err(error) => {
                    eprintln!("[sftp] raw byte rename unavailable, falling back: {error}");
                }
            }
        }
        let session = self.session(sessions, connection_id).await?;
        let sftp = session.sftp.lock().await;
        sftp.rename(source, target).await.map_err(sftp_error)
    }

    /// `sftp/delete` — symlinks are never followed (lstat decides), an
    /// empty directory removes with RMDIR, a tree needs `recursive`, and
    /// the filesystem root is refused outright. Latin-1 policy: the whole
    /// path is wire form, unescaped to server bytes for the raw delete
    /// (LSTAT dispatch mirrors the high-level one); only a raw establish
    /// failure falls back.
    pub(crate) async fn delete(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
        recursive: bool,
    ) -> Result<(), String> {
        let path = normalize_remote_path(path)?;
        reject_root(&path, false)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self.raw_session(sessions, connection_id).await {
                Ok(mut raw) => {
                    return raw_delete_path(&mut raw.client, &latin1_path_bytes(&path)?, recursive)
                        .await
                }
                Err(error) => {
                    eprintln!("[sftp] raw byte delete unavailable, falling back: {error}");
                }
            }
        }
        let session = self.session(sessions, connection_id).await?;
        let metadata = session
            .sftp
            .lock()
            .await
            .symlink_metadata(path.clone())
            .await
            .map_err(sftp_error)?;
        let sftp = session.sftp.lock().await;
        if metadata.is_symlink() {
            sftp.remove_file(path).await.map_err(sftp_error)
        } else if metadata.is_dir() {
            if !recursive {
                return sftp.remove_dir(path).await.map_err(sftp_error);
            }
            drop(sftp);
            delete_directory_tree(&session.sftp, path).await
        } else {
            sftp.remove_file(path).await.map_err(sftp_error)
        }
    }

    /// `sftp/read` — up to `max_bytes` (default 256 KiB at the dispatch)
    /// from `offset`; reads max+1 bytes so the truncated flag is exact.
    /// Latin-1 policy: the path is wire form, unescaped to server bytes for
    /// the raw READ (the high-level client cannot even carry the bytes);
    /// only a raw establish failure falls back.
    pub(crate) async fn read(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> Result<(Vec<u8>, bool), String> {
        let path = normalize_remote_path(path)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self.raw_session(sessions, connection_id).await {
                Ok(mut raw) => {
                    let data = raw
                        .client
                        .read_file(
                            &latin1_path_bytes(&path)?,
                            offset,
                            max_bytes.saturating_add(1) as u64,
                        )
                        .await
                        .map_err(|error| format!("SFTP read failed: {error}"))?;
                    return Ok(bounded_read(data, max_bytes));
                }
                Err(error) => {
                    eprintln!("[sftp] raw byte read unavailable, falling back: {error}");
                }
            }
        }
        let session = self.session(sessions, connection_id).await?;
        let mut file = session
            .sftp
            .lock()
            .await
            .open(path)
            .await
            .map_err(sftp_error)?;
        if offset > 0 {
            // `SeekFrom::Start` only moves the local read cursor (no fstat
            // round trip); an offset at/after EOF simply yields no data.
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|error| format!("SFTP seek failed: {error}"))?;
        }
        let mut data = Vec::new();
        file.take(max_bytes.saturating_add(1) as u64)
            .read_to_end(&mut data)
            .await
            .map_err(|error| format!("SFTP read failed: {error}"))?;
        Ok(bounded_read(data, max_bytes))
    }

    /// `sftp/write` — inline write capped at 1 MiB, staged to
    /// `.dbx-upload-<task>.part` beside the target and committed by atomic
    /// rename (sftp_write_path mechanics).
    pub(crate) async fn write(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
        data: &[u8],
    ) -> Result<(), String> {
        ensure_inline_write_size(data.len())?;
        let path = normalize_remote_path(path)?;
        let session = self.session(sessions, connection_id).await?;
        let task_id = Uuid::new_v4().to_string();
        let (temporary, backup) = remote_transfer_paths(&path, &task_id)?;
        let mut file = session
            .sftp
            .lock()
            .await
            .create(temporary.clone())
            .await
            .map_err(sftp_error)?;
        if let Err(error) = file.write_all(data).await {
            drop(file);
            let _ = session.sftp.lock().await.remove_file(temporary).await;
            return Err(format!("SFTP write failed: {error}"));
        }
        file.flush()
            .await
            .map_err(|error| format!("SFTP write flush failed: {error}"))?;
        drop(file);
        commit_remote_file(&session.sftp, &temporary, &path, &backup).await
    }

    /// The RPC boundary passes `sftp/write` payloads as base64 (reference
    /// `sftp/write` entry shape, sftp_ext::write_file decode step); the cap
    /// applies to the decoded bytes inside [`SftpClient::write`].
    pub(crate) async fn write_base64(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
        data_base64: &str,
    ) -> Result<(), String> {
        let data = BASE64_STANDARD
            .decode(data_base64)
            .map_err(|error| format!("Invalid base64 file data: {error}"))?;
        self.write(sessions, connection_id, path, &data).await
    }
}

/// Decision core of the read truncation: one byte past the cap decides the
/// flag, then the data truncates back to the cap (pure, unit-tested).
fn bounded_read(data: Vec<u8>, max_bytes: usize) -> (Vec<u8>, bool) {
    let truncated = data.len() > max_bytes;
    let mut data = data;
    data.truncate(max_bytes);
    (data, truncated)
}

/// The write cap (pure, unit-tested): the boundary message points at the
/// streaming transfer slot.
fn ensure_inline_write_size(size: usize) -> Result<(), String> {
    if size > MAX_INLINE_WRITE_SIZE {
        Err(
            "Direct filesystem writes are limited to 1 MiB; use the streaming transfer API"
                .to_string(),
        )
    } else {
        Ok(())
    }
}

/// Root refusal shared by `delete` and the recursive tree walk — defense in
/// depth so no call site can bypass it (pure, unit-tested).
fn reject_root(path: &str, recursive: bool) -> Result<(), String> {
    if path != "/" {
        return Ok(());
    }
    Err(if recursive {
        "Refusing to recursively delete the filesystem root".to_string()
    } else {
        "Refusing to delete the filesystem root".to_string()
    })
}

/// Recursively removes a directory tree: files first via one READDIR walk,
/// then directories deepest-first so every RMDIR sees an empty parent.
async fn delete_directory_tree(
    sftp: &Arc<AsyncMutex<russh_sftp::client::SftpSession>>,
    root: String,
) -> Result<(), String> {
    // Defense in depth: the caller already refuses "/" — keep the guard at
    // the recursive implementation too, so no future call site can bypass it.
    reject_root(&root, true)?;
    let mut pending = vec![root];
    let mut directories = Vec::new();
    while let Some(directory) = pending.pop() {
        directories.push(directory.clone());
        let entries = sftp
            .lock()
            .await
            .read_dir(directory)
            .await
            .map_err(sftp_error)?;
        for entry in entries {
            if entry.file_type() == FileType::Dir {
                pending.push(entry.path());
            } else {
                sftp.lock()
                    .await
                    .remove_file(entry.path())
                    .await
                    .map_err(sftp_error)?;
            }
        }
    }
    for directory in directories.into_iter().rev() {
        sftp.lock()
            .await
            .remove_dir(directory)
            .await
            .map_err(sftp_error)?;
    }
    Ok(())
}

/// Raw-packet deletion of one path: LSTAT decides the type, then REMOVE /
/// RMDIR / recursive tree walk (reference ssh.rs:12860). The dispatch
/// matches the high-level `delete`: READDIR attrs are lstat semantics, so a
/// symlink inside a tree is REMOVE'd, never followed.
async fn raw_delete_path(
    client: &mut RawSftpClient,
    raw_path: &[u8],
    recursive: bool,
) -> Result<(), String> {
    let attrs = client.lstat(raw_path).await?;
    match classify_raw_kind(attrs.permissions) {
        "directory" if recursive => raw_delete_tree(client, raw_path).await,
        "directory" => client.rmdir(raw_path).await,
        _ => client.remove(raw_path).await,
    }
}

/// Raw recursive delete: post-order (files first, then directories), one
/// serial channel, `.`/`..` skipped (reference ssh.rs:12875).
async fn raw_delete_tree(client: &mut RawSftpClient, root: &[u8]) -> Result<(), String> {
    // Same root guard as delete_directory_tree: the caller refuses "/", this
    // backs it up.
    if root == b"/" {
        return Err("Refusing to recursively delete the filesystem root".to_string());
    }
    let mut pending = vec![root.to_vec()];
    let mut directories = Vec::new();
    while let Some(directory) = pending.pop() {
        directories.push(directory.clone());
        for entry in client.readdir(&directory).await? {
            if entry.name.as_slice() == b"." || entry.name.as_slice() == b".." {
                continue;
            }
            let child = join_raw_path(&directory, &entry.name);
            match classify_raw_kind(entry.attrs.permissions) {
                "directory" => pending.push(child),
                _ => client.remove(&child).await?,
            }
        }
    }
    for directory in directories.into_iter().rev() {
        client.rmdir(&directory).await?;
    }
    Ok(())
}

/// Staging paths beside the write target: `.dbx-upload-<task>.part` plus the
/// `.backup` move-aside name (ssh.rs:13144). The segment-level `..`
/// convergence below mirrors the reference verbatim; at this milestone's
/// boundary the normalizer already rejects any `..`, so it is defense in
/// depth only. Shared with the U3 transfer engine (its push stage and its
/// cancel cleanup name the same staging files).
pub(super) fn remote_transfer_paths(
    target: &str,
    task_id: &str,
) -> Result<(String, String), String> {
    let (raw_parent, _) = target
        .rsplit_once('/')
        .ok_or("Remote upload path has no parent")?;
    let raw_parent = if raw_parent.is_empty() {
        "/"
    } else {
        raw_parent
    };
    let absolute = raw_parent.starts_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in raw_parent.split('/') {
        if segment == ".." {
            // Only a real name segment can be popped; the leading "" of an
            // absolute path is the root marker and `..` there is discarded.
            let poppable = !(segments.len() == 1 && segments[0].is_empty());
            if poppable {
                segments.pop();
            }
        } else {
            segments.push(segment);
        }
    }
    if !absolute && segments.is_empty() {
        return Err("Remote upload path has no parent".to_string());
    }
    let joined = segments.join("/");
    let parent: &str = if joined.is_empty() { "/" } else { &joined };
    Ok((
        format!(
            "{}/.dbx-upload-{task_id}.part",
            parent.trim_end_matches('/')
        ),
        format!(
            "{}/.dbx-upload-{task_id}.backup",
            parent.trim_end_matches('/')
        ),
    ))
}

/// Permission attributes carried over from an existing target to the staged
/// replacement file: the mode's permission bits (`0o7777`, so an executable
/// script keeps its `+x` across saves) and nothing else. Ownership (uid/gid)
/// is deliberately not preserved — SETSTAT on uid/gid needs elevated
/// privileges, so the replacement keeps the writing user's own ownership.
fn preserved_target_permissions(target: &FileAttributes) -> Option<FileAttributes> {
    let permissions = target.permissions?;
    Some(FileAttributes {
        permissions: Some(permissions & 0o7777),
        ..Default::default()
    })
}

/// Round-trip decisions of the commit sequence, derived from the target's
/// attributes alone (pure; unit-tested without a session).
struct CommitPlan {
    /// The target exists, so it has to be renamed aside before the staged file
    /// can take its place.
    backup_rename: bool,
    /// SETSTAT payload for the staged file. `None` means the server declared no
    /// permission bits, so no SETSTAT is sent at all (issue #37 only asks for
    /// the mode to survive; there is nothing to preserve without one).
    permissions: Option<FileAttributes>,
}

fn commit_plan(target: Option<&FileAttributes>) -> CommitPlan {
    CommitPlan {
        backup_rename: target.is_some(),
        permissions: target.and_then(preserved_target_permissions),
    }
}

/// Renames a finished staging file onto its target, moving an existing target
/// aside first and restoring it when the commit fails. Shared with the U3
/// transfer engine: the background upload push commits through this same
/// sequence.
///
/// Every call here is one SFTP round trip and the count is multiplied by the
/// file count, so the sequence is kept to the minimum that still preserves the
/// rollback contract: an overwrite used to cost five round trips per file
/// (STAT + SETSTAT + RENAME + RENAME + REMOVE) against two for a fresh upload
/// — hundreds of small files on a 100–200 ms public-cloud link is exactly the
/// "first upload under a minute, overwrite ten-plus minutes" gap of issue
/// #284. It now costs three (STAT + pipelined SETSTAT/RENAME + RENAME, with
/// the backup REMOVE no longer awaited).
pub(super) async fn commit_remote_file(
    sftp: &Arc<AsyncMutex<russh_sftp::client::SftpSession>>,
    temporary: &str,
    target: &str,
    backup: &str,
) -> Result<(), String> {
    // One guard covers the whole sequence: re-locking per call would not save a
    // round trip, and holding it for the sequence keeps the commit ordered
    // against other operations sharing the session.
    let session = sftp.lock().await;
    let target_attributes = session.metadata(target.to_string()).await.ok();
    let CommitPlan {
        backup_rename,
        permissions,
    } = commit_plan(target_attributes.as_ref());
    if backup_rename {
        // SETSTAT hits the staging file while the RENAME moves the current
        // target aside: different paths, no ordering dependency, so both go out
        // as one pipelined batch (russh-sftp multiplexes requests by id)
        // instead of paying a round trip each. Compensations match the serial
        // version: a SETSTAT failure keeps the original in place (restore the
        // backup, drop the staging file), a RENAME failure is reported as-is
        // and leaves the staging file to the caller's cleanup.
        let (preset, moved) = tokio::join!(
            async {
                match permissions {
                    Some(attributes) => {
                        let mode = attributes.permissions.unwrap_or_default();
                        session
                            .set_metadata(temporary.to_string(), attributes)
                            .await
                            .map_err(|error| {
                                format!(
                                    "SFTP save failed while preserving permissions {}: {error}; original file left unchanged",
                                    format_permissions(mode),
                                )
                            })
                    }
                    None => Ok(()),
                }
            },
            session.rename(target.to_string(), backup.to_string()),
        );
        if let Err(error) = preset {
            if moved.is_ok() {
                let _ = session.rename(backup.to_string(), target.to_string()).await;
            }
            let _ = session.remove_file(temporary.to_string()).await;
            return Err(error);
        }
        moved.map_err(sftp_error)?;
    }
    if let Err(error) = session
        .rename(temporary.to_string(), target.to_string())
        .await
    {
        if backup_rename {
            let _ = session.rename(backup.to_string(), target.to_string()).await;
        }
        let _ = session.remove_file(temporary.to_string()).await;
        return Err(sftp_error(error));
    }
    if !backup_rename {
        return Ok(());
    }
    drop(session);
    // The backup is dead weight once the target is in place, and awaiting its
    // REMOVE made every overwritten file pay one more round trip. A failed
    // cleanup only leaves an orphan `.dbx-upload-<task>.backup` beside the
    // target; each upload names its own task id, so a later upload never trips
    // over it.
    let cleanup = Arc::clone(sftp);
    let backup = backup.to_string();
    tokio::spawn(async move {
        let _ = cleanup.lock().await.remove_file(backup).await;
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latin1_raw_lane_validates_the_unescaped_path() {
        // Traversal hidden behind the escape: the guard judges the path the
        // server will see, not the wire form (S28 hardening finding).
        assert!(latin1_path_bytes("/tmp/e2e/%2e%2e/victim").is_err());
        assert!(latin1_path_bytes("/tmp/e2e/%2E%2E/victim").is_err());
        assert!(latin1_path_bytes("/tmp/e2e\\..\\victim").is_err());
        // Round-trip spellings still resolve: latin-1 bytes via %XX and a
        // literal `%` via %25 land on the intended byte paths.
        assert_eq!(
            latin1_path_bytes("/tmp/caf%E9.txt").unwrap(),
            b"/tmp/caf\xe9.txt"
        );
        assert_eq!(latin1_path_bytes("/tmp/a%25b").unwrap(), b"/tmp/a%b");
        // `%00` unescapes to a NUL byte; POSIX forbids it in a file name.
        assert!(latin1_path_bytes("/tmp/%00").is_err());
    }

    #[test]
    fn inline_write_cap_allows_exactly_one_mib_and_rejects_past_it() {
        assert!(ensure_inline_write_size(0).is_ok());
        assert!(ensure_inline_write_size(MAX_INLINE_WRITE_SIZE).is_ok());
        let error = ensure_inline_write_size(MAX_INLINE_WRITE_SIZE + 1).unwrap_err();
        assert!(error.contains("1 MiB"), "{error}");
        assert!(
            error.contains("streaming transfer API"),
            "the message must point at the streaming slot: {error}"
        );
    }

    #[test]
    fn bounded_read_reads_one_extra_byte_to_decide_truncation() {
        // Below the cap: no truncation flag, data intact.
        let (data, truncated) = bounded_read(vec![1, 2, 3], 16);
        assert_eq!(data, vec![1, 2, 3]);
        assert!(!truncated);
        // Exactly at the cap: still not truncated.
        let (data, truncated) = bounded_read(vec![7; 16], 16);
        assert_eq!(data.len(), 16);
        assert!(!truncated);
        // One past the cap: flag set, data cut back to the cap.
        let (data, truncated) = bounded_read(vec![9; 17], 16);
        assert_eq!(data.len(), 16);
        assert!(truncated);
        // Empty file at offset 0.
        let (data, truncated) = bounded_read(Vec::new(), 16);
        assert!(data.is_empty());
        assert!(!truncated);
    }

    #[test]
    fn delete_rejects_the_filesystem_root_with_distinct_messages() {
        assert_eq!(
            reject_root("/", false).unwrap_err(),
            "Refusing to delete the filesystem root"
        );
        assert_eq!(
            reject_root("/", true).unwrap_err(),
            "Refusing to recursively delete the filesystem root"
        );
        assert!(reject_root("/tmp/e2e", false).is_ok());
        assert!(reject_root("/tmp/e2e", true).is_ok());
    }

    #[test]
    fn normalizer_interplay_root_passes_the_guard_but_delete_refuses_it() {
        // `/` is legal everywhere in the M2 contract (list/home), so the
        // normalizer accepts it and the delete layer owns the refusal.
        let normalized = normalize_remote_path("/").unwrap();
        assert_eq!(normalized, "/");
        assert!(reject_root(&normalized, false).is_err());
        // A traversal-shaped path never reaches delete at all: the
        // normalizer rejects it first.
        assert!(normalize_remote_path("/tmp/../etc").is_err());
        assert!(normalize_remote_path("relative/path").is_err());
        assert!(normalize_remote_path("/tmp\\win").is_err());
    }

    #[test]
    fn staging_paths_sit_beside_the_target_with_the_task_id() {
        let (temporary, backup) = remote_transfer_paths("/tmp/e2e/file.bin", "task-1").unwrap();
        assert_eq!(temporary, "/tmp/e2e/.dbx-upload-task-1.part");
        assert_eq!(backup, "/tmp/e2e/.dbx-upload-task-1.backup");
        // A root-level target stages at the root itself.
        let (temporary, backup) = remote_transfer_paths("/file.bin", "task-2").unwrap();
        assert_eq!(temporary, "/.dbx-upload-task-2.part");
        assert_eq!(backup, "/.dbx-upload-task-2.backup");
    }

    #[test]
    fn commit_plan_backs_up_only_when_the_target_exists() {
        let fresh = commit_plan(None);
        assert!(!fresh.backup_rename);
        assert!(fresh.permissions.is_none());

        let existing = commit_plan(Some(&FileAttributes {
            permissions: Some(0o100_755),
            ..Default::default()
        }));
        assert!(existing.backup_rename);
        // Type bits masked away, permission bits kept (issue #37).
        assert_eq!(existing.permissions.unwrap().permissions, Some(0o755));
    }

    #[test]
    fn commit_plan_sends_no_setstat_without_permission_bits() {
        let existing = commit_plan(Some(&FileAttributes {
            size: Some(5),
            ..Default::default()
        }));
        assert!(existing.backup_rename);
        assert!(existing.permissions.is_none());
    }
}
