// SFTP file-name encoding layer, extracted from jinpy666/dbx-plugin-ssh
// backend/src/sftp_name.rs (MIT, Copyright (c) 2026 jinpy.he). Modified from
// original: the latin-1 display-decoding half (decode_display_name,
// latin1_encode_display, write_path_bytes) is cut because this milestone's
// wire contract surfaces the `%XX` escape form on `SftpEntry.name` itself,
// so no latin-1 display text is ever shown or re-encoded; the policy is
// resolved from the connection profile (`external_config.sftp_name_encoding`)
// instead of the reference's preferences.rs infrastructure, and the parse
// whitelist is this plugin's contract spellings ("auto" | "latin1").
//
// Contract (hard requirements, unchanged from the reference):
// - Wire names carry the server's path bytes faithfully: valid UTF-8
//   sequences pass through as characters, invalid bytes escape as `%XX`
//   (uppercase hex), and a literal `%` self-escapes as `%25` so the escape
//   form round-trips. Display concerns never feed back into wire paths.
// - `lossy` marks names the current lane could not resolve to raw bytes:
//   the raw lane flags raw names that are not valid UTF-8, the high-level
//   crate lane (whose deserializer already replaced invalid bytes with
//   U+FFFD irreversibly) flags wire names containing U+FFFD.

/// File-name encoding policy for one connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NameEncoding {
    /// UTF-8 servers; names ride the high-level crate client unchanged
    /// (default).
    Auto,
    /// The server's file-system encoding is known non-UTF-8: listing and
    /// operations ride the raw-packet lane so every byte survives.
    Latin1,
}

impl NameEncoding {
    /// `external_config.sftp_name_encoding` value -> policy. Anything outside
    /// the contract whitelist returns `None`; the profile parser rejects the
    /// connection instead of guessing (same boundary as `auth_method`).
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "latin1" => Some(Self::Latin1),
            _ => None,
        }
    }
}

/// Wire string carrying unrecoverable bytes (U+FFFD left behind by the
/// high-level crate's lossy UTF-8 decode).
pub(crate) fn is_lossy_wire(wire: &str) -> bool {
    wire.contains('\u{FFFD}')
}

/// Raw path bytes -> wire string (the transport form): valid UTF-8 sequences
/// pass through as characters (`%` self-escapes to `%25` so names containing
/// a literal `%XX` round-trip unchanged), invalid bytes escape one by one as
/// `%XX` (uppercase hex). Closed by [`unescape_wire`].
pub(crate) fn escape_wire(raw: &[u8]) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    loop {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                // '%' self-escapes: the unescape side turns %XX back into a
                // byte, so a literal % would otherwise be swallowed.
                for ch in text.chars() {
                    if ch == '%' {
                        out.push_str("%25");
                    } else {
                        out.push(ch);
                    }
                }
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                let invalid_len = error.error_len().unwrap_or(rest.len() - valid);
                // from_utf8 guarantees [..valid] is valid UTF-8.
                if let Ok(head) = std::str::from_utf8(&rest[..valid]) {
                    out.push_str(&head.replace('%', "%25"));
                }
                for byte in &rest[valid..valid + invalid_len] {
                    out.push_str(&format!("%{byte:02X}"));
                }
                rest = &rest[valid + invalid_len..];
                if rest.is_empty() {
                    break;
                }
            }
        }
    }
    out
}

/// Whether the wire string carries `%XX` escapes (the raw byte lane must
/// resolve them).
pub(crate) fn has_wire_escapes(wire: &str) -> bool {
    let bytes = wire.as_bytes();
    bytes
        .iter()
        .enumerate()
        .any(|(index, &byte)| byte == b'%' && is_hex_pair(&bytes[index + 1..]))
}

/// Single-path lane decision (reference M28-B, `sftp_name.rs:137`): a latin-1
/// policy plus wire escapes demands the raw-packet lane (the escaped name is
/// opened as raw bytes). `auto` is always `false` — auto listings return
/// names verbatim without `%25` self-escaping, so a `%XX` inside an auto wire
/// string is the file's literal name, never an escape; unescaping it would
/// produce a byte path that misses the remote file.
pub(crate) fn has_wire_lane(remote_path: &str, encoding: NameEncoding) -> bool {
    encoding == NameEncoding::Latin1 && has_wire_escapes(remote_path)
}

