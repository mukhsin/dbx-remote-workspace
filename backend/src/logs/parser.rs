// Log parsing for the M4 log explorer. Fresh work: neither reference repo
// parses structured log formats (docs/AUDIT.md records a zero-parsing
// pipeline), so this module has no ancestor; it implements
// docs/REQUIREMENTS.md FR-4.8, FR-4.13, FR-4.14, FR-4.15, and FR-4.17.
// Entries carry byte offsets and line numbers so search can index the parsed
// list instead of re-reading the file (PLAN_M4 U2 and U5).
#![allow(dead_code)]

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::logs::entry::{Entry, Level};
use crate::logs::payload;
use crate::logs::time::{parse_time, TimeKey};

const LOG4J_PATTERN: &str = concat!(
    r"^(?P<timestamp>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3})\s+",
    r"(?P<level>(?i:TRACE|DEBUG|INFO|WARN|ERROR|FATAL))",
    r"(?:\s+(?P<logger>[^\s(]\S*))?",
    r"(?:\s+\((?P<location>[^)]*)\))?",
    r"\s+-\s+(?P<message>.*)$"
);

const TIMESTAMP_KEYS: [&str; 5] = ["timestamp", "time", "@timestamp", "ts", "date"];
const LEVEL_KEYS: [&str; 3] = ["level", "severity", "lvl"];
const MESSAGE_KEYS: [&str; 2] = ["message", "msg"];

const SAMPLE_BYTES: usize = 64 * 1024;
const SAMPLE_LINES: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParserKind {
    Log4j,
    JsonLines,
    PlainText,
    Custom,
}

