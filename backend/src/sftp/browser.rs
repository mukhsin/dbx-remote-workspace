// Directory browsing and stat, extracted from jinpy666/dbx-plugin-ssh
// backend/src/ssh.rs (MIT, Copyright (c) 2026 jinpy.he): sftp_home
// (ssh.rs:4534), sftp_list_path's high-level crate_list_entries lane with
// its dirs-first sort (ssh.rs:5450-5543) and sftp_ext::stat (high-level
// lane). All MIT, Copyright (c) 2026 jinpy.he.
// Modified from original: U6 wires the latin-1 raw byte lanes back in —
// list rides raw_list_entries (ssh.rs:5543) when the profile policy demands
// it and falls back on any raw failure (the reference prints the same
// fallback), stat rides the sftp_ext::stat raw branch (sftp_ext.rs:43) with
// establish-failure-only fallback; the includeOwner parameter and the
// `ls -l` owner-name enrichment stay cut (no exec lane in M1; the contract
// has no includeOwner), and every user-supplied path is normalized at the
// operation boundary through the U1 guard. Divergence from the reference's
// raw listing: the wire `name` carries the `%XX` escape form (not the
// latin-1 display text) so every consumer can round-trip operations from
// the name alone, and `lossy` marks names that are not valid UTF-8.

use serde_json::Value;

use super::client::{name_encoding, sftp_error, SftpClient};
use super::metadata::{
    classify_entry_kind, classify_raw_kind, content_type_for_path, format_permissions,
    raw_stat_json, sort_dirs_first, stat_json, sftp_uri, SftpEntry,
};
use super::sftp_name::{escape_wire, is_lossy_wire, join_wire_name, unescape_wire, NameEncoding};
use crate::security::path_validation::normalize_remote_path;
use crate::sessions::manager::SessionManager;

impl SftpClient {
    /// `sftp/home` — the connection's remote home directory.
    pub(crate) async fn home(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
    ) -> Result<String, String> {
        let session = self.session(sessions, connection_id).await?;
        let home = session
            .sftp
            .lock()
            .await
            .canonicalize(".")
            .await
            .map_err(sftp_error)?;
        Ok(home)
    }

    /// `sftp/list` — entries of one directory, sorted directories-first,
    /// names case-insensitive inside each group (ssh.rs:5480). The latin-1
    /// policy routes through the raw byte lane; any raw failure falls back
    /// to the high-level lane, which reports U+FFFD names marked `lossy`
    /// instead of silently pretending the bytes survived.
    pub(crate) async fn list(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<Vec<SftpEntry>, String> {
        let path = normalize_remote_path(path)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self
                .raw_list_entries(sessions, connection_id, &path)
                .await
            {
                Ok(entries) => {
                    let mut entries = entries;
                    sort_dirs_first(&mut entries);
                    return Ok(entries);
                }
                Err(error) => {
                    eprintln!("[sftp] raw byte listing unavailable, falling back: {error}");
                }
            }
        }
        let session = self.session(sessions, connection_id).await?;
        let entries = session
            .sftp
            .lock()
            .await
            .read_dir(path.clone())
            .await
            .map_err(sftp_error)?;
        let mut result: Vec<SftpEntry> = entries
            .map(|entry| {
                let metadata = entry.metadata();
                let name = entry.file_name();
                SftpEntry {
                    // The crate deserializer already replaced invalid bytes
                    // with U+FFFD: the name surface cannot resolve them, so
                    // mark it instead of pretending.
                    lossy: is_lossy_wire(&name),
                    name,
                    uri: sftp_uri(&entry.path()),
                    kind: classify_entry_kind(entry.file_type()),
                    size: metadata.size,
                    modified_at: metadata.mtime.map(u64::from),
                    permissions: metadata.permissions.map(format_permissions),
                    content_type: content_type_for_path(&entry.path()),
                    // The exec-backed owner-name enrichment is cut; the
                    // contract keeps owners absent (reference default).
                    owner: None,
                    group: None,
                }
            })
            .collect();
        sort_dirs_first(&mut result);
        Ok(result)
    }

    /// The latin-1 listing lane (reference raw_list_entries, ssh.rs:5543):
    /// the raw-packet client yields verbatim name bytes, and the wire
    /// surface escapes them (`%XX`, `%` self-escaped) so every name
    /// round-trips through later operations. `lossy` marks raw names that
    /// are not valid UTF-8 — their shown form is an escape rendering, not
    /// the name itself.
    async fn raw_list_entries(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<Vec<SftpEntry>, String> {
        let mut raw = self.raw_session(sessions, connection_id).await?;
        let raw_entries = raw.client.readdir(path.as_bytes()).await?;
        Ok(raw_entries
            .into_iter()
            .filter(|entry| entry.name.as_slice() != b"." && entry.name.as_slice() != b"..")
            .map(|entry| {
                let wire_name = escape_wire(&entry.name);
                let wire_path = join_wire_name(path, &wire_name);
                SftpEntry {
                    lossy: std::str::from_utf8(&entry.name).is_err(),
                    name: wire_name,
                    uri: sftp_uri(&wire_path),
                    kind: classify_raw_kind(entry.attrs.permissions),
                    size: entry.attrs.size,
                    modified_at: entry.attrs.mtime.map(u64::from),
                    permissions: entry.attrs.permissions.map(format_permissions),
                    content_type: content_type_for_path(&wire_path),
                    owner: None,
                    group: None,
                }
            })
            .collect())
    }

    /// `sftp/stat` — metadata for one remote path, lstat semantics so
    /// symlinks report `symlink` (sftp_ext::stat). The latin-1 policy
    /// resolves the wire path to raw bytes and rides the raw LSTAT branch;
    /// only a raw establish failure falls back to the high-level lane (an
    /// operation error after establish propagates as-is, matching the
    /// reference's M15 pattern — a fallback here could not address the
    /// escaped name anyway).
    pub(crate) async fn stat(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<Value, String> {
        let path = normalize_remote_path(path)?;
        if name_encoding(sessions, connection_id) == NameEncoding::Latin1 {
            match self.raw_session(sessions, connection_id).await {
                Ok(mut raw) => {
                    let attrs = raw
                        .client
                        .lstat(&unescape_wire(&path))
                        .await
                        .map_err(|error| format!("SFTP stat failed: {error}"))?;
                    return Ok(raw_stat_json(&path, &attrs));
                }
                Err(error) => {
                    eprintln!("[sftp] raw byte stat unavailable, falling back: {error}");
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
            .map_err(|error| format!("SFTP stat failed: {error}"))?;
        Ok(stat_json(&path, &metadata))
    }
}
