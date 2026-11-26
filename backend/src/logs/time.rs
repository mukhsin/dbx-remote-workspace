// Timestamp parsing for the M4 log explorer, extracted from
// yxlongery/dbx-logviewer backend/src/search.rs parse_time_num (Apache-2.0)
// per docs/REQUIREMENTS.md section 7. Modified from original: the hardwired
// +28800 local offset is gone; an explicit suffix yields UTC epoch seconds
// while a bare timestamp stays naive, and the parser rejects trailing junk
// (PLAN_M4 contract decision 4). The lenient civil-date arithmetic is ported,
// so no chrono dependency is added. The log parser fills these values; until
// then the module is intentionally uncalled.
#![allow(dead_code)]

use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TimeSpace {
    Naive,
    Utc,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct TimeKey {
    pub space: TimeSpace,
    pub secs: i64,
}

// Cross-space comparison: ordering and equality use secs only. A naive bound
// compared with a suffix-bearing entry therefore compares numerically with the
// naive value read as UTC, so a typed bound still matches a Z-suffixed file;
// same-space comparisons stay exact. space is kept for display and for callers
// that need to tell the two apart.
impl PartialEq for TimeKey {
    fn eq(&self, other: &Self) -> bool {
        self.secs == other.secs
    }
}

impl Eq for TimeKey {}

impl PartialOrd for TimeKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for TimeKey {
    fn cmp(&self, other: &Self) -> Ordering {
        self.secs.cmp(&other.secs)
    }
}

pub(crate) fn parse_time(text: &str) -> Option<TimeKey> {
    let bytes = text.as_bytes();
    let year = parse_digits(bytes, 0, 4)?;
    if bytes.get(4) != Some(&b'-') {
        return None;
    }
    let month = parse_digits(bytes, 5, 2)?;
    if bytes.get(7) != Some(&b'-') {
        return None;
    }
    let day = parse_digits(bytes, 8, 2)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let mut pos = 10;
    let (hour, minute, second) =
        if bytes.get(pos) == Some(&b' ') || bytes.get(pos) == Some(&b'T') {
            pos += 1;
            let hour = parse_digits(bytes, pos, 2)?;
            if bytes.get(pos + 2) != Some(&b':') {
                return None;
            }
            let minute = parse_digits(bytes, pos + 3, 2)?;
            if bytes.get(pos + 5) != Some(&b':') {
                return None;
            }
            let second = parse_digits(bytes, pos + 6, 2)?;
            if hour > 23 || minute > 59 || second > 59 {
                return None;
            }
            pos += 8;
            if bytes.get(pos) == Some(&b'.') {
                pos += 1;
                let fraction_start = pos;
                while bytes.get(pos).is_some_and(|b| b.is_ascii_digit()) {
                    pos += 1;
                }
                if pos == fraction_start {
                    return None;
                }
            }
            (hour, minute, second)
        } else {
            (0, 0, 0)
        };

    let offset = if pos == bytes.len() {
        None
    } else {
        let (offset, next) = parse_offset(bytes, pos)?;
        pos = next;
        Some(offset)
    };
    if pos != bytes.len() {
        return None;
    }

    let civil = days_from_civil(year as i64, month as i64, day as i64) * 86_400
        + hour as i64 * 3_600
        + minute as i64 * 60
        + second as i64;
    Some(match offset {
        Some(offset) => TimeKey {
            space: TimeSpace::Utc,
            secs: civil - offset,
        },
        None => TimeKey {
            space: TimeSpace::Naive,
            secs: civil,
        },
    })
}

fn parse_digits(bytes: &[u8], start: usize, len: usize) -> Option<u32> {
    let end = start.checked_add(len)?;
    if end > bytes.len() {
        return None;
    }
    let mut value = 0u32;
    for &byte in &bytes[start..end] {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(byte - b'0');
    }
    Some(value)
}

// Suffix forms: Z, +hh:mm, -hh:mm, +hhmm, -hhmm. A bare +hh offset is rejected.
fn parse_offset(bytes: &[u8], pos: usize) -> Option<(i64, usize)> {
    match *bytes.get(pos)? {
        b'Z' => Some((0, pos + 1)),
        sign @ (b'+' | b'-') => {
            let hour = parse_digits(bytes, pos + 1, 2)?;
            let mut next = pos + 3;
            let minute = if bytes.get(next) == Some(&b':') {
                next += 1;
                let minute = parse_digits(bytes, next, 2)?;
                next += 2;
                minute
            } else if bytes.get(next).is_some_and(|b| b.is_ascii_digit()) {
                let minute = parse_digits(bytes, next, 2)?;
                next += 2;
                minute
            } else {
                return None;
            };
            if hour > 14 || minute > 59 {
                return None;
            }
            let seconds = i64::from(hour) * 3_600 + i64::from(minute) * 60;
            Some((if sign == b'-' { -seconds } else { seconds }, next))
        }
        _ => None,
    }
}

// Renders a TimeKey for the search wire payload (`ts`). A Utc key is shown
// as UTC civil time; a naive key round-trips what the file said.
pub(crate) fn format_time(key: TimeKey) -> String {
    let (year, month, day) = civil_from_days(key.secs.div_euclid(86_400));
    let rem = key.secs.rem_euclid(86_400);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

// Howard Hinnant's civil_from_days, the inverse of days_from_civil.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

// Howard Hinnant's days_from_civil, ported unchanged from the reference.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_date_only_and_datetime_as_naive() {
        let date = parse_time("2026-11-25").unwrap();
        assert_eq!(date.space, TimeSpace::Naive);
        assert_eq!(
            date.secs,
            parse_time("2026-11-25 00:00:00").unwrap().secs
        );
        assert_eq!(
            parse_time("2026-11-25 14:30:05").unwrap().secs,
            parse_time("2026-11-25T14:30:05").unwrap().secs
        );
        assert_eq!(
            parse_time("2026-11-25T14:30:05").unwrap().space,
            TimeSpace::Naive
        );
    }

    #[test]
    fn suffixes_convert_to_utc_epoch() {
        let civil = parse_time("2026-11-25T14:30:05").unwrap().secs;

        let utc = parse_time("2026-11-25T14:30:05Z").unwrap();
        assert_eq!(utc.space, TimeSpace::Utc);
        assert_eq!(utc.secs, civil);

        assert_eq!(
            parse_time("2026-11-25T14:30:05+07:00").unwrap().secs,
            civil - 7 * 3_600
        );
        assert_eq!(
            parse_time("2026-11-25T14:30:05+0700").unwrap().secs,
            civil - 7 * 3_600
        );
        assert_eq!(
            parse_time("2026-11-25T14:30:05-07:00").unwrap().secs,
            civil + 7 * 3_600
        );
        assert_eq!(
            parse_time("2026-11-25T14:30:05-0730").unwrap().secs,
            civil + 7 * 3_600 + 30 * 60
        );
    }

    #[test]
    fn fraction_is_ignored() {
        assert_eq!(
            parse_time("2026-11-25T14:30:05.123Z").unwrap().secs,
            parse_time("2026-11-25T14:30:05Z").unwrap().secs
        );
        assert_eq!(
            parse_time("2026-11-25 14:30:05.9").unwrap().secs,
            parse_time("2026-11-25 14:30:05").unwrap().secs
        );
    }

    #[test]
    fn rejects_trailing_junk_and_malformed_input() {
        for bad in [
            "",
            "not a time",
            "2026-11-25 14:30:05junk",
            "2026-11-25T14:30:05 Z",
            "2026-11-25T14:30",
            "2026-11-25T14:30:05.",
            "2026-13-01",
            "2026-11-32",
            "2026-11-25T24:00:00",
            "2026-11-25T14:60:00",
            "2026-11-25T14:30:60",
            "2026-11-25T14:30:05+15:00",
            "2026-11-25T14:30:05+07:60",
            "2026-11-25T14:30:05+07",
            "2026-11-25T14:30:05z",
        ] {
            assert_eq!(parse_time(bad), None, "{bad}");
        }
    }

    #[test]
    fn format_time_round_trips_a_parsed_timestamp() {
        assert_eq!(
            format_time(parse_time("2026-11-25 14:30:05").unwrap()),
            "2026-11-25 14:30:05"
        );
        assert_eq!(
            format_time(parse_time("1970-01-01").unwrap()),
            "1970-01-01 00:00:00"
        );
    }

    #[test]
    fn format_time_renders_a_utc_key_as_utc() {
        assert_eq!(
            format_time(parse_time("2026-11-25T14:30:05Z").unwrap()),
            "2026-11-25 14:30:05"
        );
        // 00:30 at +02:00 is 22:30 the day before in UTC.
        assert_eq!(
            format_time(parse_time("2026-01-01 00:30:00+02:00").unwrap()),
            "2025-12-31 22:30:00"
        );
    }

    #[test]
    fn cross_space_comparison_reads_naive_as_utc() {
        let naive = parse_time("2026-11-25 14:30:05").unwrap();
        let utc = parse_time("2026-11-25T14:30:05Z").unwrap();
        assert_eq!(naive.cmp(&utc), Ordering::Equal);
        assert_eq!(naive, utc);
        assert!(naive >= utc);
    }
}