impl ParserKind {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            ParserKind::Log4j => "log4j",
            ParserKind::JsonLines => "json",
            ParserKind::PlainText => "plain",
            ParserKind::Custom => "custom",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct CustomParser {
    pattern: String,
    regex: Regex,
}

impl CustomParser {
    pub(crate) fn new(pattern: &str) -> Result<Self, String> {
        let regex =
            Regex::new(pattern).map_err(|error| format!("invalid regular expression: {error}"))?;
        if !regex
            .capture_names()
            .flatten()
            .any(|name| name == "timestamp")
        {
            return Err("custom parser pattern requires a named 'timestamp' group".to_string());
        }
        Ok(Self {
            pattern: pattern.to_string(),
            regex,
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) enum Parser {
    Log4j,
    JsonLines,
    PlainText,
    Custom(CustomParser),
}

impl Parser {
    pub(crate) fn kind(&self) -> ParserKind {
        match self {
            Parser::Log4j => ParserKind::Log4j,
            Parser::JsonLines => ParserKind::JsonLines,
            Parser::PlainText => ParserKind::PlainText,
            Parser::Custom(_) => ParserKind::Custom,
        }
    }

    pub(crate) fn parse(&self, text: &str, base: ParseBase) -> Vec<Entry> {
        match self {
            Parser::Log4j => parse_log4j(text, base),
            Parser::JsonLines => parse_json_lines(text, base),
            Parser::PlainText => parse_plain(text, base),
            Parser::Custom(custom) => parse_custom(custom, text, base),
        }
    }

    fn starts_entry(&self, line: &str) -> bool {
        match self {
            Parser::Log4j => log4j_regex().is_match(line),
            Parser::JsonLines => json_object(line).is_some(),
            Parser::PlainText => true,
            Parser::Custom(custom) => custom_matches(custom, line),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ParseBase {
    pub offset: u64,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct Detection {
    pub parser: Parser,
    pub ratio: f32,
}

// The 0.05 threshold is deliberately low. The office Log4j samples are 79
// percent continuation lines, so a line-ratio threshold such as 0.5 would
// reject the exact format this parser targets (FR-4.13, REQUIREMENTS section
// 4). Requiring two matching lines keeps one timestamp-looking line from
// winning. Ties resolve Log4j, JsonLines, then Custom.
pub(crate) fn detect(sample: &str, custom: Option<&CustomParser>) -> Detection {
    let lines = sample_lines(sample);
    if lines.is_empty() {
        return Detection {
            parser: Parser::PlainText,
            ratio: 0.0,
        };
    }

    let mut best: Option<(Parser, usize, f32)> = None;
    let mut consider = |parser: Parser, matches: usize| {
        let ratio = matches as f32 / lines.len() as f32;
        if best
            .as_ref()
            .is_none_or(|(_, _, best_ratio)| ratio > *best_ratio)
        {
            best = Some((parser, matches, ratio));
        }
    };

    consider(
        Parser::Log4j,
        lines
            .iter()
            .filter(|line| log4j_regex().is_match(line))
            .count(),
    );
    consider(
        Parser::JsonLines,
        lines
            .iter()
            .filter(|line| json_object(line).is_some())
            .count(),
    );
    if let Some(custom) = custom {
        consider(
            Parser::Custom(custom.clone()),
            lines
                .iter()
                .filter(|line| custom_matches(custom, line))
                .count(),
        );
    }

    match best {
        Some((parser, matches, ratio)) if matches >= 2 && ratio >= 0.05 => {
            Detection { parser, ratio }
        }
        _ => Detection {
            parser: Parser::PlainText,
            ratio: 0.0,
        },
    }
}

fn log4j_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(LOG4J_PATTERN).expect("static log4j pattern"))
}

fn custom_matches(custom: &CustomParser, line: &str) -> bool {
    custom.regex.captures(line).is_some_and(|captures| {
        captures
            .name("timestamp")
            .is_some_and(|matched| !matched.as_str().is_empty())
    })
}

fn json_object(line: &str) -> Option<Value> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(value) if value.is_object() => Some(value),
        _ => None,
    }
}

fn sample_lines(sample: &str) -> Vec<&str> {
    let mut end = sample.len().min(SAMPLE_BYTES);
    while !sample.is_char_boundary(end) {
        end -= 1;
    }
    let truncated = &sample[..end];
    let mut lines = Vec::new();
    for line in truncated.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        lines.push(line);
        if lines.len() == SAMPLE_LINES {
            break;
        }
    }
    // A byte cap that lands mid-line leaves a partial last line; drop it so it
    // cannot skew the ratio either way.
    if end < sample.len() && !truncated.ends_with('\n') {
        lines.pop();
    }
    lines
}

struct Line<'a> {
    content: &'a str,
    offset: usize,
}

fn lines(text: &str) -> Vec<Line<'_>> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut offset = 0;
    for segment in text.split_inclusive('\n') {
        let content = segment.strip_suffix('\n').unwrap_or(segment);
        let content = content.strip_suffix('\r').unwrap_or(content);
        lines.push(Line { content, offset });
        offset += segment.len();
    }
    lines
}

struct Builder {
    no: usize,
    offset: u64,
    text: String,
    line_count: u32,
    time: Option<TimeKey>,
    level: Option<Level>,
    format_message: String,
    message_block: String,
    fields: Vec<(String, String)>,
}

impl Builder {
    fn new(
        index: usize,
        base: ParseBase,
        line: &Line<'_>,
        time: Option<TimeKey>,
        level: Option<Level>,
        message: String,
    ) -> Self {
        Self {
            no: base.line + index,
            offset: base.offset + line.offset as u64,
            text: line.content.to_string(),
            line_count: 1,
            time,
            level,
            format_message: message.clone(),
            message_block: message,
            fields: Vec::new(),
        }
    }

    fn raw(index: usize, base: ParseBase, line: &Line<'_>) -> Self {
        Self {
            no: base.line + index,
            offset: base.offset + line.offset as u64,
            text: line.content.to_string(),
            line_count: 1,
            time: None,
            level: None,
            format_message: String::new(),
            message_block: line.content.to_string(),
            fields: Vec::new(),
        }
    }

    fn push_continuation(&mut self, content: &str) {
        self.text.push('\n');
        self.text.push_str(content);
        self.line_count += 1;
        self.message_block.push('\n');
        self.message_block.push_str(content);
    }

    fn finish(self) -> Entry {
        let mut message = self.format_message;
        let mut payload = None;
        if let Some((prefix, found)) = payload::extract(&self.message_block) {
            if !prefix.is_empty() {
                message = prefix;
            }
            payload = Some(found);
        }
        Entry {
            no: self.no,
            offset: self.offset,
            line_count: self.line_count,
            level: self.level,
            time: self.time,
            text: self.text,
            message,
            fields: self.fields,
            payload,
        }
    }

