//! Local (client-machine) filesystem lane: the workbench's local pane and
//! the desktop saveFile sink, behind the `local/*` methods the UI seam
//! (ui/src/services/localFs.ts) documents. The trust boundary is the
//! plugin's own UI, so paths are validated (null bytes, emptiness, length)
//! but not sandboxed to a root — the same boundary reference A documents
//! for its local lanes.
//!
//! Ported from jinpy666/dbx-plugin-ssh backend/src/local_downloads.rs.
//! MIT License, Copyright (c) 2026 jinpy.he. Modified from original:
//! `local/capabilities` reports `downloadsDir` as null when local saving is
//! unavailable; `local/saveFile` rejects path separators, "..", and null
//! bytes in names instead of stripping them, and caps decoded payloads at
//! 4 MiB (half the 8 MiB JSON frame, leaving base64 expansion headroom);
//! the reveal/open/transfer-history lanes are cut — this milestone's
//! contract ends at the pane seam.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};

use crate::sftp::metadata::{content_type_for_path, sort_dirs_first, SftpEntry};

/// Forces the local-save capability on/off for deployments where the default
/// detection (see `can_save_local`) guesses wrong (e.g. a docker deployment
/// that mounts a Downloads folder). Name kept from the reference port.
pub(crate) const LOCAL_SAVE_ENV: &str = "DBX_SSH_LOCAL_SAVE";
/// Overrides the base directory saves land into. Name kept from the
/// reference port.
pub(crate) const DOWNLOAD_DIR_ENV: &str = "DBX_SSH_DOWNLOAD_DIR";

/// Decoded `local/saveFile` cap: 4 MiB of bytes is ~5.6 MiB of base64, well
/// under the 8 MiB JSON frame, so oversized saves fail with a clean message
/// instead of a transport-level frame rejection.
const LOCAL_SAVE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Per-call cap for `local/read`; the same frame headroom as saveFile. Pane
/// uploads loop over chunks through the transfer queue.
const LOCAL_READ_MAX_BYTES: usize = 4 * 1024 * 1024;
/// A local directory listing past this is an accident (somebody pointed the
/// pane at a giant folder); fail loudly instead of pinning the sidecar.
const MAX_LIST_ENTRIES: usize = 5000;
/// Refuses absurd paths before the OS turns them into opaque errors.
const MAX_PATH_LEN: usize = 4096;

type EnvLookup = dyn Fn(&str) -> Option<OsString> + Send + Sync;

/// The local lane's state: where fallback saves go, and where environment
/// answers come from (injected so tests can fake DISPLAY/HOME-style vars).
pub(crate) struct LocalGateway {
    data_dir: PathBuf,
    env: Box<EnvLookup>,
}

impl LocalGateway {
    pub(crate) fn new(data_dir: PathBuf) -> Self {
        Self::with_lookup(data_dir, |key| std::env::var_os(key))
    }

    pub(crate) fn with_lookup(
        data_dir: PathBuf,
        lookup: impl Fn(&str) -> Option<OsString> + Send + Sync + 'static,
    ) -> Self {
        Self {
            data_dir,
            env: Box::new(lookup),
        }
    }

    /// `local/capabilities`: the web/desktop feature detection probe
    /// (feature detection, never version parsing). `downloadsDir` is null
    /// exactly when saving is off — a dir we will not use is not reported.
    pub(crate) fn capabilities(&self) -> Value {
        let can_save = can_save_local(|key| (self.env)(key));
        let downloads_dir =
            can_save.then(|| downloads_base_dir(|key| (self.env)(key), &self.data_dir));
        json!({
            "canSaveLocal": can_save,
            "downloadsDir": downloads_dir.map(|dir| dir.to_string_lossy().into_owned()),
        })
    }

    /// `local/home` — the pane's landing directory.
    pub(crate) fn home(&self) -> Result<String, String> {
        home_dir(|key| (self.env)(key))
    }

