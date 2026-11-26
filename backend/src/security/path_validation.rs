// Licensed under the Apache License, Version 2.0 (the "License"); you may
// not use this file except in compliance with the License. You may obtain a
// copy of the License at http://www.apache.org/licenses/LICENSE-2.0.
//
// Extracted from jinpy666/dbx-logviewer backend/src/path.rs (Apache-2.0).
// Modified from original: the multi-root log_dir model (parse_roots,
// root_name, session-bound safe_join with local canonicalize) is reshaped
// into a single SFTP absolute-path normalizer — remote paths are always
// absolute, so the containment judgment collapses to guard + normalization.
// The reference's `remote_join_ok` containment predicate is deliberately
// not carried over: no M2 call site resolves a path against a base (the
// normalizer plus the operation-level root guards own that safety).
// `is_log_name` stays out (M4 scope).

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
    // POSIX forbids NUL in a file name, and on the latin-1 raw lane a wire
    // `%00` unescapes to one, so the guard runs on the unescaped path too.
    if trimmed.contains('\0') {
        return Err("Path must not contain null bytes".to_string());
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

    /// S28 (c): the three traversal spellings on the shared validator. Both
    /// lanes (sftp/* and logs/*) funnel through this one function — the logs
    /// boundary is main.rs::log_file, the sftp boundaries call it directly —
    /// so one set of verdicts covers both. `..` and backslash are rejected;
    /// the percent-encoded spelling passes BY DESIGN and stays confined: on
    /// the `auto` name-encoding lane a wire `%XX` is the file's literal name
    /// (sftp_name::has_wire_lane never unescapes for auto), so `%2e%2e` is
    /// just an odd directory name under the session root, never traversal.
    #[test]
    fn normalize_verdicts_for_the_three_traversal_spellings() {
        // Spelling 1: plain dot-dot, wherever it hides in the path.
        assert!(normalize_remote_path("/tmp/e2e-m5/s28/../victim.txt").is_err());
        assert!(normalize_remote_path("/..victim").is_err());
        // Spelling 2: backslash is Windows-style injection, not a separator.
        assert!(normalize_remote_path("/tmp/e2e-m5\\..\\victim.txt").is_err());
        assert!(normalize_remote_path("/tmp/e2e-m5/%2e%2e\\..\\victim").is_err());
        // Spelling 3: percent-encoded dot-dot survives as a literal name.
        assert_eq!(
            normalize_remote_path("/tmp/e2e-m5/s28/%2e%2e/victim.txt").unwrap(),
            "/tmp/e2e-m5/s28/%2e%2e/victim.txt"
        );
        assert_eq!(normalize_remote_path("/tmp/%2E%2E").unwrap(), "/tmp/%2E%2E");
        // A literal NUL in the RPC string is refused at the boundary; the
        // latin-1 lane additionally catches `%00` after unescaping (see
        // operations.rs latin1_path_bytes).
        assert!(normalize_remote_path("/tmp/\u{0000}").is_err());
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
}