    fn finish_raw(self) -> Entry {
        let message = self.text.clone();
        Entry {
            no: self.no,
            offset: self.offset,
            line_count: self.line_count,
            level: None,
            time: None,
            text: self.text,
            message,
            fields: Vec::new(),
            payload: None,
        }
    }
}

fn parse_log4j(text: &str, base: ParseBase) -> Vec<Entry> {
    let regex = log4j_regex();
    let mut entries = Vec::new();
    let mut current: Option<Builder> = None;
    let mut leading: Option<Builder> = None;

    for (index, line) in lines(text).into_iter().enumerate() {
        if let Some(captures) = regex.captures(line.content) {
            if let Some(builder) = current.take() {
                entries.push(builder.finish());
            }
            if let Some(builder) = leading.take() {
                entries.push(builder.finish_raw());
            }
            let time = captures
                .name("timestamp")
                .and_then(|matched| parse_log4j_time(matched.as_str()));
            let level = captures
                .name("level")
                .and_then(|matched| Level::from_token(matched.as_str()));
            let message = captures
                .name("message")
                .map_or_else(String::new, |matched| matched.as_str().to_string());
            current = Some(Builder::new(index, base, &line, time, level, message));
        } else if let Some(builder) = current.as_mut() {
            builder.push_continuation(line.content);
        } else if let Some(builder) = leading.as_mut() {
            builder.push_continuation(line.content);
        } else {
            leading = Some(Builder::raw(index, base, &line));
        }
    }
    if let Some(builder) = current {
        entries.push(builder.finish());
    }
    if let Some(builder) = leading {
        entries.push(builder.finish_raw());
    }
    entries
}

fn parse_json_lines(text: &str, base: ParseBase) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut current: Option<Builder> = None;
    let mut leading: Option<Builder> = None;

    for (index, line) in lines(text).into_iter().enumerate() {
        if let Some(object) = json_object(line.content) {
            if let Some(builder) = current.take() {
                entries.push(builder.finish());
            }
            if let Some(builder) = leading.take() {
                entries.push(builder.finish_raw());
            }
            let map = object.as_object().expect("json_object returns objects");
            let mut fields = Vec::new();
            flatten("", &object, &mut fields);
            let time = field_value(map, &TIMESTAMP_KEYS)
                .and_then(|value| value.as_str())
                .and_then(parse_time);
            let level = field_value(map, &LEVEL_KEYS)
                .and_then(|value| value.as_str())
                .and_then(Level::from_token);
            let message = match field_value(map, &MESSAGE_KEYS) {
                Some(Value::String(text)) => text.clone(),
                Some(value) => value.to_string(),
                None => object.to_string(),
            };
            let mut builder = Builder::new(index, base, &line, time, level, message);
            builder.fields = fields;
            current = Some(builder);
        } else if let Some(builder) = current.as_mut() {
            builder.push_continuation(line.content);
        } else if let Some(builder) = leading.as_mut() {
            builder.push_continuation(line.content);
        } else {
            leading = Some(Builder::raw(index, base, &line));
        }
    }
    if let Some(builder) = current {
        entries.push(builder.finish());
    }
    if let Some(builder) = leading {
        entries.push(builder.finish_raw());
    }
    entries
}

fn parse_custom(custom: &CustomParser, text: &str, base: ParseBase) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut current: Option<Builder> = None;
    let mut leading: Option<Builder> = None;

    for (index, line) in lines(text).into_iter().enumerate() {
        let captures = custom.regex.captures(line.content).filter(|captures| {
            captures
                .name("timestamp")
                .is_some_and(|matched| !matched.as_str().is_empty())
        });
        if let Some(captures) = captures {
            if let Some(builder) = current.take() {
                entries.push(builder.finish());
            }
            if let Some(builder) = leading.take() {
                entries.push(builder.finish_raw());
            }
            let time = captures
                .name("timestamp")
                .and_then(|matched| parse_time(matched.as_str()));
            let level = captures
                .name("level")
                .and_then(|matched| Level::from_token(matched.as_str()));
            let message = captures.name("message").map_or_else(
                || line.content.to_string(),
                |matched| matched.as_str().to_string(),
            );
            let fields = custom_fields(custom, &captures);
            let mut builder = Builder::new(index, base, &line, time, level, message);
            builder.fields = fields;
            current = Some(builder);
        } else if let Some(builder) = current.as_mut() {
            builder.push_continuation(line.content);
        } else if let Some(builder) = leading.as_mut() {
            builder.push_continuation(line.content);
        } else {
            leading = Some(Builder::raw(index, base, &line));
        }
    }
    if let Some(builder) = current {
        entries.push(builder.finish());
    }
    if let Some(builder) = leading {
        entries.push(builder.finish_raw());
    }
    entries
}