    /// `local/roots` — the top of the local pane's "This PC" view: one
    /// directory entry per existing drive letter on Windows, the single
    /// "/" root elsewhere. URIs are the OS-native path strings every other
    /// `local/*` method takes, so the pane can navigate straight into a
    /// drive (D:\ on Windows is otherwise unreachable from the home dir).
    pub(crate) fn roots(&self) -> Vec<SftpEntry> {
        let mut entries: Vec<SftpEntry> = drive_roots()
            .into_iter()
            .map(|root| {
                let display = root.to_string_lossy().into_owned();
                SftpEntry {
                    name: display.clone(),
                    uri: display.clone(),
                    kind: "directory",
                    size: None,
                    modified_at: None,
                    permissions: None,
                    content_type: None,
                    owner: None,
                    group: None,
                    lossy: false,
                }
            })
            .collect();
        sort_dirs_first(&mut entries);
        entries
    }

    /// `local/list` — one directory, lstat semantics (a symlink reports
    /// `symlink`), dirs-first like `sftp/list`, dotfiles included (the pane
    /// filters them).
    pub(crate) fn list(&self, path: &str) -> Result<Vec<SftpEntry>, String> {
        let path = validate_path(path)?;
        let read_dir =
            std::fs::read_dir(path).map_err(|error| format!("Cannot list '{path}': {error}"))?;
        let mut entries: Vec<SftpEntry> = Vec::new();
        for entry in read_dir {
            if entries.len() >= MAX_LIST_ENTRIES {
                return Err(format!(
                    "Listing stopped at {MAX_LIST_ENTRIES} entries; pick a narrower directory"
                ));
            }
            let entry = entry.map_err(|error| format!("Cannot list '{path}': {error}"))?;
            entries.push(local_entry(&entry)?);
        }
        sort_dirs_first(&mut entries);
        Ok(entries)
    }

    /// `local/mkdir` — create_dir_all semantics: existing directories are
    /// fine, missing parents are created.
    pub(crate) fn mkdir(&self, path: &str) -> Result<(), String> {
        let path = validate_path(path)?;
        std::fs::create_dir_all(path).map_err(|error| format!("Cannot create '{path}': {error}"))
    }

    /// `local/rename` — the OS rename; an existing target fails cleanly.
    pub(crate) fn rename(&self, source: &str, target: &str) -> Result<(), String> {
        let source = validate_path(source)?;
        let target = validate_path(target)?;
        std::fs::rename(source, target)
            .map_err(|error| format!("Cannot rename '{source}' to '{target}': {error}"))
    }

    /// `local/delete` — symlinks are never followed (NFR-3): lstat decides,
    /// a linked child is removed as a link even in recursive mode.
    pub(crate) fn delete(&self, path: &str, recursive: bool) -> Result<(), String> {
        let path = Path::new(validate_path(path)?);
        let metadata = std::fs::symlink_metadata(path)
            .map_err(|error| format!("Cannot delete '{}': {error}", path.display()))?;
        if metadata.is_symlink() || metadata.is_file() {
            return std::fs::remove_file(path)
                .map_err(|error| format!("Cannot delete '{}': {error}", path.display()));
        }
        if !recursive {
            return std::fs::remove_dir(path)
                .map_err(|error| format!("Cannot delete '{}': {error}", path.display()));
        }
        if is_root(path) {
            return Err(format!(
                "Refusing to recursively delete '{}'",
                path.display()
            ));
        }
        remove_tree(path)
    }

    /// `local/read` — chunked file read for pane-driven uploads. `length`
    /// defaults to (and is capped at) one frame's worth so the UI can loop.
    /// Opening follows symlinks; the pane only offers upload for regular
    /// files, and a directory read fails at the OS.
    pub(crate) fn read_file(
        &self,
        path: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Result<Vec<u8>, String> {
        use std::io::Read as _;
        use std::io::Seek as _;

        let path = validate_path(path)?;
        let mut file =
            std::fs::File::open(path).map_err(|error| format!("Cannot open '{path}': {error}"))?;
        if offset > 0 {
            file.seek(std::io::SeekFrom::Start(offset))
                .map_err(|error| format!("Cannot read '{path}': {error}"))?;
        }
        let limit = length
            .unwrap_or(LOCAL_READ_MAX_BYTES as u64)
            .min(LOCAL_READ_MAX_BYTES as u64);
        let mut bytes = Vec::new();
        file.take(limit)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("Cannot read '{path}': {error}"))?;
        Ok(bytes)
    }

