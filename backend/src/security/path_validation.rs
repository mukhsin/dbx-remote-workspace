// Licensed under the Apache License, Version 2.0 (the "License"); you may
// not use this file except in compliance with the License. You may obtain a
// copy of the License at http://www.apache.org/licenses/LICENSE-2.0.
//
// Extracted from jinpy666/dbx-logviewer backend/src/path.rs (Apache-2.0).
// Modified from original: the multi-root log_dir model (parse_roots,
// root_name, session-bound safe_join with local canonicalize) is reshaped
// into a single SFTP absolute-path normalizer — remote paths are always
// absolute, so the containment judgment collapses to guard + normalization.
// `remote_join_ok` is ported unchanged. `is_log_name` stays out (M4 scope).

/// Containment predicate over two already-canonical remote paths: `canon`
/// must equal `base_canon` or live inside it. `/` as base means the whole
/// tree (every absolute path is inside). Ported unchanged from the
/// reference; the prefix-miss case (`/logs2` vs `/logs`) is why callers pass
/// canonical paths only, never concatenations.
pub fn remote_join_ok(base_canon: &str, canon: &str) -> bool {
    if base_canon == "/" {
        return canon.starts_with('/');
    }
    canon == base_canon || canon.starts_with(&format!("{base_canon}/"))
}

/// Validates and normalizes one remote SFTP path at the RPC boundary.
///
/// Guards (ported from the reference's `safe_join` traversal defense, now
/// without the local filesystem):
///
/// - empty or blank input is rejected,
/// - backslash is rejected: remote paths are POSIX and a backslash here is
///   a Windows-style injection attempt, not a separator,
/// - any `..` substring is rejected — deliberately conservative (it also
///   rejects the odd file name `a..b`), matching the reference's guard,
/// - the path must be absolute: SFTP has no working directory to resolve
///   relative paths against.
///
/// Normalization collapses consecutive slashes and strips trailing ones
/// (`//var//log//` becomes `/var/log`); `/` stays the root. Returns the
/// normalized path or a user-facing reason; errors map to RPC errors at the
/// dispatch boundary, never here.
pub fn normalize_remote_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Path must not be empty".to_string());
    }
    if trimmed.contains('\\') {
        return Err("Path must not contain a backslash; remote paths use '/'".to_string());
    }
    if trimmed.contains("..") {
        return Err("Path must not contain '..'".to_string());
    }
    if !trimmed.starts_with('/') {
        return Err("Path must be absolute (start with '/')".to_string());
    }
    let collapsed: String = trimmed
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    if collapsed.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{collapsed}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ported from dbx-logviewer path.rs tests (Apache-2.0), adapted to the
    // single-root normalizer shape.

    #[test]
    fn normalize_blocks_traversal() {
        // Traversal in every shape the reference guarded.
        assert!(normalize_remote_path("/../etc/passwd").is_err());
        assert!(normalize_remote_path("/logs/../etc/passwd").is_err());
        assert!(normalize_remote_path("a/../../evil").is_err());
        // Prefix-spoof shape stays rejected too: `..` as a name fragment.
        assert!(normalize_remote_path("/logs../evil.log").is_err());
    }

    #[test]
    fn normalize_blocks_backslash_empty_and_relative() {
        // Backslash is injection, not a separator.
        assert!(normalize_remote_path("/sub\\dir.log").is_err());
        assert!(normalize_remote_path("\\etc\\passwd").is_err());
        // Blank inputs never normalize.
        assert!(normalize_remote_path("").is_err());
        assert!(normalize_remote_path("   ").is_err());
        // SFTP has no working directory: relative paths are rejected.
        assert!(normalize_remote_path("etc/passwd").is_err());
        assert!(normalize_remote_path("./relative").is_err());
    }

    #[test]
    fn normalize_accepts_absolute_paths() {
        assert_eq!(normalize_remote_path("/tmp/e2e-m2").unwrap(), "/tmp/e2e-m2");
        assert_eq!(normalize_remote_path("/a/b/c").unwrap(), "/a/b/c");
        assert_eq!(normalize_remote_path("/").unwrap(), "/");
    }

    #[test]
    fn normalize_collapses_slashes_and_trailing_slash() {
        // Duplicate slashes never reach the SFTP layer; "///" is the root.
        assert_eq!(normalize_remote_path("///").unwrap(), "/");
        assert_eq!(normalize_remote_path("/var/log/").unwrap(), "/var/log");
        assert_eq!(normalize_remote_path("//var//log//").unwrap(), "/var/log");
        // Trailing whitespace is input noise, trimmed before the guards.
        assert_eq!(normalize_remote_path("/var/log  ").unwrap(), "/var/log");
    }

    // 远端路径拼接判定: root-inside passes, prefix spoof and outside fail.
    #[test]
    fn remote_join_ok_guards_root() {
        assert!(remote_join_ok("/logs", "/logs/app/a.log"));
        assert!(remote_join_ok("/logs", "/logs"));
        assert!(!remote_join_ok("/logs", "/logs2/evil.log")); // prefix spoof
        assert!(!remote_join_ok("/logs", "/etc/passwd"));
    }

    #[test]
    fn remote_join_ok_slash_root_is_the_whole_tree() {
        assert!(remote_join_ok("/", "/etc/passwd"));
        assert!(!remote_join_ok("/", "etc/passwd"));
    }
}