fn parse_plain(text: &str, base: ParseBase) -> Vec<Entry> {
    lines(text)
        .into_iter()
        .enumerate()
        .map(|(index, line)| {
            let mut message = line.content.to_string();
            let mut payload = None;
            if let Some((prefix, found)) = payload::extract(&message) {
                if !prefix.is_empty() {
                    message = prefix;
                }
                payload = Some(found);
            }
            Entry {
                no: base.line + index,
                offset: base.offset + line.offset as u64,
                line_count: 1,
                level: None,
                time: None,
                text: line.content.to_string(),
                message,
                fields: Vec::new(),
                payload,
            }
        })
        .collect()
}

fn parse_log4j_time(timestamp: &str) -> Option<TimeKey> {
    // Log4j writes a comma fraction; parse_time expects the dot form.
    parse_time(&timestamp.replacen(',', ".", 1))
}

fn field_value<'a>(object: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    for name in names {
        if let Some(value) = object.get(*name) {
            return Some(value);
        }
    }
    object.iter().find_map(|(key, value)| {
        let lower = key.to_ascii_lowercase();
        names.contains(&lower.as_str()).then_some(value)
    })
}

fn flatten(prefix: &str, value: &Value, out: &mut Vec<(String, String)>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let path = if prefix.is_empty() {
                    key.clone()
                } else {
                    format!("{prefix}.{key}")
                };
                flatten(&path, child, out);
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter().enumerate() {
                let path = if prefix.is_empty() {
                    index.to_string()
                } else {
                    format!("{prefix}.{index}")
                };
                flatten(&path, child, out);
            }
        }
        Value::String(text) => out.push((prefix.to_string(), text.clone())),
        other => out.push((prefix.to_string(), other.to_string())),
    }
}

