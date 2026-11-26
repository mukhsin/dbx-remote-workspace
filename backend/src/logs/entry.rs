// Entry-level log model for the M4 log explorer, extracted from
// yxlongery/dbx-logviewer backend/src/search.rs (Apache-2.0) per
// docs/REQUIREMENTS.md section 7. Modified from original: the reference
// filters raw lines and matches levels with case-insensitive substrings
// (search.rs L99); this model carries a structured level and the whole entry
// block, so filters run per entry (PLAN_M4 contract decisions 2 and 3). The
// log parser fills these values; until then the module is intentionally
// uncalled.
#![allow(dead_code)]

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Level {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
    Fatal,
}

const LEVELS: [Level; 6] = [
    Level::Trace,
    Level::Debug,
    Level::Info,
    Level::Warn,
    Level::Error,
    Level::Fatal,
];

impl Level {
    // Tokens split on non-alphanumeric boundaries, so "[ERROR]" is ERROR while
    // "ERR" and "ERRORS" are not.
    pub(crate) fn from_token(text: &str) -> Option<Level> {
        text.split(|c: char| !c.is_alphanumeric()).find_map(|token| {
            LEVELS
                .iter()
                .copied()
                .find(|level| token.eq_ignore_ascii_case(level.as_str()))
        })
    }

    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Level::Trace => "TRACE",
            Level::Debug => "DEBUG",
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
            Level::Fatal => "FATAL",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Entry {
    // 1-based line number of the entry's first line.
    pub no: usize,
    // Byte offset of that first line.
    pub offset: u64,
    // First line plus continuation lines, so keyword and regex match the whole
    // block.
    pub line_count: u32,
    pub level: Option<Level>,
    pub time: Option<crate::logs::time::TimeKey>,
    pub text: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_tokens_require_whole_words() {
        assert_eq!(Level::from_token("ERROR"), Some(Level::Error));
        assert_eq!(Level::from_token("error"), Some(Level::Error));
        assert_eq!(Level::from_token("[ERROR]"), Some(Level::Error));
        assert_eq!(
            Level::from_token("2026-11-25 14:00:00 ERROR logger"),
            Some(Level::Error)
        );
        assert_eq!(Level::from_token("ERR"), None);
        assert_eq!(Level::from_token("ERRORS"), None);
        assert_eq!(Level::from_token("WARNINGS"), None);
        assert_eq!(Level::from_token("INFO"), Some(Level::Info));
        assert_eq!(Level::from_token("TRACE"), Some(Level::Trace));
        assert_eq!(Level::from_token("DEBUG"), Some(Level::Debug));
        assert_eq!(Level::from_token("Warn"), Some(Level::Warn));
        assert_eq!(Level::from_token("FATAL"), Some(Level::Fatal));
        assert_eq!(Level::from_token("fatal: boom"), Some(Level::Fatal));
        assert_eq!(Level::from_token("no level here"), None);
    }

    #[test]
    fn level_order_follows_severity() {
        assert!(Level::Trace < Level::Debug);
        assert!(Level::Debug < Level::Info);
        assert!(Level::Info < Level::Warn);
        assert!(Level::Warn < Level::Error);
        assert!(Level::Error < Level::Fatal);
    }

    #[test]
    fn level_names_round_trip() {
        for level in LEVELS {
            assert_eq!(Level::from_token(level.as_str()), Some(level));
        }
    }
}
