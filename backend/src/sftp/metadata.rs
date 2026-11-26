// Entry metadata shaping, extracted from jinpy666/dbx-plugin-ssh
// backend/src/model.rs (SftpEntry), backend/src/ssh.rs (classify_entry_kind,
// content_type_for_path, format_permissions, the dirs-first sort,
// classify_raw_kind) and backend/src/sftp_ext.rs (the stat response shape).
// All MIT, Copyright (c) 2026 jinpy.he. Modified from original: the latin-1
// `lossy` flag was cut in U2 and is re-added in U6 — under the decided wire
// contract it marks names whose surface form is the `%XX` escape rendering
// (raw lane) or whose bytes the high-level lane already lost to U+FFFD
// replacement; owner/group keep the reference's `includeOwner=false`
// defaults because this milestone's `sftp/list` contract has no
// includeOwner parameter and the `ls -l` name enrichment needs an exec lane
// M1 does not provide; the raw-lane stat response (raw_stat_json) is this
// repo's shaping of the reference's sftp_ext::stat raw branch.

use russh_sftp::protocol::{FileAttributes, FileType};
use serde::Serialize;
use serde_json::{json, Value};

use super::sftp_raw::RawAttrs;

/// One `sftp/list` entry on the wire. Field names and skip rules mirror the
/// reference's model.rs serialization: absent metadata stays absent so the
/// UI renders its "-" placeholders.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SftpEntry {
    pub(crate) name: String,
    pub(crate) uri: String,
    pub(crate) kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) modified_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) permissions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) content_type: Option<String>,
    /// Names preferred over numeric ids (same semantics as `sftp/stat`);
    /// only populated when the listing asks for owners. Missing stays
    /// absent so the UI renders "-".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) group: Option<String>,
    /// The shown name is not the server's name (U6): the raw lane escaped
    /// non-UTF-8 bytes as `%XX`, or the high-level lane's lossy decode left
    /// U+FFFD behind. Absent (false) stays off the wire like the other
    /// default fields.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) lossy: bool,
}

/// Directories before files, then case-insensitive names (ssh.rs:5480).
pub(crate) fn sort_dirs_first(entries: &mut [SftpEntry]) {
    entries.sort_by(|left, right| {
        let left_dir = left.kind == "directory";
        let right_dir = right.kind == "directory";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
}

/// Classifies a READDIR entry into the wire `kind` vocabulary of `sftp/list`.
///
/// russh-sftp derives `FileType` solely from the POSIX type bits in the
/// server-supplied READDIR `permissions` field; a server that omits
/// PERMISSIONS (or sends permissions without type bits — seen on
/// virtual/disk-mount SFTP services) collapses every entry to
/// `FileType::Other`. Issue #36 family: such entries used to be reported as
/// `"other"`, which the UI rendered as a generic text-document icon instead
/// of a file icon.
///
/// Rules:
/// - `Dir` / `File` / `Symlink` pass the server declaration through;
/// - `Other` (missing/unusable type bits) degrades to `"file"`: nothing on
///   the wire distinguishes files from directories at that point, and
///   "unknown renders as a file" matches FileZilla's behaviour. Real
///   directories on conforming servers always carry the DIR type bit, so
///   they never reach this branch.
pub(crate) fn classify_entry_kind(file_type: FileType) -> &'static str {
    match file_type {
        FileType::File => "file",
        FileType::Dir => "directory",
        FileType::Symlink => "symlink",
        FileType::Other => "file",
    }
}

/// The raw-packet lane's kind decision, from the v3 attrs' POSIX type bits
/// (reference ssh.rs:13376). Attrs without permissions (non-standard server)
/// degrade to `file` — the same "unknown renders as a file" semantics the
/// high-level classifier applies to `FileType::Other`, so a plain file is
/// never rendered as a directory.
pub(crate) fn classify_raw_kind(permissions: Option<u32>) -> &'static str {
    let Some(mode) = permissions else {
        return "file";
    };
    match mode & 0o170000 {
        0o040000 => "directory",
        0o120000 => "symlink",
        _ => "file",
    }
}

pub(crate) fn content_type_for_path(path: &str) -> Option<String> {
    let extension = path.rsplit('.').next()?.to_ascii_lowercase();
    let content_type = match extension.as_str() {
        "txt" | "log" | "md" | "rs" | "ts" | "js" | "json" | "yaml" | "yml" | "toml" | "conf" => {
            "text/plain"
        }
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return None,
    };
    Some(content_type.to_string())
}

pub(crate) fn format_permissions(value: u32) -> String {
    format!("{:04o}", value & 0o7777)
}

/// Wire `uri` for one `sftp/list` entry: the plain absolute remote path.
/// The frontend contract (ui lib/types.ts) hands `uri` straight back into
/// `sftp/list`, `sftp/read` and the transfer lanes, so it must be the path
/// itself — a URI scheme prefix here made every entry-derived operation
/// target `/sftp:/…` and fail with no-such-file. A relative READDIR name is
/// anchored to the root so the field stays an absolute handle.
pub(crate) fn sftp_uri(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    }
}