fn custom_fields(custom: &CustomParser, captures: &regex::Captures<'_>) -> Vec<(String, String)> {
    let mut fields = Vec::new();
    for name in custom.regex.capture_names().flatten() {
        if let Some(matched) = captures.name(name) {
            fields.push((name.to_string(), matched.as_str().to_string()));
        }
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOG4J: &str = concat!(
        "2026-11-20 15:05:13,147 ERROR com.ebworx.project.host.logic.FDSFraudCheckHostLogic (Logger.java:-1) - [FDSFraudCheck] not found.\n",
        "com.ebworx.hostintegration.service.exception.AdapterException: [FDSFraudCheck] not found.\n",
        "\tat com.ebworx.hostintegration.adapters.base.HostAdapterPool.borrowHostAdapter(HostAdapterPool.java:156) ~[ebworx-hostservice.jar:?]\n",
        "2026-11-20 15:05:13,155 INFO com.ebworx.project.host.logic.FDSFraudCheckHostLogic (Logger.java:-1) - exception encountered = 4\n",
        "2026-11-20 15:05:13,156 WARN com.ebworx.project.host.logic.FDSFraudCheckHostLogic (Logger.java:-1) - exception encountered = null\n",
        "2026-11-20 15:05:32,753 ERROR com.ebworx.project.host.logic.FDSFraudCheckHostLogic (Logger.java:-1) - transact:: toHostVO Hit Exception\n",
        "2026-11-20 15:05:32,754 DEBUG com.ebworx.project.host.logic.FDSFraudCheckHostLogic (Logger.java:-1) - done"
    );

    const JSON_LINES: &str = concat!(
        r#"{"timestamp":"2026-11-20T15:05:13.147Z","level":"ERROR","message":"boom","custInfo":{"name":"Aiban","tags":["x","y"]},"count":3}"#,
        "\n",
        r#"{"timestamp":"2026-11-20T15:05:14.000Z","level":"INFO","msg":"ok","nested":{"deep":{"value":"v"}}}"#,
        "\n"
    );

    const CUSTOM: &str = concat!(
        "2026-11-20 15:05:13 [ERROR] first\n",
        "2026-11-20 15:05:14 [INFO] second"
    );

    const CUSTOM_PATTERN: &str = r"^(?P<timestamp>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[(?P<level>[A-Z]+)\] (?P<message>.*)$";

    fn base() -> ParseBase {
        ParseBase { offset: 0, line: 1 }
    }

    fn log4j_line(message: &str) -> String {
        format!(
            "2026-11-20 15:05:13,147 INFO com.ebworx.project.host.logic.Foo (Foo.java:10) - {message}"
        )
    }

    fn field<'a>(entry: &'a Entry, key: &str) -> Option<&'a str> {
        entry
            .fields
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn log4j_fixture_groups_continuations_and_tracks_offsets() {
        let entries = Parser::Log4j.parse(LOG4J, base());
        assert_eq!(entries.len(), 5);
        assert_eq!(
            entries.iter().map(|entry| entry.no).collect::<Vec<_>>(),
            vec![1, 4, 5, 6, 7]
        );
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.line_count)
                .collect::<Vec<_>>(),
            vec![3, 1, 1, 1, 1]
        );
        assert_eq!(
            entries.iter().map(|entry| entry.offset).collect::<Vec<_>>(),
            vec![0, 352, 479, 609, 745]
        );
        assert_eq!(
            entries[0].time,
            Some(parse_time("2026-11-20 15:05:13.147").unwrap())
        );
        assert_eq!(entries[0].level, Some(Level::Error));
        assert_eq!(entries[0].message, "[FDSFraudCheck] not found.");
        assert_eq!(entries[0].text.lines().count(), 3);
        assert!(entries[0].text.contains("HostAdapterPool.java:156"));
        assert_eq!(entries[0].payload, None);
        assert_eq!(entries[3].level, Some(Level::Error));
        assert_eq!(entries[4].level, Some(Level::Debug));
    }

    #[test]
    fn log4j_logger_and_location_are_optional() {
        for line in [
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo - message",
            "2026-11-20 15:05:13,147 INFO (Foo.java:10) - message",
            "2026-11-20 15:05:13,147 INFO - message",
        ] {
            let entries = Parser::Log4j.parse(line, base());
            assert_eq!(entries.len(), 1, "{line}");
            assert_eq!(entries[0].message, "message", "{line}");
            assert_eq!(entries[0].level, Some(Level::Info), "{line}");
            assert_eq!(
                entries[0].time,
                Some(parse_time("2026-11-20 15:05:13.147").unwrap()),
                "{line}"
            );
        }
    }

    #[test]
    fn log4j_accepts_padded_level_column() {
        // The real office logs pad the level column, so INFO is followed by two
        // spaces; requiring exactly one space dropped all 32 INFO entries.
        let line = "2026-11-20 20:01:00,763 INFO  com.ebworx.Foo (Foo.java:-1) - padded";
        let entries = Parser::Log4j.parse(line, base());
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].level, Some(Level::Info));
        assert_eq!(entries[0].message, "padded");
        assert_eq!(entries[0].text, line);
    }

    #[test]
    fn json_lines_flatten_nested_fields_and_extract_metadata() {
        let entries = Parser::JsonLines.parse(JSON_LINES, base());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].no, 1);
        assert_eq!(entries[0].offset, 0);
        assert_eq!(entries[0].line_count, 1);
        assert_eq!(entries[0].level, Some(Level::Error));
        assert_eq!(
            entries[0].time,
            Some(parse_time("2026-11-20T15:05:13.147Z").unwrap())
        );
        assert_eq!(entries[0].message, "boom");
        assert_eq!(field(&entries[0], "custInfo.name"), Some("Aiban"));
        assert_eq!(field(&entries[0], "custInfo.tags.0"), Some("x"));
        assert_eq!(field(&entries[0], "custInfo.tags.1"), Some("y"));
        assert_eq!(field(&entries[0], "count"), Some("3"));
        assert_eq!(
            field(&entries[0], "timestamp"),
            Some("2026-11-20T15:05:13.147Z")
        );
        assert_eq!(
            entries[1].offset,
            JSON_LINES
                .find("{\"timestamp\":\"2026-11-20T15:05:14.000Z\"")
                .unwrap() as u64
        );
        assert_eq!(entries[1].message, "ok");
        assert_eq!(field(&entries[1], "nested.deep.value"), Some("v"));
        assert_eq!(entries[1].level, Some(Level::Info));
    }

    #[test]
    fn json_line_without_message_field_keeps_compact_json() {
        let line = r#"{"timestamp":"2026-11-20T15:05:15.000Z","level":"WARN","detail":{"code":7}}"#;
        let entries = Parser::JsonLines.parse(line, base());
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].message,
            r#"{"detail":{"code":7},"level":"WARN","timestamp":"2026-11-20T15:05:15.000Z"}"#
        );
        assert_eq!(entries[0].level, Some(Level::Warn));
        assert_eq!(field(&entries[0], "detail.code"), Some("7"));
    }

    #[test]
    fn compact_json_payload_inside_message_is_extracted() {
        let line =
            log4j_line(r#"Request Message={"applicationId":123,"custInfo":{"name":"Aiban"}}"#);
        let entries = Parser::Log4j.parse(&line, base());
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "Request Message=");
        assert_eq!(entries[0].text, line);
        let payload = entries[0].payload.as_ref().expect("json payload");
        assert!(matches!(payload, payload::Payload::Json(_)));
        assert_eq!(
            payload::format(payload),
            concat!(
                "{\n",
                "  \"applicationId\": 123,\n",
                "  \"custInfo\": {\n",
                "    \"name\": \"Aiban\"\n",
                "  }\n",
                "}"
            )
        );
    }

    #[test]
    fn multiline_xml_payload_is_grouped_and_formatted() {
        let text = concat!(
            "2026-11-20 15:05:13,147 INFO com.ebworx.project.host.logic.Foo (Foo.java:10) - response =\n",
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<soap:Envelope xmlns:soap=\"http://schemas.xmlsoap.org/soap/envelope/\">\n",
            "  <soap:Body>\n",
            "    <Result>OK</Result>\n",
            "  </soap:Body>\n",
            "</soap:Envelope>"
        );
        let entries = Parser::Log4j.parse(text, base());
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].line_count, 7);
        assert_eq!(entries[0].message, "response =");
        let payload = entries[0].payload.as_ref().expect("xml payload");
        assert!(matches!(payload, payload::Payload::Xml(_)));
        assert_eq!(
            payload::format(payload),
            concat!(
                "<soap:Envelope xmlns:soap=\"http://schemas.xmlsoap.org/soap/envelope/\">\n",
                "  <soap:Body>\n",
                "    <Result>OK</Result>\n",
                "  </soap:Body>\n",
                "</soap:Envelope>"
            )
        );
    }

    #[test]
    fn malformed_payloads_leave_raw_text() {
        for message in [
            "response = <Envelope><Body></Envelope>",
            r#"Request Message={"a": }"#,
        ] {
            let line = log4j_line(message);
            let entries = Parser::Log4j.parse(&line, base());
            assert_eq!(entries.len(), 1, "{message}");
            assert_eq!(entries[0].payload, None, "{message}");
            assert_eq!(entries[0].message, message, "{message}");
            assert_eq!(entries[0].text, line, "{message}");
        }
    }

    #[test]
    fn custom_parser_uses_named_groups() {
        let custom = CustomParser::new(CUSTOM_PATTERN).unwrap();
        let entries = Parser::Custom(custom).parse(
            CUSTOM,
            ParseBase {
                offset: 100,
                line: 7,
            },
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].no, 7);
        assert_eq!(entries[0].offset, 100);
        assert_eq!(
            entries[1].offset,
            100 + CUSTOM.find("2026-11-20 15:05:14").unwrap() as u64
        );
        assert_eq!(
            entries[0].time,
            Some(parse_time("2026-11-20 15:05:13").unwrap())
        );
        assert_eq!(entries[0].level, Some(Level::Error));
        assert_eq!(entries[0].message, "first");
        assert_eq!(field(&entries[0], "timestamp"), Some("2026-11-20 15:05:13"));
        assert_eq!(field(&entries[0], "level"), Some("ERROR"));
        assert_eq!(field(&entries[0], "message"), Some("first"));
    }

    #[test]
    fn custom_parser_rejects_bad_configuration() {
        assert!(CustomParser::new(r"^(?P<time>\S+)").is_err());
        assert!(CustomParser::new("(").is_err());
        assert!(CustomParser::new(CUSTOM_PATTERN).is_ok());
    }

    #[test]
    fn detect_picks_log4j_on_the_fixture() {
        let detection = detect(LOG4J, None);
        assert_eq!(detection.parser.kind(), ParserKind::Log4j);
        assert!((detection.ratio - 5.0 / 7.0).abs() < 1e-6);
    }

    #[test]
    fn detect_picks_json_lines_on_the_json_fixture() {
        let detection = detect(JSON_LINES, None);
        assert_eq!(detection.parser.kind(), ParserKind::JsonLines);
        assert_eq!(detection.ratio, 1.0);
    }

    #[test]
    fn detect_falls_back_to_plain_text_on_prose() {
        let detection = detect("hello world\nsecond line\nthird line", None);
        assert_eq!(detection.parser.kind(), ParserKind::PlainText);
        assert_eq!(detection.ratio, 0.0);
    }

    #[test]
    fn detect_picks_custom_when_supplied() {
        let custom = CustomParser::new(CUSTOM_PATTERN).unwrap();
        let detection = detect(CUSTOM, Some(&custom));
        assert_eq!(detection.parser.kind(), ParserKind::Custom);
        assert_eq!(detection.ratio, 1.0);
    }

    #[test]
    fn detect_requires_two_matching_lines() {
        let sample = concat!(
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo (Foo.java:10) - one\n",
            "plain prose"
        );
        assert_eq!(detect(sample, None).parser.kind(), ParserKind::PlainText);
    }

    #[test]
    fn leading_junk_is_preserved_as_a_raw_entry() {
        let text = concat!(
            "junk before log\n",
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo (Foo.java:10) - hello"
        );
        let entries = Parser::Log4j.parse(text, base());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].no, 1);
        assert_eq!(entries[0].offset, 0);
        assert_eq!(entries[0].line_count, 1);
        assert_eq!(entries[0].text, "junk before log");
        assert_eq!(entries[0].message, "junk before log");
        assert_eq!(entries[0].level, None);
        assert_eq!(entries[0].time, None);
        assert_eq!(entries[0].payload, None);
        assert_eq!(entries[1].no, 2);
        assert_eq!(entries[1].offset, "junk before log\n".len() as u64);
        assert_eq!(entries[1].message, "hello");
    }

    #[test]
    fn plain_text_is_one_entry_per_line() {
        let entries = Parser::PlainText.parse("first\nsecond\nthird", base());
        assert_eq!(entries.len(), 3);
        assert_eq!(
            entries.iter().map(|entry| entry.no).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            entries.iter().map(|entry| entry.offset).collect::<Vec<_>>(),
            vec![0, 6, 13]
        );
        for (entry, line) in entries.iter().zip(["first", "second", "third"]) {
            assert_eq!(entry.message, line);
            assert_eq!(entry.text, line);
            assert_eq!(entry.level, None);
            assert_eq!(entry.time, None);
            assert_eq!(entry.line_count, 1);
        }
    }

    #[test]
    fn continuation_text_never_sets_level_or_time() {
        let text = concat!(
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo (Foo.java:10) - start\n",
            "ERROR continuation with 2026-11-20 15:05:14,000 and ERROR"
        );
        let entries = Parser::Log4j.parse(text, base());
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].line_count, 2);
        assert_eq!(entries[0].level, Some(Level::Info));
        assert_eq!(
            entries[0].time,
            Some(parse_time("2026-11-20 15:05:13.147").unwrap())
        );
        assert_eq!(entries[0].message, "start");
    }

    #[test]
    fn crlf_offsets_count_the_carriage_return() {
        let text = concat!(
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo (Foo.java:10) - first\r\n",
            "continuation\r\n",
            "2026-11-20 15:05:14,000 INFO com.ebworx.Foo (Foo.java:10) - second"
        );
        let entries = Parser::Log4j.parse(text, base());
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0].text,
            "2026-11-20 15:05:13,147 INFO com.ebworx.Foo (Foo.java:10) - first\ncontinuation"
        );
        assert!(!entries[0].text.contains('\r'));
        assert_eq!(entries[0].line_count, 2);
        assert_eq!(
            entries[1].offset,
            text.find("2026-11-20 15:05:14,000").unwrap() as u64
        );
    }

    #[test]
    fn parser_kinds_map_to_wire_names() {
        assert_eq!(ParserKind::Log4j.as_str(), "log4j");
        assert_eq!(ParserKind::JsonLines.as_str(), "json");
        assert_eq!(ParserKind::PlainText.as_str(), "plain");
        assert_eq!(ParserKind::Custom.as_str(), "custom");
        assert_eq!(Parser::Log4j.kind(), ParserKind::Log4j);
        assert_eq!(Parser::JsonLines.kind(), ParserKind::JsonLines);
        assert_eq!(Parser::PlainText.kind(), ParserKind::PlainText);
        assert_eq!(
            Parser::Custom(CustomParser::new(CUSTOM_PATTERN).unwrap()).kind(),
            ParserKind::Custom
        );
    }
}