/// Wire string -> raw path bytes: `%XX` becomes the byte, every other
/// character re-encodes as UTF-8. A `%` not followed by two hex digits stays
/// literal.
pub(crate) fn unescape_wire(wire: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(wire.len());
    let bytes = wire.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && is_hex_pair(&bytes[index + 1..]) {
            let high = hex_digit(bytes[index + 1]);
            let low = hex_digit(bytes[index + 2]);
            out.push(high * 16 + low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    out
}

/// Directory + wire file name -> transport path string (same shape as the
/// list lane's `sftp_uri` input).
pub(crate) fn join_wire_name(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Directory + raw file-name bytes -> server path bytes (the raw delete
/// tree's path assembly).
pub(crate) fn join_raw_path(dir: &[u8], name: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(dir.len() + 1 + name.len());
    out.extend_from_slice(dir);
    if dir.last() != Some(&b'/') {
        out.push(b'/');
    }
    out.extend_from_slice(name);
    out
}

fn is_hex_pair(rest: &[u8]) -> bool {
    rest.len() >= 2 && rest[0].is_ascii_hexdigit() && rest[1].is_ascii_hexdigit()
}

fn hex_digit(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        _ => byte - b'A' + 10,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding_parse_covers_the_contract_whitelist() {
        assert_eq!(NameEncoding::parse("auto"), Some(NameEncoding::Auto));
        assert_eq!(NameEncoding::parse("latin1"), Some(NameEncoding::Latin1));
        assert_eq!(NameEncoding::parse(" Latin1 "), Some(NameEncoding::Latin1));
        assert_eq!(NameEncoding::parse("LATIN1"), Some(NameEncoding::Latin1));
        // The reference's preference spelling is not this plugin's contract.
        assert_eq!(NameEncoding::parse("latin-1"), None);
        assert_eq!(NameEncoding::parse("gbk"), None);
        assert_eq!(NameEncoding::parse(""), None);
    }

    #[test]
    fn wire_lossy_marks_replacement_chars() {
        assert!(is_lossy_wire("caf\u{FFFD}.txt"));
        assert!(is_lossy_wire("a\u{FFFD}b"));
        assert!(!is_lossy_wire("café.txt"));
        assert!(!is_lossy_wire("clean"));
    }

    #[test]
    fn escape_wire_passes_clean_names_through() {
        assert_eq!(escape_wire(b"a.txt"), "a.txt");
        assert_eq!(escape_wire("café.txt".as_bytes()), "café.txt");
        assert_eq!(escape_wire("生产/环境".as_bytes()), "生产/环境");
        assert_eq!(escape_wire(b""), "");
    }

    #[test]
    fn escape_wire_percent_escapes_invalid_bytes() {
        // One invalid byte.
        assert_eq!(escape_wire(b"caf\xe9.txt"), "caf%E9.txt");
        // '%' self-escapes so a literal %XX survives the round trip.
        assert_eq!(escape_wire(b"a%41b"), "a%2541b");
        assert_eq!(unescape_wire(&escape_wire(b"a%41b")), b"a%41b");
        assert_eq!(unescape_wire(&escape_wire(b"caf\xe9.txt")), b"caf\xe9.txt");
        // Consecutive invalid bytes escape one by one.
        assert_eq!(escape_wire(b"\xff\xfe"), "%FF%FE");
        // Valid and invalid bytes mixed.
        assert_eq!(
            escape_wire(&b"caf\xc3\xa9_\xe9.bin"[..]),
            "caf\u{e9}_%E9.bin"
        );
        // A truncated UTF-8 tail escapes instead of silently dropping bytes.
        assert_eq!(escape_wire(&[0x61, 0xC3]), "a%C3");
    }

    #[test]
    fn unescape_wire_round_trips_escape_wire() {
        for raw in [
            &b"a.txt"[..],
            b"caf\xe9.txt",
            b"\xff\xfe\x80",
            "café/生产".as_bytes(),
            b"caf\xe9_\xc3\xa9.bin",
        ] {
            assert_eq!(unescape_wire(&escape_wire(raw)), raw);
        }
    }

    #[test]
    fn unescape_wire_keeps_literals_and_percent() {
        // Literals and stray % at non-escape positions stay as they are.
        assert_eq!(unescape_wire("100%.txt"), b"100%.txt".to_vec());
        assert_eq!(unescape_wire("%2G"), b"%2G".to_vec());
        assert_eq!(unescape_wire("%2"), b"%2".to_vec());
        // Real escapes decode case-insensitively.
        assert_eq!(unescape_wire("caf%E9.txt"), b"caf\xe9.txt".to_vec());
        assert_eq!(unescape_wire("caf%e9.txt"), b"caf\xe9.txt".to_vec());
        assert_eq!(unescape_wire(""), Vec::<u8>::new());
    }

    #[test]
    fn has_wire_escapes_detects_only_real_escapes() {
        assert!(has_wire_escapes("caf%E9.txt"));
        assert!(has_wire_escapes("a%ff"));
        assert!(!has_wire_escapes("café.txt"));
        assert!(!has_wire_escapes("100%.txt"));
        assert!(!has_wire_escapes("%2G"));
        assert!(!has_wire_escapes("%2"));
        assert!(!has_wire_escapes(""));
    }

    /// Lane decision truth table. The invariant that matters: `auto` never
    /// unescapes (its listings emit literal names), while latin-1 policy plus
    /// an escaped name must ride the raw byte lane.
    #[test]
    fn has_wire_lane_branches_on_effective_encoding() {
        assert!(has_wire_lane("caf%E9.txt", NameEncoding::Latin1));
        assert!(has_wire_lane("/tmp/a%ff.bin", NameEncoding::Latin1));
        // latin-1 without escapes stays on the raw lane via the policy gate
        // (the operation methods decide that); has_wire_lane itself only
        // speaks about escape resolution.
        assert!(!has_wire_lane("café.txt", NameEncoding::Latin1));
        // auto: a literal %XX name is a file name, never an escape.
        assert!(!has_wire_lane("caf%E9.txt", NameEncoding::Auto));
        assert!(!has_wire_lane("100%.txt", NameEncoding::Auto));
        assert!(!has_wire_lane("café.txt", NameEncoding::Auto));
    }

    #[test]
    fn join_wire_name_handles_root() {
        assert_eq!(join_wire_name("/", "a.txt"), "/a.txt");
        assert_eq!(join_wire_name("/tmp/up", "a.txt"), "/tmp/up/a.txt");
    }

    #[test]
    fn join_raw_path_inserts_single_separator() {
        assert_eq!(join_raw_path(b"/tmp", b"a\xe9"), b"/tmp/a\xe9".to_vec());
        // The root already carries '/', never double it.
        assert_eq!(join_raw_path(b"/", b"a"), b"/a".to_vec());
        assert_eq!(join_raw_path(b"", b"a"), b"/a".to_vec());
    }
}