/// `sftp/stat` response shape (sftp_ext.rs stat): lstat semantics, so a
/// symlink reports `symlink`. The reference resolves missing owner/group
/// names through one `stat -c` shell round trip; that lane needs the exec
/// path M1 does not expose, so names stay `None` and the numeric-id display
/// fallback carries the column instead (pure, unit-tested).
pub(crate) fn stat_json(path: &str, metadata: &FileAttributes) -> Value {
    let kind = match metadata.file_type() {
        FileType::File => "file",
        FileType::Dir => "directory",
        FileType::Symlink => "symlink",
        FileType::Other => "other",
    };
    let (owner_name, group_name) = match (metadata.user.clone(), metadata.group.clone()) {
        (Some(user), Some(group)) if !user.is_empty() && !group.is_empty() => {
            (Some(user), Some(group))
        }
        _ => (None, None),
    };
    let owner_display = owner_name
        .clone()
        .or_else(|| metadata.uid.map(|uid| uid.to_string()));
    let group_display = group_name
        .clone()
        .or_else(|| metadata.gid.map(|gid| gid.to_string()));
    json!({
        "path": path,
        "kind": kind,
        "size": metadata.size,
        "modifiedAt": metadata.mtime.map(u64::from),
        "mode": metadata.permissions.map(format_permissions),
        "owner": owner_display,
        "group": group_display,
        "ownerName": owner_name,
        "ownerUid": metadata.uid,
        "groupName": group_name,
        "groupGid": metadata.gid,
    })
}

