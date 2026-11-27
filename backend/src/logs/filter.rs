// Entry-level filtering, pagination, and context windows for the M4 log
// explorer, extracted from yxlongery/dbx-logviewer backend/src/search.rs
// match_line and expand_context (Apache-2.0) per docs/REQUIREMENTS.md section
// 7. Modified from original: filters run on parsed entries instead of raw file
// lines, levels compare structurally, regex uses the regex crate, time uses
// the tz-aware parser, keyword and regex also match flattened JSON fields
// (FR-4.8), and context windows index the parsed entry list instead of
// re-reading the file (PLAN_M4 contract decisions 2, 3, 4, and 5). The
// logs/search orchestration calls this module later in M4; until then it is
// intentionally uncalled.
#![allow(dead_code)]

use std::collections::{BTreeSet, HashSet};

use regex::Regex;

use crate::logs::entry::{Entry, Level};
use crate::logs::time::TimeKey;
use crate::logs::MAX_CONTEXT;

// The reference falls back to a plain substring above this block size to keep
// pathological regexes from backtracking over huge multiline entries.
const OVERSIZED_BLOCK: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Join {
    And,
    Or,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Condition {
    Keyword(String),
    Regex(String),
    Level(Level),
    TimeFrom(TimeKey),
    TimeTo(TimeKey),
}

#[derive(Debug)]
pub(crate) struct FilterSet {
    pub join: Join,
    pub conditions: Vec<Condition>,
    // Parallel to conditions and built in the same compile pass: regexes are
    // compiled and keyword terms split here, so matching never recompiles.
    matchers: Vec<Matcher>,
}

#[derive(Debug)]
enum Matcher {
    Keyword(Vec<String>),
    Regex(Regex, String),
    Level(Level),
    TimeFrom(TimeKey),
    TimeTo(TimeKey),
}

impl FilterSet {
    pub(crate) fn compile(join: Join, conditions: Vec<Condition>) -> Result<FilterSet, String> {
        let mut matchers = Vec::with_capacity(conditions.len());
        for condition in &conditions {
            matchers.push(match condition {
                Condition::Keyword(keyword) => Matcher::Keyword(
                    // Terms lower once here so entry matching never re-lowers
                    // the needles; matches_term expects lowered input.
                    keyword
                        .split_whitespace()
                        .map(|term| term.to_lowercase())
                        .collect::<Vec<_>>(),
                ),
                Condition::Regex(pattern) => Matcher::Regex(
                    Regex::new(pattern)
                        .map_err(|error| format!("invalid regular expression: {error}"))?,
                    // The oversized-block fallback reuses matches_term, which
                    // is case-insensitive; keep the lowered pattern handy.
                    pattern.to_lowercase(),
                ),
                Condition::Level(level) => Matcher::Level(*level),
                Condition::TimeFrom(time) => Matcher::TimeFrom(*time),
                Condition::TimeTo(time) => Matcher::TimeTo(*time),
            });
        }
        Ok(FilterSet {
            join,
            conditions,
            matchers,
        })
    }

    // No conditions means no filtering, whichever join the client sent.
    pub(crate) fn matches(&self, entry: &Entry) -> bool {
        if self.matchers.is_empty() {
            return true;
        }
        match self.join {
            Join::And => self.matchers.iter().all(|matcher| matcher.matches(entry)),
            Join::Or => self.matchers.iter().any(|matcher| matcher.matches(entry)),
        }
    }
}

impl Matcher {
    fn matches(&self, entry: &Entry) -> bool {
        match self {
            Matcher::Keyword(terms) => terms.iter().all(|term| entry.matches_term(term.as_str())),
            Matcher::Regex(regex, lowered_pattern) => {
                if entry.text.len() > OVERSIZED_BLOCK {
                    entry.matches_term(lowered_pattern.as_str())
                } else {
                    entry.matches_regex(regex)
                }
            }
            Matcher::Level(level) => entry.level == Some(*level),
            Matcher::TimeFrom(from) => entry.time.is_some_and(|time| time >= *from),
            Matcher::TimeTo(to) => entry.time.is_some_and(|time| time <= *to),
        }
    }
}

// Page is 1-based and clamped to at least 1; page_size is clamped to
// 1..=MAX_PAGE_SIZE. Returns the half-open slice bounds, both clamped to total.
pub(crate) fn paginate(total: usize, page: usize, page_size: usize) -> (usize, usize) {
    let page_size = page_size.clamp(1, crate::logs::MAX_PAGE_SIZE);
    let start = page
        .max(1)
        .saturating_sub(1)
        .saturating_mul(page_size)
        .min(total);
    let end = start.saturating_add(page_size).min(total);
    (start, end)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ContextLine {
    pub entry_index: usize,
    pub is_match: bool,
}

// Window per hit index over the already-parsed entry list, so this is
// O(window) instead of a file re-read. Overlapping windows merge, output is
// ordered by entry index (line order), then reversed as a whole for newest
// first.
pub(crate) fn context_window(
    entries: &[Entry],
    hits: &[usize],
    context: usize,
    newest_first: bool,
) -> Vec<ContextLine> {
    if entries.is_empty() {
        return Vec::new();
    }
    let context = context.min(MAX_CONTEXT);
    let hit_set: HashSet<usize> = hits
        .iter()
        .copied()
        .filter(|&index| index < entries.len())
        .collect();
    let mut window = BTreeSet::new();
    for &hit in &hit_set {
        let low = hit.saturating_sub(context);
        let high = hit.saturating_add(context).min(entries.len() - 1);
        window.extend(low..=high);
    }
    let mut lines: Vec<ContextLine> = window
        .into_iter()
        .map(|entry_index| ContextLine {
            entry_index,
            is_match: hit_set.contains(&entry_index),
        })
        .collect();
    if newest_first {
        lines.reverse();
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logs::time::parse_time;

    fn entry(text: &str, level: Option<Level>, time: Option<&str>) -> Entry {
        Entry {
            no: 1,
            offset: 0,
            line_count: 1,
            level,
            time: time.map(|value| parse_time(value).expect("test timestamp")),
            text: text.to_string(),
            message: text.to_string(),
            fields: Vec::new(),
            payload: None,
        }
    }

    fn entries(count: usize) -> Vec<Entry> {
        (1..=count)
            .map(|no| Entry {
                no,
                offset: no as u64 * 10,
                line_count: 1,
                level: None,
                time: None,
                text: format!("line {no}"),
                message: format!("line {no}"),
                fields: Vec::new(),
                payload: None,
            })
            .collect()
    }

    fn indexes(lines: &[ContextLine]) -> Vec<usize> {
        lines.iter().map(|line| line.entry_index).collect()
    }

    #[test]
    fn keyword_requires_every_term_and_matches_case_insensitively() {
        let target = entry("ERROR aiban boom timeout", Some(Level::Error), None);

        let all =
            FilterSet::compile(Join::And, vec![Condition::Keyword("aiban boom".into())]).unwrap();
        assert!(all.matches(&target));

        let padded = FilterSet::compile(
            Join::And,
            vec![Condition::Keyword("  aiban   boom  ".into())],
        )
        .unwrap();
        assert!(padded.matches(&target));

        let missing =
            FilterSet::compile(Join::And, vec![Condition::Keyword("aiban other".into())]).unwrap();
        assert!(!missing.matches(&target));

        // Owner decision 2026-11-27: keyword search ignores case — logs mix
        // UPPER tokens with lower-case class names.
        let upper =
            FilterSet::compile(Join::And, vec![Condition::Keyword("AIBAN".into())]).unwrap();
        assert!(upper.matches(&target));
        let mixed = FilterSet::compile(Join::And, vec![Condition::Keyword("Boom".into())]).unwrap();
        assert!(mixed.matches(&target));
    }

    #[test]
    fn regex_matches_and_falls_back_for_oversized_blocks() {
        let target = entry("2026-11-25 ERROR big boom", None, None);
        let set =
            FilterSet::compile(Join::And, vec![Condition::Regex("ERR.*boom".into())]).unwrap();
        assert!(set.matches(&target));

        let lower_case = entry("error big boom", None, None);
        assert!(!set.matches(&lower_case));

        let oversized = entry(&format!("{}ERR", "x".repeat(100_001)), None, None);
        let fallback = FilterSet::compile(Join::And, vec![Condition::Regex("ERR".into())]).unwrap();
        assert!(fallback.matches(&oversized));

        let oversized_miss = entry(&"x".repeat(100_001), None, None);
        assert!(!fallback.matches(&oversized_miss));
    }

    #[test]
    fn invalid_regex_is_rejected() {
        let result = FilterSet::compile(Join::And, vec![Condition::Regex("a(".into())]);
        assert!(result.is_err());
    }

    #[test]
    fn keyword_and_regex_match_flattened_fields() {
        let mut target = entry("nothing relevant", Some(Level::Error), None);
        target.fields = vec![
            ("custInfo.name".into(), "Aiban".into()),
            ("custInfo.tags.0".into(), "priority".into()),
        ];

        let value =
            FilterSet::compile(Join::And, vec![Condition::Keyword("Aiban".into())]).unwrap();
        assert!(value.matches(&target));

        let key = FilterSet::compile(Join::And, vec![Condition::Keyword("custInfo.name".into())])
            .unwrap();
        assert!(key.matches(&target));

        let pair = FilterSet::compile(
            Join::And,
            vec![Condition::Keyword("custInfo.name=Aiban".into())],
        )
        .unwrap();
        assert!(pair.matches(&target));

        let regex =
            FilterSet::compile(Join::And, vec![Condition::Regex("^priority$".into())]).unwrap();
        assert!(regex.matches(&target));

        let miss =
            FilterSet::compile(Join::And, vec![Condition::Keyword("absent".into())]).unwrap();
        assert!(!miss.matches(&target));
    }

    #[test]
    fn level_matches_structurally() {
        let set = FilterSet::compile(Join::And, vec![Condition::Level(Level::Error)]).unwrap();
        assert!(set.matches(&entry("x", Some(Level::Error), None)));
        assert!(!set.matches(&entry("x", Some(Level::Warn), None)));
        assert!(!set.matches(&entry("ERROR only in text", None, None)));
    }

    #[test]
    fn and_or_combine_mixed_conditions() {
        let conditions = || {
            vec![
                Condition::Level(Level::Error),
                Condition::Keyword("ORA-".into()),
                Condition::TimeFrom(parse_time("2026-11-25 14:00:00").unwrap()),
            ]
        };
        let and = FilterSet::compile(Join::And, conditions()).unwrap();
        let or = FilterSet::compile(Join::Or, conditions()).unwrap();

        let hit = entry(
            "ORA-123 timeout",
            Some(Level::Error),
            Some("2026-11-25T14:30:00Z"),
        );
        assert!(and.matches(&hit));
        assert!(or.matches(&hit));

        let wrong_level = entry(
            "ORA-123 timeout",
            Some(Level::Warn),
            Some("2026-11-25T14:30:00Z"),
        );
        assert!(!and.matches(&wrong_level));
        assert!(or.matches(&wrong_level));

        let out_of_range = entry(
            "ORA-123 timeout",
            Some(Level::Error),
            Some("2026-11-25T13:00:00Z"),
        );
        assert!(!and.matches(&out_of_range));
        assert!(or.matches(&out_of_range));
    }

    #[test]
    fn empty_filter_set_matches_everything() {
        let target = entry("x", None, None);
        assert!(FilterSet::compile(Join::And, vec![])
            .unwrap()
            .matches(&target));
        assert!(FilterSet::compile(Join::Or, vec![])
            .unwrap()
            .matches(&target));
    }

    #[test]
    fn time_range_accepts_naive_and_offset_bounds() {
        let target = entry("x", None, Some("2026-11-25T14:30:00Z"));
        let range = |from: &str, to: &str| {
            FilterSet::compile(
                Join::And,
                vec![
                    Condition::TimeFrom(parse_time(from).unwrap()),
                    Condition::TimeTo(parse_time(to).unwrap()),
                ],
            )
            .unwrap()
        };

        assert!(range("2026-11-25 14:00:00", "2026-11-25 15:00:00").matches(&target));
        assert!(range("2026-11-25T14:00:00Z", "2026-11-25T15:00:00Z").matches(&target));
        assert!(range("2026-11-25T21:00:00+07:00", "2026-11-25T22:00:00+07:00").matches(&target));
        assert!(range("2026-11-25T21:00:00+0700", "2026-11-25T22:00:00+0700").matches(&target));
        assert!(range("2026-11-25", "2026-11-26").matches(&target));
        assert!(range("2026-11-25T14:29:59.999Z", "2026-11-25T14:30:00.500Z").matches(&target));
        assert!(!range("2026-11-25 15:00:00", "2026-11-25 16:00:00").matches(&target));
    }

    #[test]
    fn entry_without_time_never_matches_time_conditions() {
        let set = FilterSet::compile(
            Join::And,
            vec![Condition::TimeFrom(parse_time("2026-01-01").unwrap())],
        )
        .unwrap();
        assert!(!set.matches(&entry("x", None, None)));
    }

    #[test]
    fn paginate_clamps_page_and_page_size() {
        assert_eq!(paginate(10, 0, 100), (0, 10));
        assert_eq!(paginate(10, 1, 100), (0, 10));
        assert_eq!(paginate(10, 2, 100), (10, 10));
        assert_eq!(paginate(10, 3, 4), (8, 10));
        assert_eq!(paginate(1000, 1, 1000), (0, 500));
        assert_eq!(paginate(10, 1, 0), (0, 1));
        assert_eq!(paginate(0, 1, 100), (0, 0));
    }

    #[test]
    fn context_window_orders_ascending_with_match_flags() {
        let entries = entries(10);
        let lines = context_window(&entries, &[4], 2, false);
        assert_eq!(indexes(&lines), vec![2, 3, 4, 5, 6]);
        let hits: Vec<usize> = lines
            .iter()
            .filter(|line| line.is_match)
            .map(|line| line.entry_index)
            .collect();
        assert_eq!(hits, vec![4]);
    }

    #[test]
    fn context_window_reverses_as_a_whole_when_newest_first() {
        let entries = entries(10);
        let lines = context_window(&entries, &[4], 2, true);
        assert_eq!(indexes(&lines), vec![6, 5, 4, 3, 2]);
    }

    #[test]
    fn context_window_merges_overlapping_hits() {
        let entries = entries(10);
        let lines = context_window(&entries, &[4, 6], 2, false);
        assert_eq!(indexes(&lines), vec![2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(lines.iter().filter(|line| line.is_match).count(), 2);
    }

    #[test]
    fn context_window_clamps_at_max_and_file_edges() {
        let entries = entries(40);

        let top = context_window(&entries, &[0], 100, false);
        assert_eq!(top.len(), 21);
        assert_eq!(top.first().unwrap().entry_index, 0);
        assert_eq!(top.last().unwrap().entry_index, 20);

        let bottom = context_window(&entries, &[39], 100, false);
        assert_eq!(bottom.len(), 21);
        assert_eq!(bottom.first().unwrap().entry_index, 19);
        assert_eq!(bottom.last().unwrap().entry_index, 39);
    }

    #[test]
    fn context_window_ignores_out_of_range_hits() {
        let entries = entries(3);
        assert!(context_window(&entries, &[99], 2, false).is_empty());
    }
}
