// Lenient XML subset parsing and formatting for the M4 log explorer. Fresh
// work: neither reference repo parses structured payloads (docs/AUDIT.md
// records a zero-parsing log pipeline), so this module has no ancestor; it
// implements docs/REQUIREMENTS.md FR-4.16 and FR-4.18. No XML crate is added.
// The parser accepts the subset office SOAP payloads use and returns None on
// malformed markup so callers keep the raw text (FR-4.14).
#![allow(dead_code)]

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct XmlElement {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<XmlNode>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum XmlNode {
    Element(XmlElement),
    Text(String),
}

pub(crate) fn parse_xml(input: &str) -> Option<XmlElement> {
    let mut cursor = Cursor { input, pos: 0 };
    cursor.skip_whitespace();
    loop {
        if cursor.starts_with("<?") {
            cursor.skip_past("?>")?;
        } else if cursor.starts_with("<!--") {
            cursor.skip_past("-->")?;
        } else {
            break;
        }
        cursor.skip_whitespace();
    }
    let element = parse_element(&mut cursor)?;
    // Only whitespace, comments, and processing instructions may follow the
    // root; anything else means the payload was cut off or malformed.
    loop {
        cursor.skip_whitespace();
        if cursor.pos >= cursor.input.len() {
            return Some(element);
        }
        if cursor.starts_with("<!--") {
            cursor.skip_past("-->")?;
            continue;
        }
        if cursor.starts_with("<?") {
            cursor.skip_past("?>")?;
            continue;
        }
        return None;
    }
}

pub(crate) fn format_xml(root: &XmlElement) -> String {
    let mut out = String::new();
    write_element(root, 0, &mut out);
    out
}

struct Cursor<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn rest(&self) -> &'a str {
        &self.input[self.pos..]
    }

    fn starts_with(&self, text: &str) -> bool {
        self.rest().starts_with(text)
    }

    fn next_byte(&mut self) -> Option<u8> {
        let byte = *self.input.as_bytes().get(self.pos)?;
        self.pos += 1;
        Some(byte)
    }

    fn skip_whitespace(&mut self) {
        while self
            .input
            .as_bytes()
            .get(self.pos)
            .is_some_and(|byte| byte.is_ascii_whitespace())
        {
            self.pos += 1;
        }
    }

    fn expect(&mut self, text: &str) -> Option<()> {
        if self.starts_with(text) {
            self.pos += text.len();
            Some(())
        } else {
            None
        }
    }

    fn skip_past(&mut self, delimiter: &str) -> Option<()> {
        let end = self.rest().find(delimiter)?;
        self.pos += end + delimiter.len();
        Some(())
    }

    fn take_until(&mut self, delimiter: &str) -> Option<&'a str> {
        let rest = self.rest();
        let end = rest.find(delimiter)?;
        self.pos += end + delimiter.len();
        Some(&rest[..end])
    }

    fn take_until_char(&mut self, delimiter: char) -> Option<&'a str> {
        let rest = self.rest();
        let end = rest.find(delimiter)?;
        self.pos += end + delimiter.len_utf8();
        Some(&rest[..end])
    }

    fn take_text(&mut self) -> &'a str {
        let rest = self.rest();
        match rest.find('<') {
            Some(end) => {
                self.pos += end;
                &rest[..end]
            }
            None => {
                self.pos = self.input.len();
                rest
            }
        }
    }

    fn parse_name(&mut self) -> Option<String> {
        let rest = self.rest();
        let mut chars = rest.char_indices();
        let (_, first) = chars.next()?;
        if !(first.is_ascii_alphabetic() || first == '_' || first == ':') {
            return None;
        }
        let mut end = first.len_utf8();
        for (index, ch) in chars {
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | ':') {
                end = index + ch.len_utf8();
            } else {
                break;
            }
        }
        self.pos += end;
        Some(rest[..end].to_string())
    }
}

fn parse_element(cursor: &mut Cursor<'_>) -> Option<XmlElement> {
    cursor.expect("<")?;
    let name = cursor.parse_name()?;
    let mut attrs = Vec::new();
    loop {
        cursor.skip_whitespace();
        if cursor.starts_with("/>") {
            cursor.pos += 2;
            return Some(XmlElement {
                name,
                attrs,
                children: Vec::new(),
            });
        }
        if cursor.starts_with(">") {
            cursor.pos += 1;
            break;
        }
        let attr_name = cursor.parse_name()?;
        cursor.skip_whitespace();
        cursor.expect("=")?;
        cursor.skip_whitespace();
        let quote = cursor.next_byte()?;
        if quote != b'"' && quote != b'\'' {
            return None;
        }
        let value = cursor.take_until_char(quote as char)?;
        attrs.push((attr_name, decode_entities(value)));
    }

    let mut children = Vec::new();
    loop {
        if cursor.pos >= cursor.input.len() {
            return None;
        }
        if cursor.starts_with("</") {
            cursor.pos += 2;
            let close = cursor.parse_name()?;
            cursor.skip_whitespace();
            cursor.expect(">")?;
            if close != name {
                return None;
            }
            return Some(XmlElement {
                name,
                attrs,
                children,
            });
        }
        if cursor.starts_with("<!--") {
            cursor.skip_past("-->")?;
            continue;
        }
        if cursor.starts_with("<![CDATA[") {
            cursor.pos += 9;
            let text = cursor.take_until("]]>")?;
            if !text.is_empty() {
                children.push(XmlNode::Text(text.to_string()));
            }
            continue;
        }
        if cursor.starts_with("<?") {
            cursor.skip_past("?>")?;
            continue;
        }
        if cursor.starts_with("<") {
            children.push(XmlNode::Element(parse_element(cursor)?));
            continue;
        }
        let text = cursor.take_text();
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            children.push(XmlNode::Text(decode_entities(trimmed)));
        }
    }
}

