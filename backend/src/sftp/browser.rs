// Directory browsing and stat, extracted from jinpy666/dbx-plugin-ssh
// backend/src/ssh.rs (MIT, Copyright (c) 2026 jinpy.he): sftp_home
// (ssh.rs:4534), sftp_list_path's high-level crate_list_entries lane with
// its dirs-first sort (ssh.rs:5450-5543) and sftp_ext::stat (high-level
// lane). All MIT, Copyright (c) 2026 jinpy.he. Modified from original: the
// latin-1 raw byte lanes and their fallbacks are cut (U6), the includeOwner
// parameter and the `ls -l` owner-name enrichment are cut (no exec lane in
// M1; the contract has no includeOwner), and every user-supplied path is
// normalized at the operation boundary through the U1 guard.

use serde_json::Value;

use super::client::{sftp_error, SftpClient};
use super::metadata::{classify_entry_kind, content_type_for_path, format_permissions, sftp_uri, sort_dirs_first, stat_json, SftpEntry};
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
    /// names case-insensitive inside each group (ssh.rs:5480).
    pub(crate) async fn list(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<Vec<SftpEntry>, String> {
        let path = normalize_remote_path(path)?;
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
                SftpEntry {
                    name: entry.file_name(),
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

    /// `sftp/stat` — metadata for one remote path, lstat semantics so
    /// symlinks report `symlink` (sftp_ext::stat, high-level lane).
    pub(crate) async fn stat(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
        path: &str,
    ) -> Result<Value, String> {
        let path = normalize_remote_path(path)?;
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