    /// `local/saveFile` — validated name, size-capped bytes, written into
    /// the downloads chain; returns the written path for the completion
    /// notice.
    pub(crate) fn save_file(&self, name: &str, data_base64: &str) -> Result<String, String> {
        validate_file_name(name)?;
        let data = BASE64_STANDARD
            .decode(data_base64)
            .map_err(|error| format!("dataBase64 is not valid base64: {error}"))?;
        if data.len() > LOCAL_SAVE_MAX_BYTES {
            return Err(format!(
                "local/saveFile is limited to {LOCAL_SAVE_MAX_BYTES} bytes"
            ));
        }
        let dir = downloads_base_dir(|key| (self.env)(key), &self.data_dir);
        let path = pick_save_path(&dir, name);
        std::fs::write(&path, &data)
            .map_err(|error| format!("Cannot write '{}': {error}", path.display()))?;
        Ok(path.to_string_lossy().into_owned())
    }
}

fn env_value(lookup: &impl Fn(&str) -> Option<OsString>, key: &str) -> Option<OsString> {
    lookup(key).filter(|value| !value.to_string_lossy().trim().is_empty())
}

/// Whether saving next to this process is meaningful: true when the sidecar
/// runs inside a desktop session on the user's machine. The default
/// detection treats macOS/Windows as desktop (the sidecar always ships
/// inside the app there); on Linux it requires a display, so headless
/// web/docker hosts keep the browser download fallback. `LOCAL_SAVE_ENV`
/// overrides. Ported as-is from the reference (local_downloads.rs:103).
pub(crate) fn can_save_local(lookup: impl Fn(&str) -> Option<OsString>) -> bool {
    if let Some(flag) = env_value(&lookup, LOCAL_SAVE_ENV) {
        return matches!(
            flag.to_string_lossy().trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "on" | "yes"
        );
    }
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        return true;
    }
    lookup("DISPLAY").is_some() || lookup("WAYLAND_DISPLAY").is_some()
}

/// Base directory saves land in: explicit `DOWNLOAD_DIR_ENV` override, then
/// the user's Downloads folder (created on demand), then the home directory,
/// then a folder under the plugin data dir so this never fails. Ported as-is
/// from the reference (local_downloads.rs:132).
pub(crate) fn downloads_base_dir(
    lookup: impl Fn(&str) -> Option<OsString>,
    data_dir: &Path,
) -> PathBuf {
    if let Some(dir) = env_value(&lookup, DOWNLOAD_DIR_ENV) {
        let dir = PathBuf::from(dir);
        let _ = std::fs::create_dir_all(&dir);
        return dir;
    }
    let home = if cfg!(windows) {
        env_value(&lookup, "USERPROFILE").map(PathBuf::from)
    } else {
        env_value(&lookup, "HOME").map(PathBuf::from)
    };
    if let Some(home) = home {
        let downloads = home.join("Downloads");
        if std::fs::create_dir_all(&downloads).is_ok() {
            return downloads;
        }
        return home;
    }
    let fallback = data_dir.join("downloads");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

fn home_dir(lookup: impl Fn(&str) -> Option<OsString>) -> Result<String, String> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env_value(&lookup, key)
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(|| format!("Home directory is not set ({key} is unset or empty)"))
}

/// Existing drive roots, "C:\\"-shaped. Windows exposes no REaddir-able root
/// directory, so letters A..Z are probed with a metadata check (network and
/// removable drives answer too; disconnected ones just fail the probe and
/// drop out). Non-Windows platforms have exactly one root.
fn drive_roots() -> Vec<PathBuf> {
    if cfg!(windows) {
        let letter = b'A';
        (0u8..26)
            .map(|index| (letter + index) as char)
            .map(|drive| PathBuf::from(format!("{drive}:\\")))
            .filter(|root| root.metadata().is_ok())
            .collect()
    } else {
        vec![PathBuf::from("/")]
    }
}