fn write_element(element: &XmlElement, depth: usize, out: &mut String) {
    let indent = "  ".repeat(depth);
    out.push_str(&indent);
    out.push('<');
    out.push_str(&element.name);
    for (name, value) in &element.attrs {
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        escape_into(value, out, true);
        out.push('"');
    }
    if element.children.is_empty() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    if element
        .children
        .iter()
        .all(|node| matches!(node, XmlNode::Text(_)))
    {
        for node in &element.children {
            if let XmlNode::Text(text) = node {
                escape_into(text, out, false);
            }
        }
        out.push_str("</");
        out.push_str(&element.name);
        out.push('>');
        return;
    }
    out.push('\n');
    for node in &element.children {
        match node {
            XmlNode::Element(child) => {
                write_element(child, depth + 1, out);
                out.push('\n');
            }
            XmlNode::Text(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                out.push_str(&"  ".repeat(depth + 1));
                escape_into(trimmed, out, false);
                out.push('\n');
            }
        }
    }
    out.push_str(&indent);
    out.push_str("</");
    out.push_str(&element.name);
    out.push('>');
}

fn escape_into(text: &str, out: &mut String, attribute: bool) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if attribute => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        match after.find(';') {
            Some(end) => {
                if let Some(decoded) = decode_entity(&after[..end]) {
                    out.push(decoded);
                    rest = &after[end + 1..];
                } else {
                    out.push('&');
                    rest = after;
                }
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => {
            let code = entity.strip_prefix('#')?;
            let value = if let Some(hex) = code
                .strip_prefix('x')
                .or_else(|| code.strip_prefix('X'))
            {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                code.parse::<u32>().ok()?
            };
            char::from_u32(value)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_declaration_attributes_and_nested_elements() {
        let input = concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<soap:Envelope xmlns:soap='http://schemas.xmlsoap.org/soap/envelope/'>\n",
            "  <soap:Body>\n",
            "    <Result code=\"0000\">OK</Result>\n",
            "  </soap:Body>\n",
            "</soap:Envelope>"
        );
        let root = parse_xml(input).expect("valid xml");
        assert_eq!(root.name, "soap:Envelope");
        assert_eq!(
            root.attrs,
            vec![(
                "xmlns:soap".to_string(),
                "http://schemas.xmlsoap.org/soap/envelope/".to_string()
            )]
        );
        let body = match &root.children[0] {
            XmlNode::Element(element) => element,
            other => panic!("expected element, got {other:?}"),
        };
        assert_eq!(body.name, "soap:Body");
        let result = match &body.children[0] {
            XmlNode::Element(element) => element,
            other => panic!("expected element, got {other:?}"),
        };
        assert_eq!(result.name, "Result");
        assert_eq!(
            result.children,
            vec![XmlNode::Text("OK".to_string())]
        );
    }

    #[test]
    fn decodes_named_and_numeric_entities() {
        let root = parse_xml("<a b=\"&quot;x&quot;\">&lt;&amp;&gt;&#65;&#x42;</a>").unwrap();
        assert_eq!(root.attrs, vec![("b".to_string(), "\"x\"".to_string())]);
        assert_eq!(
            root.children,
            vec![XmlNode::Text("<&>AB".to_string())]
        );
    }

    #[test]
    fn keeps_cdata_content_verbatim() {
        let root = parse_xml("<a><![CDATA[<b>raw & text</b>]]></a>").unwrap();
        assert_eq!(
            root.children,
            vec![XmlNode::Text("<b>raw & text</b>".to_string())]
        );
        assert_eq!(
            format_xml(&root),
            "<a>&lt;b&gt;raw &amp; text&lt;/b&gt;</a>"
        );
    }

    #[test]
    fn formats_with_two_space_indent_and_self_closing_tags() {
        let root = parse_xml(
            "<root><empty/><nested><leaf> v </leaf></nested><text>a &amp; b</text></root>",
        )
        .unwrap();
        assert_eq!(
            format_xml(&root),
            concat!(
                "<root>\n",
                "  <empty/>\n",
                "  <nested>\n",
                "    <leaf>v</leaf>\n",
                "  </nested>\n",
                "  <text>a &amp; b</text>\n",
                "</root>"
            )
        );
    }

    #[test]
    fn rejects_mismatched_or_unterminated_markup() {
        assert_eq!(parse_xml("<a><b></a>"), None);
        assert_eq!(parse_xml("<a><b>"), None);
        assert_eq!(parse_xml("<a"), None);
        assert_eq!(parse_xml("<a b=\"x></a>"), None);
        assert_eq!(parse_xml("<a><![CDATA[x</a>"), None);
        assert_eq!(parse_xml("not xml"), None);
        assert_eq!(parse_xml("<a></a><b>"), None);
        assert_eq!(parse_xml("<a></a> trailing prose"), None);
        assert!(parse_xml("<a></a>  <!-- tail -->  ").is_some());
    }

    #[test]
    fn keeps_attribute_order_as_written() {
        let root = parse_xml(r#"<a z="1" a="2"/>"#).unwrap();
        assert_eq!(
            root.attrs,
            vec![
                ("z".to_string(), "1".to_string()),
                ("a".to_string(), "2".to_string())
            ]
        );
        assert_eq!(format_xml(&root), r#"<a z="1" a="2"/>"#);
    }

    #[test]
    fn trims_text_only_at_element_boundaries() {
        let root = parse_xml("<a>  hello  </a>").unwrap();
        assert_eq!(root.children, vec![XmlNode::Text("hello".to_string())]);
        assert_eq!(format_xml(&root), "<a>hello</a>");
    }
}
