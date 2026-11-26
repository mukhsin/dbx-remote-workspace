// Payload extraction and formatting for the M4 log explorer. Fresh work: the
// reference pipeline never parses message content (docs/AUDIT.md records a
// zero-parsing log pipeline), so this module has no ancestor; it implements
// docs/REQUIREMENTS.md FR-4.8, FR-4.16, and FR-4.18. JSON uses serde_json;
// XML uses the local subset parser in logs::xml, so no XML crate is added.
#![allow(dead_code)]

use serde_json::Value;

use crate::logs::xml::{format_xml, parse_xml, XmlElement};

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Payload {
    Json(Value),
    Xml(XmlElement),
}

pub(crate) fn extract(message: &str) -> Option<(String, Payload)> {
    if let Some((prefix, value)) = extract_json(message) {
        return Some((prefix, Payload::Json(value)));
    }
    extract_xml(message).map(|(prefix, element)| (prefix, Payload::Xml(element)))
}

pub(crate) fn format(payload: &Payload) -> String {
    match payload {
        Payload::Json(value) => serde_json::to_string_pretty(value).unwrap_or_default(),
        Payload::Xml(element) => format_xml(element),
    }
}

// The first position that yields a complete value wins, so prose braces such
// as "{oops}" are skipped and the payload after them is still found. Trying
// every later brace instead would be quadratic on large nested payloads, which
// payload-heavy log lines make routine (NFR-2.1). Trailing text after the
// value is ignored.
fn extract_json(message: &str) -> Option<(String, Value)> {
    for (index, byte) in message.bytes().enumerate() {
        if byte != b'{' && byte != b'[' {
            continue;
        }
        let mut stream =
            serde_json::Deserializer::from_str(&message[index..]).into_iter::<Value>();
        if let Some(Ok(value)) = stream.next() {
            return Some((message[..index].trim_end().to_string(), value));
        }
    }
    None
}

fn extract_xml(message: &str) -> Option<(String, XmlElement)> {
    let start = message.len() - message.trim_start().len();
    if message[start..].starts_with('<') {
        if let Some(element) = parse_xml(&message[start..]) {
            return Some((message[..start].trim_end().to_string(), element));
        }
    }

    let lower = message.to_ascii_lowercase();
    let mut payload_start: Option<usize> = None;
    for marker in ["request", "response"] {
        let mut from = 0;
        while let Some(relative) = lower[from..].find(marker) {
            let index = from + relative;
            let after = index + marker.len();
            let word_start = index == 0 || !lower.as_bytes()[index - 1].is_ascii_alphanumeric();
            let mut pos = after;
            while lower
                .as_bytes()
                .get(pos)
                .is_some_and(|byte| byte.is_ascii_whitespace())
            {
                pos += 1;
            }
            if word_start && lower.as_bytes().get(pos) == Some(&b'=') {
                pos += 1;
                while lower
                    .as_bytes()
                    .get(pos)
                    .is_some_and(|byte| byte.is_ascii_whitespace())
                {
                    pos += 1;
                }
                if message.as_bytes().get(pos) == Some(&b'<') {
                    payload_start = Some(match payload_start {
                        Some(existing) => existing.min(pos),
                        None => pos,
                    });
                }
            }
            from = after;
        }
    }
    let start = payload_start?;
    let element = parse_xml(&message[start..])?;
    Some((message[..start].trim_end().to_string(), element))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_compact_json_after_a_prefix() {
        let message = r#"Request Message={"applicationId":123,"custInfo":{"name":"Aiban"}}"#;
        let (prefix, payload) = extract(message).expect("json payload");
        assert_eq!(prefix, "Request Message=");
        assert!(matches!(payload, Payload::Json(_)));
        assert_eq!(
            format(&payload),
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
    fn extracts_multiline_xml_after_response_marker() {
        let message = concat!(
            "response =\n",
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<soap:Envelope xmlns:soap=\"http://schemas.xmlsoap.org/soap/envelope/\">\n",
            "  <soap:Body>\n",
            "    <Result>OK</Result>\n",
            "  </soap:Body>\n",
            "</soap:Envelope>"
        );
        let (prefix, payload) = extract(message).expect("xml payload");
        assert_eq!(prefix, "response =");
        assert!(matches!(payload, Payload::Xml(_)));
        assert_eq!(
            format(&payload),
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
    fn extracts_xml_that_starts_the_message() {
        let (prefix, payload) = extract("<a><b>1</b></a>").expect("xml payload");
        assert_eq!(prefix, "");
        assert_eq!(format(&payload), "<a>\n  <b>1</b>\n</a>");
    }

    #[test]
    fn malformed_payloads_return_none() {
        assert_eq!(extract(r#"Request Message={"a": }"#), None);
        assert_eq!(extract("response = <Envelope><Body></Envelope>"), None);
        assert_eq!(extract("plain prose with [brackets] and {braces}"), None);
    }

    #[test]
    fn skips_invalid_braces_and_takes_the_first_json() {
        let (prefix, payload) =
            extract(r#"note {oops} then {"a":{"b":[1,2]}}"#).expect("json payload");
        assert_eq!(prefix, "note {oops} then");
        assert_eq!(
            format(&payload),
            "{\n  \"a\": {\n    \"b\": [\n      1,\n      2\n    ]\n  }\n}"
        );
    }
}
