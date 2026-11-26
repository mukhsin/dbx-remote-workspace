// Log-name policy for the M4 log explorer, extracted from
// yxlongery/dbx-logviewer backend/src/path.rs + backend/src/main.rs
// (Apache-2.0) per docs/REQUIREMENTS.md section 7. Modified from original:
// only is_log_name and ALLOWED_EXTS are kept, because this plugin resolves
// logs by absolute remote path (PLAN_M4 contract decision 1) and the
// reference's safe_join log-root model has no counterpart here; tests are
// adapted to the new crate path.
//
// is_log_name is called by the logs/* RPC surface added later in M4; until
// then it is intentionally uncalled.
#![allow(dead_code)]

// A log name is one whose final non-numeric extension is log or out, so
// rotated names like audit.log.1 still match; compressed .gz does not
// (contents are unreadable here).
pub(crate) const ALLOWED_EXTS: [&str; 2] = ["log", "out"];

pub(crate) fn is_log_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let base = match lower.rsplit_once('.') {
        Some((stem, tail)) if !tail.is_empty() && tail.bytes().all(|c| c.is_ascii_digit()) => stem,
        _ => lower.as_str(),
    };
    base.rsplit('.')
        .next()
        .map(|e| ALLOWED_EXTS.contains(&e))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Rotation recognition: audit.log.1 still counts; .gz and unrelated
    // extensions do not.
    #[test]
    fn is_log_name_covers_rotated() {
        assert!(is_log_name("audit.log"));
        assert!(is_log_name("audit.log.1"));
        assert!(is_log_name("APP.OUT.2"));
        assert!(!is_log_name("audit.log.1.gz"));
        assert!(!is_log_name("note.txt"));
        assert!(!is_log_name("nolog"));
    }
}