fn validate_path(path: &str) -> Result<&str, String> {
    if path.trim().is_empty() {
        return Err("Path must not be empty".to_string());
    }
    if path.contains('\0') {
        return Err("Path must not contain null bytes".to_string());
    }
    if path.chars().count() > MAX_PATH_LEN {
        return Err(format!("Path is longer than {MAX_PATH_LEN} characters"));
    }
    Ok(path)
}

/// `local/saveFile` names are rejected, not rewritten: a name that carries a
/// path or null bytes is a caller bug, and silently relocating the payload
/// (the reference strips separators) would hide it.
fn validate_file_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("File name must not be empty".to_string());
    }
    if name == ".." {
        return Err("File name must not be '..'".to_string());
    }
    if name.contains(['/', '\\']) {
        return Err("File name must be a bare name, not a path".to_string());
    }
    if name.contains('\0') {
        return Err("File name must not contain null bytes".to_string());
    }
    Ok(())
}

fn local_entry(entry: &std::fs::DirEntry) -> Result<SftpEntry, String> {
    // symlink_metadata, never metadata: the pane's symlink handling needs
    // the link's own kind, matching sftp/list lstat semantics.
    let metadata = std::fs::symlink_metadata(entry.path())
        .map_err(|error| format!("Cannot stat '{}': {error}", entry.path().display()))?;
    let file_type = metadata.file_type();
    let kind = if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_dir() {
        "directory"
    } else {
        "file"
    };
    let path_string = entry.path().to_string_lossy().into_owned();
    Ok(SftpEntry {
        name: entry.file_name().to_string_lossy().into_owned(),
        uri: path_string.clone(),
        kind,
        size: Some(metadata.len()),
        modified_at: Some(mtime_secs(&metadata)),
        permissions: local_permissions(&metadata),
        content_type: content_type_for_path(&path_string),
        owner: None,
        group: None,
        lossy: false,
    })
}

fn mtime_secs(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

#[cfg(unix)]
fn local_permissions(metadata: &std::fs::Metadata) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    Some(crate::sftp::metadata::format_permissions(metadata.mode()))
}

#[cfg(not(unix))]
fn local_permissions(_metadata: &std::fs::Metadata) -> Option<String> {
    None
}

/// True for "/" and drive roots ("C:\"): the parent equals the path itself,
/// or is gone. The sftp lane's delete_directory_tree carries the same guard.
fn is_root(path: &Path) -> bool {
    match path.parent() {
        Some(parent) => parent == path,
        None => true,
    }
}

fn remove_tree(root: &Path) -> Result<(), String> {
    let read_dir = std::fs::read_dir(root)
        .map_err(|error| format!("Cannot delete '{}': {error}", root.display()))?;
    for entry in read_dir {
        let entry =
            entry.map_err(|error| format!("Cannot delete '{}': {error}", root.display()))?;
        // lstat per child: a linked child unlinks, never recurses into.
        let metadata = std::fs::symlink_metadata(entry.path())
            .map_err(|error| format!("Cannot delete '{}': {error}", entry.path().display()))?;
        if metadata.is_dir() {
            remove_tree(&entry.path())?;
        } else {
            std::fs::remove_file(entry.path())
                .map_err(|error| format!("Cannot delete '{}': {error}", entry.path().display()))?;
        }
    }
    std::fs::remove_dir(root)
        .map_err(|error| format!("Cannot delete '{}': {error}", root.display()))
}