/// `sftp/stat` response for the raw lane (reference sftp_ext::stat latin-1
/// branch): attrs come from v3 STAT/LSTAT packets, which carry no uid/gid,
/// and the shell name lookup is cut in this milestone, so the owner columns
/// stay null. The `path` field echoes the wire (escaped) form so the caller
/// can keep operating on the same name surface.
pub(crate) fn raw_stat_json(path: &str, attrs: &RawAttrs) -> Value {
    json!({
        "path": path,
        "kind": classify_raw_kind(attrs.permissions),
        "size": attrs.size,
        "modifiedAt": attrs.mtime.map(u64::from),
        "mode": attrs.permissions.map(format_permissions),
        "owner": Option::<String>::None,
        "group": Option::<String>::None,
        "ownerName": Option::<String>::None,
        "ownerUid": Option::<u32>::None,
        "groupName": Option::<String>::None,
        "groupGid": Option::<u32>::None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, kind: &'static str) -> SftpEntry {
        SftpEntry {
            name: name.to_string(),
            uri: sftp_uri(name),
            kind,
            size: None,
            modified_at: None,
            permissions: None,
            content_type: None,
            owner: None,
            group: None,
            lossy: false,
        }
    }

    #[test]
    fn sort_puts_directories_first_then_case_insensitive_names() {
        let mut entries = vec![
            entry("README.md", "file"),
            entry("Zeta", "directory"),
            entry("apple", "file"),
            entry("beta", "directory"),
        ];
        sort_dirs_first(&mut entries);
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["beta", "Zeta", "apple", "README.md"]);
    }

    #[test]
    fn sort_is_case_insensitive_and_stable_for_equal_keys() {
        // Different cases sort by lowercased name: a before B.
        let mut entries = vec![entry("B.txt", "file"), entry("a.txt", "file")];
        sort_dirs_first(&mut entries);
        assert_eq!(entries[0].name, "a.txt");
        assert_eq!(entries[1].name, "B.txt");
        // Same lowercased name: the stable sort keeps the original order.
        let mut entries = vec![entry("b.txt", "file"), entry("B.txt", "file")];
        sort_dirs_first(&mut entries);
        assert_eq!(entries[0].name, "b.txt");
        assert_eq!(entries[1].name, "B.txt");
    }

    #[test]
    fn entry_kinds_pass_through_and_unknown_type_bits_degrade_to_file() {
        assert_eq!(classify_entry_kind(FileType::File), "file");
        assert_eq!(classify_entry_kind(FileType::Dir), "directory");
        assert_eq!(classify_entry_kind(FileType::Symlink), "symlink");
        // Missing/unusable type bits: "unknown renders as a file".
        assert_eq!(classify_entry_kind(FileType::Other), "file");
    }

    #[test]
    fn content_types_cover_the_reference_extension_table() {
        assert_eq!(
            content_type_for_path("/var/app.log"),
            Some("text/plain".into())
        );
        assert_eq!(
            content_type_for_path("/x/notes.MD"),
            Some("text/plain".into())
        );
        assert_eq!(content_type_for_path("/x/a.csv"), Some("text/csv".into()));
        assert_eq!(content_type_for_path("/x/a.png"), Some("image/png".into()));
        assert_eq!(content_type_for_path("/x/a.bin"), None);
        assert_eq!(content_type_for_path("/x/noextension"), None);
    }

    #[test]
    fn permissions_are_octal_and_mask_the_type_bits() {
        assert_eq!(format_permissions(0o100_755), "0755");
        assert_eq!(format_permissions(0o40_755), "0755");
        assert_eq!(format_permissions(0o100_600), "0600");
        assert_eq!(format_permissions(0o4_755), "4755");
    }

    #[test]
    fn sftp_uri_keeps_absolute_paths_and_anchors_relative_ones() {
        assert_eq!(sftp_uri("/var/log"), "/var/log");
        assert_eq!(sftp_uri("var/log"), "/var/log");
        assert_eq!(sftp_uri("/"), "/");
    }

    #[test]
    fn stat_json_shapes_the_reference_response() {
        let metadata = FileAttributes {
            size: Some(1024),
            mtime: Some(1_700_000_000),
            permissions: Some(0o100_644),
            uid: Some(1000),
            gid: Some(1000),
            user: Some("e2e".to_string()),
            group: Some("e2e".to_string()),
            ..Default::default()
        };
        let stat = stat_json("/tmp/a.txt", &metadata);
        assert_eq!(stat["path"], "/tmp/a.txt");
        assert_eq!(stat["kind"], "file");
        assert_eq!(stat["size"], 1024);
        assert_eq!(stat["modifiedAt"], 1_700_000_000_u64);
        assert_eq!(stat["mode"], "0644");
        assert_eq!(stat["owner"], "e2e");
        assert_eq!(stat["group"], "e2e");
        assert_eq!(stat["ownerName"], "e2e");
        assert_eq!(stat["ownerUid"], 1000);
        assert_eq!(stat["groupName"], "e2e");
        assert_eq!(stat["groupGid"], 1000);
    }

    #[test]
    fn stat_json_falls_back_to_numeric_ids_when_names_are_missing() {
        let metadata = FileAttributes {
            uid: Some(0),
            gid: Some(0),
            ..Default::default()
        };
        let stat = stat_json("/root", &metadata);
        // The shell name lookup is cut in this milestone: numeric display
        // keeps the column useful instead of failing the whole stat.
        assert_eq!(stat["owner"], "0");
        assert_eq!(stat["group"], "0");
        assert_eq!(stat["ownerName"], serde_json::Value::Null);
        assert_eq!(stat["groupName"], serde_json::Value::Null);
    }

    #[test]
    fn stat_json_classifies_symlink_and_other_kinds() {
        let symlink = FileAttributes {
            permissions: Some(0o120_777),
            ..Default::default()
        };
        assert_eq!(stat_json("/link", &symlink)["kind"], "symlink");
        // Stat keeps the reference's `other` passthrough (the list classifier
        // deliberately degrades the same bits to "file").
        let other = FileAttributes::default();
        assert_eq!(stat_json("/devthing", &other)["kind"], "other");
    }

    #[test]
    fn lossy_is_absent_when_false_and_true_when_marked() {
        // Clean names keep the wire unchanged: no `lossy` key at all.
        let clean = serde_json::to_value(entry("hello.txt", "file")).unwrap();
        assert!(clean.get("lossy").is_none(), "{clean}");
        // A marked entry serializes the flag for the UI hint.
        let mut marked = entry("caf%E9.txt", "file");
        marked.lossy = true;
        let marked = serde_json::to_value(marked).unwrap();
        assert_eq!(marked["lossy"], true, "{marked}");
    }

    #[test]
    fn raw_kinds_read_the_v3_type_bits() {
        assert_eq!(classify_raw_kind(Some(0o100_644)), "file");
        assert_eq!(classify_raw_kind(Some(0o040_755)), "directory");
        assert_eq!(classify_raw_kind(Some(0o120_777)), "symlink");
        // No permissions in attrs: degrade to file, never to a directory.
        assert_eq!(classify_raw_kind(None), "file");
    }

    #[test]
    fn raw_stat_json_shapes_the_reference_raw_branch() {
        let attrs = RawAttrs {
            size: Some(12),
            permissions: Some(0o100_644),
            atime: None,
            mtime: Some(1_700_000_100),
        };
        let stat = raw_stat_json("/tmp/caf%E9.txt", &attrs);
        // The path echoes the wire (escaped) form the caller sent.
        assert_eq!(stat["path"], "/tmp/caf%E9.txt");
        assert_eq!(stat["kind"], "file");
        assert_eq!(stat["size"], 12);
        assert_eq!(stat["modifiedAt"], 1_700_000_100_u64);
        assert_eq!(stat["mode"], "0644");
        // v3 attrs carry no ids and the exec lane is cut: null owner columns.
        assert_eq!(stat["owner"], serde_json::Value::Null);
        assert_eq!(stat["ownerUid"], serde_json::Value::Null);
        assert_eq!(stat["group"], serde_json::Value::Null);
        assert_eq!(stat["groupGid"], serde_json::Value::Null);
        let dir = raw_stat_json(
            "/tmp",
            &RawAttrs {
                permissions: Some(0o040_755),
                ..RawAttrs::default()
            },
        );
        assert_eq!(dir["kind"], "directory");
    }
}