/// Collision naming like browsers ("stem (n).ext"), ported from the
/// reference's pick_download_path minus its sanitizer (names are validated
/// above, not rewritten).
fn pick_save_path(base: &Path, name: &str) -> PathBuf {
    let candidate = base.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let stem_end = name.rfind('.').filter(|dot| *dot > 0).unwrap_or(name.len());
    let (stem, extension) = name.split_at(stem_end);
    for index in 1..1000 {
        let candidate = base.join(format!("{stem} ({index}){extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or_default();
    base.join(format!("{stem}-{stamp}{extension}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fully-owned lookup so the closure satisfies the gateway's 'static
    /// bound; no std::env read ever happens in these tests.
    fn lookup_from(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect();
        move |key: &str| {
            owned
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| OsString::from(value))
        }
    }

    fn gateway(data_dir: &Path, pairs: &[(&str, &str)]) -> LocalGateway {
        LocalGateway::with_lookup(data_dir.to_path_buf(), lookup_from(pairs))
    }

    fn home_env_key() -> &'static str {
        if cfg!(windows) {
            "USERPROFILE"
        } else {
            "HOME"
        }
    }

    fn join(base: &Path, name: &str) -> String {
        base.join(name).to_string_lossy().into_owned()
    }

    #[test]
    fn env_override_decides_the_gate() {
        assert!(can_save_local(lookup_from(&[(LOCAL_SAVE_ENV, "1")])));
        assert!(can_save_local(lookup_from(&[(LOCAL_SAVE_ENV, "yes")])));
        assert!(!can_save_local(lookup_from(&[(LOCAL_SAVE_ENV, "0")])));
        assert!(!can_save_local(lookup_from(&[(LOCAL_SAVE_ENV, "false")])));
        // Whitespace-only counts as unset and falls to the platform default.
        assert_eq!(
            can_save_local(lookup_from(&[(LOCAL_SAVE_ENV, "  ")])),
            can_save_local(lookup_from(&[])),
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn linux_defaults_to_the_browser_without_a_display() {
        assert!(!can_save_local(lookup_from(&[])));
        assert!(can_save_local(lookup_from(&[("DISPLAY", ":0")])));
        assert!(can_save_local(lookup_from(&[(
            "WAYLAND_DISPLAY",
            "wayland-0"
        )])));
    }

    #[test]
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn desktop_platforms_default_to_local_saving() {
        assert!(can_save_local(lookup_from(&[])));
    }

    #[test]
    fn downloads_chain_prefers_the_override() {
        let data = tempfile::tempdir().unwrap();
        let override_dir = data.path().join("custom-downloads");
        let dir = downloads_base_dir(
            lookup_from(&[(DOWNLOAD_DIR_ENV, override_dir.to_str().unwrap())]),
            data.path(),
        );
        assert_eq!(dir, override_dir);
        assert!(override_dir.is_dir(), "override dir is created on demand");
    }

    #[test]
    fn downloads_chain_lands_in_the_user_downloads_folder() {
        let data = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let dir = downloads_base_dir(
            lookup_from(&[(home_env_key(), home.path().to_str().unwrap())]),
            data.path(),
        );
        assert_eq!(dir, home.path().join("Downloads"));
        assert!(home.path().join("Downloads").is_dir());
    }

    #[test]
    fn downloads_chain_falls_back_to_home_when_downloads_is_blocked() {
        // <home>/Downloads exists as a file: create_dir_all fails, home wins.
        let data = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("Downloads"), b"occupied").unwrap();
        let dir = downloads_base_dir(
            lookup_from(&[(home_env_key(), home.path().to_str().unwrap())]),
            data.path(),
        );
        assert_eq!(dir, home.path());
    }

    #[test]
    fn downloads_chain_falls_back_to_the_data_dir_without_a_home() {
        let data = tempfile::tempdir().unwrap();
        let dir = downloads_base_dir(lookup_from(&[]), data.path());
        assert_eq!(dir, data.path().join("downloads"));
        assert!(data.path().join("downloads").is_dir());
    }

    #[test]
    fn home_reads_the_platform_variable() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[(home_env_key(), "/Users/tester")]);
        assert_eq!(local.home().unwrap(), "/Users/tester");
        let error = gateway(temp.path(), &[]).home().unwrap_err();
        assert!(error.contains("Home"), "clean failure: {error}");
    }

    #[test]
    fn capabilities_shape_matches_the_wire_contract() {
        let temp = tempfile::tempdir().unwrap();
        let caps = gateway(temp.path(), &[(LOCAL_SAVE_ENV, "1")]).capabilities();
        assert_eq!(caps["canSaveLocal"], Value::Bool(true));
        assert!(
            caps["downloadsDir"].is_string(),
            "saving reports its dir: {caps}"
        );

        let caps = gateway(temp.path(), &[(LOCAL_SAVE_ENV, "0")]).capabilities();
        assert_eq!(caps["canSaveLocal"], Value::Bool(false));
        assert_eq!(caps["downloadsDir"], Value::Null);
    }

    #[test]
    fn pane_roundtrip_lists_mkdir_renames_and_deletes() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[]);
        let root = temp.path().to_str().unwrap();

        std::fs::write(temp.path().join(".hidden"), b"dot").unwrap();
        local.mkdir(&join(temp.path(), "alpha")).unwrap();
        let entries = local.list(root).unwrap();
        let alpha = entries
            .iter()
            .find(|entry| entry.name == "alpha")
            .expect("alpha listed");
        assert_eq!(alpha.kind, "directory");
        assert_eq!(alpha.uri, join(temp.path(), "alpha"));
        assert!(
            entries.iter().any(|entry| entry.name == ".hidden"),
            "dotfiles are listed; the pane filters them"
        );

        let beta = join(temp.path(), "beta");
        local.rename(&join(temp.path(), "alpha"), &beta).unwrap();
        let entries = local.list(root).unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert!(names.contains(&"beta"));
        assert!(!names.contains(&"alpha"));

        local.delete(&beta, false).unwrap();
        let entries = local.list(root).unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec![".hidden"], "only the dotfile remains");

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path(), temp.path().join("self-link")).unwrap();
            let link = local
                .list(root)
                .unwrap()
                .into_iter()
                .find(|entry| entry.name == "self-link")
                .expect("link listed");
            assert_eq!(link.kind, "symlink");
        }
    }

    #[test]
    fn listing_caps_past_5000_entries_with_a_clean_error() {
        let temp = tempfile::tempdir().unwrap();
        for index in 0..=MAX_LIST_ENTRIES {
            std::fs::write(temp.path().join(format!("f{index:05}.txt")), b"").unwrap();
        }
        let error = gateway(temp.path(), &[])
            .list(temp.path().to_str().unwrap())
            .unwrap_err();
        assert!(error.contains("5000"), "cap named in the error: {error}");
    }

    #[test]
    #[cfg(unix)]
    fn recursive_delete_unlinks_a_symlinked_child_instead_of_following_it() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(outside.path().join("prized")).unwrap();
        std::fs::write(outside.path().join("prized/keep.txt"), b"survives").unwrap();

        let temp = tempfile::tempdir().unwrap();
        let tree = temp.path().join("tree");
        std::fs::create_dir_all(tree.join("sub")).unwrap();
        std::fs::write(tree.join("sub/a.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(outside.path().join("prized"), tree.join("sub/link")).unwrap();

        gateway(temp.path(), &[])
            .delete(tree.to_str().unwrap(), true)
            .unwrap();
        assert!(!tree.exists(), "the tree is gone");
        assert!(
            outside.path().join("prized/keep.txt").exists(),
            "the linked target survived"
        );

        std::os::unix::fs::symlink(outside.path().join("prized"), temp.path().join("top-link"))
            .unwrap();
        gateway(temp.path(), &[])
            .delete(temp.path().join("top-link").to_str().unwrap(), true)
            .unwrap();
        assert!(outside.path().join("prized").is_dir());
        assert!(!temp.path().join("top-link").exists());
    }

    #[test]
    fn paths_are_validated_before_the_os_sees_them() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[]);
        assert!(local.list("  ").is_err());
        assert!(local.mkdir("bad\0path").is_err());
        let long = "a".repeat(MAX_PATH_LEN + 1);
        assert!(local.mkdir(&long).is_err());
    }

    #[test]
    fn read_file_returns_requested_slices_and_caps_the_chunk() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[]);
        let path = temp.path().join("bytes.bin");
        let data: Vec<u8> = (0..16u8).collect();
        std::fs::write(&path, &data).unwrap();
        let path = path.to_str().unwrap();

        assert_eq!(local.read_file(path, 0, Some(4)).unwrap(), vec![0, 1, 2, 3]);
        assert_eq!(
            local.read_file(path, 12, None).unwrap(),
            vec![12, 13, 14, 15],
            "a read past the end stops at EOF",
        );

        let big = vec![7u8; LOCAL_READ_MAX_BYTES + 16];
        std::fs::write(path, &big).unwrap();
        let chunk = local.read_file(path, 0, None).unwrap();
        assert_eq!(chunk.len(), LOCAL_READ_MAX_BYTES, "default chunk is capped");
        assert_eq!(
            local.read_file(path, 0, Some(u64::MAX)).unwrap().len(),
            LOCAL_READ_MAX_BYTES,
            "an oversized request is capped too",
        );

        assert!(local.read_file("  ", 0, None).is_err());
        assert!(local
            .read_file(temp.path().to_str().unwrap(), 0, None)
            .is_err());
    }

    #[test]
    fn save_file_rejects_non_bare_names() {
        let temp = tempfile::tempdir().unwrap();
        let downloads = temp.path().join("dl");
        let local = gateway(
            temp.path(),
            &[(DOWNLOAD_DIR_ENV, downloads.to_str().unwrap())],
        );
        for bad in ["", "   ", "..", "a/b.txt", "a\\b.txt", "bad\0name"] {
            local.save_file(bad, "").unwrap_err();
        }
        assert!(
            !downloads.exists() || std::fs::read_dir(&downloads).unwrap().next().is_none(),
            "no file is written for a rejected name"
        );
        let written = local.save_file("note.txt", "").unwrap();
        assert!(downloads.join("note.txt").exists());
        assert_eq!(Path::new(&written), downloads.join("note.txt"));
    }

    #[test]
    fn save_file_caps_decoded_size_at_4_mib() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[]);
        let payload = vec![0u8; LOCAL_SAVE_MAX_BYTES];
        local
            .save_file("max.bin", &BASE64_STANDARD.encode(&payload))
            .expect("exactly the cap saves");
        let mut over = payload;
        over.push(1);
        let error = local
            .save_file("over.bin", &BASE64_STANDARD.encode(&over))
            .unwrap_err();
        assert!(error.contains("bytes"), "clean cap error: {error}");
    }

    #[test]
    fn save_file_uniquifies_collisions_like_browsers() {
        let temp = tempfile::tempdir().unwrap();
        let local = gateway(temp.path(), &[]);
        let first = local.save_file("report.txt", "").unwrap();
        let second = local.save_file("report.txt", "").unwrap();
        assert_ne!(first, second);
        assert!(second.ends_with("report (1).txt"), "stem (n).ext: {second}");
        let third = local.save_file("report.txt", "").unwrap();
        assert!(third.ends_with("report (2).txt"), "stem (n).ext: {third}");
    }

    #[test]
    fn roots_lists_existing_drives_as_directory_entries() {
        let local = gateway(Path::new("/tmp/roots"), &[]);
        let entries = local.roots();
        assert!(!entries.is_empty(), "at least one root exists");
        for entry in &entries {
            assert_eq!(entry.kind, "directory");
        }
        if cfg!(windows) {
            // Drive roots are "X:\"-shaped OS paths, sorted letters first.
            assert!(entries.iter().all(|entry| entry.uri.len() == 3));
            let letters: Vec<char> = entries
                .iter()
                .map(|entry| entry.uri.as_bytes()[0] as char)
                .collect();
            let mut sorted = letters.clone();
            sorted.sort();
            assert_eq!(letters, sorted, "drives sorted by letter");
        } else {
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].uri, "/");
            assert_eq!(entries[0].name, "/");
        }
    }
}
