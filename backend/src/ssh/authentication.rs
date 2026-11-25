// Extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright
// (c) 2026 jinpy.he). Modified from original: the SSH-agent stage, the sudo
// / TOTP orchestration and the `authenticate_auto` fallback chain (whose
// "auto" method is not part of this plugin's M1 connection shape) are cut;
// keyboard-interactive rounds answer the stored password for password-worded
// prompts and route every other question to the user dialog, and the
// private-key source is inline key content only (no key path, no local
// passphrase/password commands).

use std::sync::Arc;
use std::time::Duration;

use russh::client::{AuthResult, Handle};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::decode_secret_key;
use russh::{MethodKind, MethodSet};

use crate::model::ConnectionProfile;
use crate::ssh::connection::{PromptBroker, SshClient};

pub(crate) fn method_offered(result: &AuthResult, kind: MethodKind) -> bool {
    match result {
        AuthResult::Failure {
            remaining_methods, ..
        } => remaining_methods.contains(&kind),
        _ => false,
    }
}

/// Extracts the server's method advertisement from a rejection. An empty set
/// carries no information — russh also produces one when the transport dies
/// mid-probe — and maps to `None` so callers fail open instead of gating on a
/// phantom restriction.
pub(crate) fn advertised_methods(result: &AuthResult) -> Option<&MethodSet> {
    match result {
        AuthResult::Failure {
            remaining_methods, ..
        } if !remaining_methods.is_empty() => Some(remaining_methods),
        _ => None,
    }
}

/// Merges the leading none probe's advertisement with the advertisement of
/// the immediately preceding auth step and decides whether `wanted` may
/// still be attempted: a method only stays on the menu while both
/// advertisements list it — the stricter of the two wins, so a server that
/// narrows its advertisement mid-negotiation can never be blind-tried into
/// MaxAuthTries. A missing none advertisement (abnormal shape, see
/// [`advertised_methods`]) fails open to the per-step gate.
fn reconcile_advertised(
    advertised_none: Option<&MethodSet>,
    step_offered: &AuthResult,
    wanted: MethodKind,
) -> bool {
    let none_still_offers = advertised_none.is_none_or(|set| set.contains(&wanted));
    none_still_offers && method_offered(step_offered, wanted)
}

/// Failure text for the "neither password nor keyboard-interactive" gate.
/// When the none probe's advertisement is known it is appended so the error
/// names what the server actually allows (publickey-only hosts, for one).
fn advertisement_rejection_message(advertised_none: Option<&MethodSet>) -> String {
    let message = "SSH server did not advertise password or keyboard-interactive authentication; refusing to send the password".to_string();
    match advertised_none {
        Some(set) if !set.is_empty() => {
            let names: Vec<&str> = set.iter().map(<&'static str>::from).collect();
            format!("{message} (server advertises: {})", names.join(", "))
        }
        _ => message,
    }
}

/// True when the server accepted the preceding step but demands another
/// authentication method before letting the session in — the shape bastion
/// hosts and PAM 2FA stacks use for "password/publickey accepted, now send
/// the MFA code". It seeds the keyboard-interactive exchange whenever no
/// password was submitted first (publickey / KI-only paths); the password
/// path seeds itself, since a submitted password already documents that the
/// server moved past the first factor.
pub(crate) fn auth_partial_success(result: &AuthResult) -> bool {
    match result {
        AuthResult::Failure {
            partial_success, ..
        } => *partial_success,
        _ => false,
    }
}

/// Rounds allowed for one keyboard-interactive exchange before the handshake
/// is given up (servers that keep re-asking see a deterministic failure).
const KEYBOARD_INTERACTIVE_MAX_ROUNDS: usize = 4;

/// Hard cap for server-provided prompt wording so a hostile server cannot
/// smuggle unbounded text (or escape sequences, see the sanitizer below)
/// into dialogs and error messages.
const MAX_PROMPT_HINT_LEN: usize = 512;

/// Normalizes server-provided prompt text for display: strips ANSI escape
/// sequences and control characters, trims, and caps the length.
fn sanitize_prompt_hint(input: &str) -> String {
    let stripped = strip_ansi_control_sequences(&input.replace('\r', "\n"));
    let cleaned: String = stripped
        .chars()
        .filter(|&character| {
            character == '\n' || character == '\t' || character == ' ' || !character.is_control()
        })
        .collect();
    let mut normalized = cleaned.trim().to_string();
    if normalized.len() > MAX_PROMPT_HINT_LEN {
        // Cut on a char boundary so the hint stays valid UTF-8.
        let mut end = MAX_PROMPT_HINT_LEN;
        while !normalized.is_char_boundary(end) {
            end -= 1;
        }
        normalized.truncate(end);
    }
    normalized
}

/// Strips ANSI escape sequences (CSI/OSC/2-byte escapes) while keeping every
/// other byte, including CR/LF and whitespace.
fn strip_ansi_control_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != 0x1b {
            output.push(bytes[index]);
            index += 1;
            continue;
        }
        if index + 1 >= bytes.len() {
            break;
        }
        match bytes[index + 1] {
            b'[' => {
                index += 2;
                while index < bytes.len() && !(0x40..=0x7e).contains(&bytes[index]) {
                    index += 1;
                }
                index += 1;
            }
            b']' => {
                index += 2;
                while index < bytes.len() && bytes[index] != b'\x07' {
                    index += 1;
                }
                index += 1;
            }
            _ => {
                index += 2;
            }
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

/// Renders the server's challenge wording for an error message. Only the
/// prompt/instruction text is used (never an answer), stripped of control
/// characters and capped, so a hostile server cannot smuggle escape
/// sequences into the workbench error dialog.
fn challenge_display_text(text: &str, seen: &[String]) -> Option<String> {
    let sanitized = sanitize_prompt_hint(text);
    if sanitized.is_empty() || seen.iter().any(|existing| existing == &sanitized) {
        return None;
    }
    Some(sanitized)
}

/// Explains an unanswered keyboard-interactive challenge: what the server
/// asked, and whether anything was answered.
fn keyboard_interactive_guidance(asked: &[String], answered: bool) -> String {
    if asked.is_empty() {
        return String::new();
    }
    let quoted: Vec<String> = asked.iter().map(|text| format!("{text:?}")).collect();
    let mut message = format!("; the server asked for {}", quoted.join(", "));
    if answered {
        message.push_str(" and rejected the submitted answer");
    } else {
        message.push_str(" and nothing was answered");
    }
    message
}

/// Builds the text shown in the one-time input dialog from server-controlled
/// keyboard-interactive fields. Every component is normalized and capped by
/// the same sanitizer used for diagnostics; duplicate lines are omitted.
fn keyboard_interactive_manual_challenge(context: &str, prompt: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for text in [context, prompt] {
        let text = sanitize_prompt_hint(text);
        if text.is_empty() || parts.iter().any(|existing| existing == &text) {
            continue;
        }
        parts.push(text);
    }
    parts.join("\n")
}

/// Builds the sanitized context line of a keyboard-interactive round from
/// the exchange name and instructions.
fn keyboard_interactive_challenge_context(name: &str, instructions: &str) -> String {
    let mut context = String::new();
    for part in [name, instructions] {
        let part = sanitize_prompt_hint(part);
        if part.is_empty() || context.contains(&part) {
            continue;
        }
        if !context.is_empty() {
            context.push('\n');
        }
        context.push_str(&part);
    }
    context
}

/// Wording that marks a keyboard-interactive prompt as the login password
/// question. The stored password is only sent to prompts whose wording
/// matches; anything else goes to the user dialog, so a hostile server
/// cannot harvest the password by asking an arbitrary question.
const PASSWORD_PROMPT_PATTERNS: &[&str] =
    &["password", "passphrase", "pass phrase", "passcode"];

fn prompt_asks_for_password(text: &str) -> bool {
    let normalized = sanitize_prompt_hint(text);
    if normalized.is_empty() {
        return false;
    }
    let lower = normalized.to_ascii_lowercase();
    PASSWORD_PROMPT_PATTERNS
        .iter()
        .any(|pattern| lower.contains(pattern))
}

/// Tries password authentication first, then keyboard-interactive. The
/// `offered` result of the preceding auth attempt tells which methods the
/// server still accepts; the initial method choice is reconciled against the
/// leading none probe, but a successful first factor may cause the server to
/// advertise a new MFA method that was absent from the initial list.
pub(crate) async fn authenticate_password_or_interactive(
    session: &mut Handle<SshClient>,
    connection: &ConnectionProfile,
    advertised_none: Option<&MethodSet>,
    offered: &AuthResult,
    prompts: &PromptBroker,
) -> Result<(), String> {
    if reconcile_advertised(advertised_none, offered, MethodKind::Password) {
        let result = try_password(session, connection).await?;
        if result.success() {
            return Ok(());
        }
        // A password accepted as the first factor can unlock keyboard-
        // interactive MFA. Trust the password step's current advertisement
        // here: intersecting it with the earlier none probe would reject
        // newly advertised MFA.
        if method_offered(&result, MethodKind::KeyboardInteractive) {
            return authenticate_keyboard_interactive(session, connection, true, prompts).await;
        }
        return Err("SSH password authentication was rejected".to_string());
    }
    if reconcile_advertised(advertised_none, offered, MethodKind::KeyboardInteractive) {
        // Servers with PasswordAuthentication disabled still accept the
        // password through keyboard-interactive (PAM).
        return authenticate_keyboard_interactive(
            session,
            connection,
            auth_partial_success(offered),
            prompts,
        )
        .await;
    }
    Err(advertisement_rejection_message(advertised_none))
}

async fn try_password(
    session: &mut Handle<SshClient>,
    connection: &ConnectionProfile,
) -> Result<AuthResult, String> {
    tokio::time::timeout(
        Duration::from_secs(connection.connect_timeout_secs),
        session.authenticate_password(&connection.username, &connection.password),
    )
    .await
    .map_err(|_| "SSH password authentication timed out".to_string())?
    .map_err(|error| format!("SSH password authentication failed: {error}"))
}

/// Drives a keyboard-interactive handshake. `first_factor_accepted` says
/// whether the preceding auth step already succeeded partially (password or
/// publickey accepted, MFA still owed): in that case the remaining questions
/// are second-factor and never auto-answered with the stored password, which
/// was already submitted; when KI is the only carrier, password-worded
/// prompts get the stored password (PAM servers that disable the password
/// method). Any other prompt is a genuine question for the user, answered
/// once through the host dialog and never stored.
pub(crate) async fn authenticate_keyboard_interactive(
    session: &mut Handle<SshClient>,
    connection: &ConnectionProfile,
    first_factor_accepted: bool,
    prompt_broker: &PromptBroker,
) -> Result<(), String> {
    let timeout = Duration::from_secs(connection.connect_timeout_secs);
    let mut response = tokio::time::timeout(
        timeout,
        session.authenticate_keyboard_interactive_start(&connection.username, None),
    )
    .await
    .map_err(|_| "SSH keyboard-interactive authentication timed out".to_string())?
    .map_err(|error| format!("SSH keyboard-interactive authentication failed: {error}"))?;
    let mut asked: Vec<String> = Vec::new();
    let mut answered = false;
    for _ in 0..KEYBOARD_INTERACTIVE_MAX_ROUNDS {
        match response {
            russh::client::KeyboardInteractiveAuthResponse::Success => return Ok(()),
            russh::client::KeyboardInteractiveAuthResponse::Failure { .. } => {
                return Err(format!(
                    "SSH keyboard-interactive authentication was rejected{}",
                    keyboard_interactive_guidance(&asked, answered)
                ));
            }
            russh::client::KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let context = keyboard_interactive_challenge_context(&name, &instructions);
                for text in std::iter::once(&name)
                    .chain(std::iter::once(&instructions))
                    .chain(prompts.iter().map(|prompt| &prompt.prompt))
                {
                    if asked.len() >= 4 {
                        break;
                    }
                    if let Some(display) = challenge_display_text(text, &asked) {
                        asked.push(display);
                    }
                }
                let mut answers = Vec::with_capacity(prompts.len());
                for prompt in &prompts {
                    let auto_password = !first_factor_accepted
                        && !connection.password.is_empty()
                        && prompt_asks_for_password(&prompt.prompt);
                    if auto_password {
                        answers.push(connection.password.clone());
                        continue;
                    }
                    // A genuinely interactive question (rotating hardware or
                    // app token, SMS code, custom MFA wording): ask the user
                    // so one-time values never need to be stored as secrets.
                    let challenge =
                        keyboard_interactive_manual_challenge(&context, &prompt.prompt);
                    let value = prompt_broker
                        .request_keyboard_interactive_answer(
                            &connection.host,
                            connection.port,
                            &connection.username,
                            challenge,
                        )
                        .await?;
                    answers.push(value.unwrap_or_default());
                }
                if answers.iter().any(|answer| !answer.is_empty()) {
                    answered = true;
                }
                response = tokio::time::timeout(
                    timeout,
                    session.authenticate_keyboard_interactive_respond(answers),
                )
                .await
                .map_err(|_| "SSH keyboard-interactive authentication timed out".to_string())?
                .map_err(|error| {
                    format!("SSH keyboard-interactive authentication failed: {error}")
                })?;
            }
        }
    }
    Err(format!(
        "SSH keyboard-interactive authentication did not finish after {KEYBOARD_INTERACTIVE_MAX_ROUNDS} rounds{}",
        keyboard_interactive_guidance(&asked, answered)
    ))
}

pub(crate) async fn authenticate_private_key_result(
    session: &mut Handle<SshClient>,
    connection: &ConnectionProfile,
) -> Result<AuthResult, String> {
    let key_text = normalize_private_key_text(&connection.private_key);
    let stored_passphrase = (!connection.private_key_passphrase.is_empty())
        .then_some(connection.private_key_passphrase.as_str());
    let private_key = decode_secret_key(&key_text, stored_passphrase)
        .map_err(|error| private_key_decode_failure(&key_text, &error, stored_passphrase.is_some()))?;
    let hash = session
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    tokio::time::timeout(
        Duration::from_secs(connection.connect_timeout_secs),
        session.authenticate_publickey(
            &connection.username,
            PrivateKeyWithHashAlg::new(Arc::new(private_key), hash),
        ),
    )
    .await
    .map_err(|_| "SSH private-key authentication timed out".to_string())?
    .map_err(|error| format!("SSH private-key authentication failed: {error}"))
}

/// Normalizes text artifacts around a PEM/PPK key. `russh` matches PEM begin
/// markers exactly at the start of a line, so a UTF-8 BOM or indentation on
/// the first line otherwise becomes the opaque `Could not read key` error.
/// Beyond the original CRLF/BOM/indent handling this also strips paste-time
/// pollution that can never occur in a real key file: zero-width characters,
/// `<br>` tags from web-page copies, trailing whitespace on marker lines,
/// smart dashes, and whitespace inside base64 body lines (terminal copy that
/// re-wrapped the text). Marker lines are rebuilt into their canonical
/// `-----BEGIN … -----` form. No key semantics change: directive lines such
/// as `DEK-Info:` are preserved as-is.
fn normalize_private_key_text(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let normalized = normalized.strip_prefix('\u{feff}').unwrap_or(&normalized);
    let cleaned = strip_invisible_paste_artifacts(normalized);
    let mut rebuilt: Vec<String> = Vec::new();
    let mut in_pem_body = false;
    for line in cleaned.split('\n') {
        let trimmed = line.trim();
        // Drop leading blank/indent-only lines, like the previous whole-text
        // trim_start did.
        if rebuilt.is_empty() && trimmed.is_empty() {
            continue;
        }
        if looks_like_marker_line(trimmed) {
            rebuilt.push(normalize_pem_marker_line(trimmed));
            in_pem_body = trimmed.contains("BEGIN");
            continue;
        }
        if in_pem_body {
            let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
            if !compact.is_empty() && compact.chars().all(is_pem_base64_char) {
                rebuilt.push(compact);
                continue;
            }
        }
        rebuilt.push(trimmed.to_string());
    }
    // Trailing per-line whitespace is already gone; keep the original tail
    // (including its final newline) so the resolved text stays byte-identical
    // apart from the pollution fixes.
    rebuilt.join("\n")
}

/// Removes characters and tags that only arrive via rich-text or web-page
/// copying: zero-width space/joiners, stray mid-text BOMs, and `<br>` tags
/// in any letter case. A valid key file never contains any of them, so the
/// removal cannot alter real key content.
fn strip_invisible_paste_artifacts(text: &str) -> String {
    let filtered: String = text
        .chars()
        .filter(|c| !matches!(c, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{feff}'))
        .collect();
    // ASCII folding only: Unicode lowercasing can change byte lengths (e.g.
    // `İ`), which would shift the mask offsets and corrupt the removals —
    // the tags themselves are pure ASCII.
    let lower = filtered.to_ascii_lowercase();
    let mut remove = vec![false; filtered.len()];
    for tag in ["<br />", "<br/>", "<br>"] {
        let mut from = 0;
        while let Some(offset) = lower[from..].find(tag) {
            let start = from + offset;
            for byte in remove.iter_mut().skip(start).take(tag.len()) {
                *byte = true;
            }
            from = start + tag.len();
        }
    }
    let mut out = String::with_capacity(filtered.len());
    for (index, c) in filtered.char_indices() {
        if !remove[index] {
            out.push(c);
        }
    }
    out
}

/// ASCII base64 alphabet plus the padding sign, as PEM bodies use it.
fn is_pem_base64_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '/' || c == '+' || c == '='
}

/// Marker-line detection that also accepts smart dashes, which rich-text
/// editors substitute for the ASCII hyphens of `-----BEGIN … -----`.
fn looks_like_marker_line(line: &str) -> bool {
    let starts_with_dash = line
        .chars()
        .next()
        .is_some_and(|c| matches!(c, '-' | '\u{2013}' | '\u{2014}' | '\u{2212}'));
    starts_with_dash && (line.contains("BEGIN") || line.contains("END"))
}

/// Rebuilds a PEM begin/end marker into the canonical five-dash form, fixing
/// smart dashes, doubled inner spaces, and trailing whitespace, all of which
/// make `russh`'s exact marker match fail with `Could not read key`.
fn normalize_pem_marker_line(line: &str) -> String {
    let ascii_dashes: String = line
        .chars()
        .map(|c| match c {
            '\u{2013}' | '\u{2014}' | '\u{2212}' => '-',
            other => other,
        })
        .collect();
    let mut collapsed = String::with_capacity(ascii_dashes.len());
    let mut previous_was_space = false;
    for c in ascii_dashes.chars() {
        if c.is_whitespace() {
            if !previous_was_space {
                collapsed.push(' ');
                previous_was_space = true;
            }
        } else {
            collapsed.push(c);
            previous_was_space = false;
        }
    }
    collapsed.trim().to_string()
}

/// Detects the one-line authorized-keys form and PEM public/certificate
/// envelopes so a pasted public key is reported as such instead of as an
/// opaque decode failure.
fn looks_like_public_key(text: &str) -> bool {
    let trimmed = text.trim_start();
    for header in [
        "-----BEGIN PUBLIC KEY-----",
        "-----BEGIN OPENSSH PUBLIC KEY-----",
        "-----BEGIN SSH2 PUBLIC KEY-----",
        "-----BEGIN CERTIFICATE-----",
    ] {
        if trimmed.contains(header) {
            return true;
        }
    }
    let first = trimmed.lines().next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let (Some(kind), Some(blob)) = (parts.next(), parts.next()) else {
        return false;
    };
    let looks_like_algorithm = kind.starts_with("ssh-")
        || kind.starts_with("ecdsa-")
        || kind.starts_with("sk-ssh-")
        || kind.starts_with("sk-ecdsa-");
    looks_like_algorithm && blob.len() >= 40 && blob.chars().all(is_pem_base64_char)
}

fn has_html_escaped_entities(text: &str) -> bool {
    text.contains("&lt;")
        || text.contains("&gt;")
        || text.contains("&quot;")
        || text.contains("&amp;")
}

/// Turns a raw `decode_secret_key` failure into an actionable message while
/// always preserving the underlying decoder error verbatim (never swallow
/// detail). Classification is a pure function of the key text and the error,
/// so tests cover every branch without an SSH server. This only rewords the
/// failure — authentication flow, passphrase handling, and decoding itself
/// are untouched.
fn private_key_decode_failure(
    key_text: &str,
    error: &russh::keys::Error,
    passphrase_provided: bool,
) -> String {
    fn detailed(guidance: &str, error: &russh::keys::Error) -> String {
        format!("Failed to decode SSH private key: {guidance} (decoder error: {error})")
    }
    let raw = error.to_string();
    if key_text.contains("PuTTY-User-Key-File-") {
        if matches!(error, russh::keys::Error::KeyIsEncrypted) || raw.contains("encrypted") {
            return detailed(
                "this PuTTY PPK key is encrypted; fill in the private key passphrase field \
                 for this connection, then reconnect",
                error,
            );
        }
        if raw.contains("MAC") {
            return detailed(
                "the PuTTY PPK did not verify — the passphrase appears to be incorrect, or \
                 the file is damaged; check the private key passphrase field or re-export \
                 the key from PuTTYgen",
                error,
            );
        }
        return detailed(
            "this PuTTY PPK file could not be parsed; export it from PuTTYgen again \
             (Conversions, Export OpenSSH key) and paste the OpenSSH-format key",
            error,
        );
    }
    if looks_like_public_key(key_text) {
        return detailed(
            "the pasted text looks like a PUBLIC key or certificate, not a private key; \
             paste the matching private key file contents, including the \
             -----BEGIN … PRIVATE KEY----- and -----END … PRIVATE KEY----- lines",
            error,
        );
    }
    if matches!(error, russh::keys::Error::KeyIsEncrypted) {
        return detailed(
            "this private key is encrypted; fill in the private key passphrase field for \
             this connection, then reconnect",
            error,
        );
    }
    if raw.contains("PKCS#5 algorithm") && raw.contains("unsupported") {
        return detailed(
            "the encrypted PKCS#8 key uses a PBKDF2 variant this decoder does not \
             support; re-export the key in OpenSSH format (ssh-keygen -p -f <keyfile>) \
             or without a passphrase",
            error,
        );
    }
    if key_text.contains("-----BEGIN EC PRIVATE KEY-----") && raw.starts_with("Der:") {
        return detailed(
            "legacy 'EC PRIVATE KEY' (SEC1) PEM is not supported by this decoder; convert \
             the key once (ssh-keygen -p -f <keyfile>, or openssl pkcs8 -topk8 -nocrypt \
             -in <keyfile>) and paste the converted key",
            error,
        );
    }
    if passphrase_provided
        && (raw.contains("cryptographic error") || raw.contains("Unpad") || raw.contains("MAC"))
    {
        return detailed(
            "the key did not decrypt with the stored passphrase — check or update the \
             private key passphrase field, or the key file is damaged",
            error,
        );
    }
    if raw.contains("Base64 decoding error") {
        return detailed(
            "the key body is not valid base64 — the text was probably truncated or \
             mangled while copying; re-copy the complete key from the original file",
            error,
        );
    }
    if matches!(error, russh::keys::Error::CouldNotReadKey) {
        if has_html_escaped_entities(key_text) {
            return detailed(
                "the text looks HTML-escaped (&lt;, &quot;, …); copy the key from the \
                 original file as plain text, not from a web page or chat window",
                error,
            );
        }
        if key_text.contains("-----BEGIN") {
            return detailed(
                "a PEM header was found but not in a recognizable form — the key was \
                 probably mangled by rich-text copy (altered dashes or extra characters); \
                 re-copy the key from the original file",
                error,
            );
        }
        return detailed(
            "no PEM private-key header (-----BEGIN … PRIVATE KEY-----) was found; paste \
             the complete key file contents, including the BEGIN and END lines",
            error,
        );
    }
    detailed("the key could not be decoded", error)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth_failure(remaining: &[MethodKind], partial_success: bool) -> AuthResult {
        let mut methods = MethodSet::empty();
        for kind in remaining {
            methods.push(*kind);
        }
        AuthResult::Failure {
            remaining_methods: methods,
            partial_success,
        }
    }

    fn method_set(kinds: &[MethodKind]) -> MethodSet {
        MethodSet::from(kinds)
    }

    #[test]
    fn method_offered_reads_only_the_server_advertised_set() {
        let offered = auth_failure(&[MethodKind::KeyboardInteractive], false);
        assert!(method_offered(&offered, MethodKind::KeyboardInteractive));
        // A method the server did not advertise must never be tried — blind
        // retries trip MaxAuthTries.
        assert!(!method_offered(&offered, MethodKind::Password));
        assert!(!method_offered(&offered, MethodKind::PublicKey));
    }

    #[test]
    fn method_offered_is_false_for_success_and_empty_advertisements() {
        assert!(!method_offered(&AuthResult::Success, MethodKind::Password));
        assert!(!method_offered(
            &auth_failure(&[], false),
            MethodKind::KeyboardInteractive
        ));
    }

    #[test]
    fn auth_partial_success_only_fires_when_the_server_flags_it() {
        // Bastion/PAM 2FA shape: first factor accepted, second demanded.
        assert!(auth_partial_success(&auth_failure(
            &[MethodKind::KeyboardInteractive],
            true
        )));
        assert!(!auth_partial_success(&auth_failure(
            &[MethodKind::Password],
            false
        )));
        assert!(!auth_partial_success(&AuthResult::Success));
    }

    #[test]
    fn reconcile_advertised_requires_both_advertisements_to_list_the_method() {
        // The none probe advertises password + KI; after the password step
        // the server only allows KI: both sets list KI -> allowed; password
        // was taken away by the step advertisement -> not retried.
        let none = method_set(&[MethodKind::Password, MethodKind::KeyboardInteractive]);
        let step = auth_failure(&[MethodKind::KeyboardInteractive], true);
        assert!(reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::KeyboardInteractive
        ));
        assert!(!reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::Password
        ));
    }

    #[test]
    fn reconcile_advertised_lets_the_none_probe_veto_later_methods() {
        // Strict server: the none probe advertises publickey only. Even when
        // the step advertisement allows password/KI, they must not be blind-
        // tried.
        let none = method_set(&[MethodKind::PublicKey]);
        let step = auth_failure(&[MethodKind::Password, MethodKind::KeyboardInteractive], false);
        assert!(!reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::Password
        ));
        assert!(!reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::KeyboardInteractive
        ));
    }

    #[test]
    fn reconcile_advertised_takes_the_stricter_side_on_conflicting_sets() {
        let none = method_set(&[MethodKind::Password]);
        let step = auth_failure(&[MethodKind::KeyboardInteractive], true);
        assert!(!reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::Password
        ));
        assert!(!reconcile_advertised(
            Some(&none),
            &step,
            MethodKind::KeyboardInteractive
        ));
    }

    #[test]
    fn reconcile_advertised_fails_open_without_a_none_advertisement() {
        // Abnormal shape (no none advertisement) -> fall back to the
        // per-step gate only.
        let step = auth_failure(&[MethodKind::Password], false);
        assert!(reconcile_advertised(None, &step, MethodKind::Password));
        assert!(!reconcile_advertised(
            None,
            &step,
            MethodKind::KeyboardInteractive
        ));
        assert!(!reconcile_advertised(
            None,
            &AuthResult::Success,
            MethodKind::Password
        ));
    }

    #[test]
    fn advertised_methods_maps_empty_and_non_failure_shapes_to_none() {
        // russh also produces Failure{empty set} when the transport dies:
        // an empty set carries no information and must not gate the login.
        assert!(advertised_methods(&auth_failure(&[], false)).is_none());
        assert!(advertised_methods(&AuthResult::Success).is_none());
        let rejection = auth_failure(&[MethodKind::Password], true);
        let none = advertised_methods(&rejection)
            .expect("a non-empty rejection carries the advertisement");
        assert!(none.contains(&MethodKind::Password));
    }

    #[test]
    fn advertisement_rejection_message_keeps_the_base_text_and_appends_the_set() {
        let base = "SSH server did not advertise password or keyboard-interactive authentication; refusing to send the password";
        assert_eq!(advertisement_rejection_message(None), base);
        let none = method_set(&[MethodKind::PublicKey]);
        let message = advertisement_rejection_message(Some(&none));
        assert!(message.starts_with(base));
        assert!(message.contains("publickey"));
    }

    #[test]
    fn password_classifier_matches_wording_not_noise() {
        for prompt in [
            "Password: ",
            "Please enter your password",
            "Passphrase:",
            "pass phrase",
            "Passcode: ",
        ] {
            assert!(prompt_asks_for_password(prompt), "prompt: {prompt:?}");
        }
        // ANSI control sequences never flip the classification.
        assert!(prompt_asks_for_password("\x1b[1mPassword:\x1b[0m "));
        // Anything else must not receive the stored password.
        assert!(!prompt_asks_for_password("[OTP Code]: "));
        assert!(!prompt_asks_for_password("Verification code: "));
        assert!(!prompt_asks_for_password(""));
        assert!(!prompt_asks_for_password("   "));
    }

    #[test]
    fn sanitize_prompt_hint_strips_ansi_and_caps_length() {
        assert_eq!(sanitize_prompt_hint("\x1b[31mOTP\x1b[0m code"), "OTP code");
        assert_eq!(sanitize_prompt_hint("  padded  "), "padded");
        assert_eq!(sanitize_prompt_hint("a\rb"), "a\nb");
        let long = "x".repeat(MAX_PROMPT_HINT_LEN + 100);
        assert_eq!(sanitize_prompt_hint(&long).len(), MAX_PROMPT_HINT_LEN);
    }

    #[test]
    fn keyboard_interactive_manual_challenge_joins_unique_parts() {
        // Whole-part dedupe (reference semantics): identical parts collapse,
        // distinct parts join with a newline.
        let challenge = keyboard_interactive_manual_challenge("ctx", "ctx");
        assert_eq!(challenge, "ctx");
        let challenge = keyboard_interactive_manual_challenge("ctx", "prompt");
        assert_eq!(challenge, "ctx\nprompt");
    }

    #[test]
    fn normalize_private_key_text_fixes_wrapped_and_padded_bodies() {
        // Terminal copies re-wrap base64 lines and pad them with spaces; the
        // body is compacted back to the same decodable key.
        let wrapped = OPENSSH_ED25519_PLAIN
            .lines()
            .map(|line| {
                if line.starts_with("-----") {
                    line.to_string()
                } else {
                    format!("  {} ", line)
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        let normalized = normalize_private_key_text(&wrapped);
        assert!(decode_secret_key(&normalized, None).is_ok());
    }

    #[test]
    fn normalize_private_key_text_fixes_windows_and_paste_artifacts() {
        let key = format!(
            "\u{feff}  \r\n{}",
            OPENSSH_ED25519_PLAIN.replace('\n', "\r\n")
        );
        let normalized = normalize_private_key_text(&key);
        assert!(normalized.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----\n"));
        assert!(!normalized.contains('\r'));
        assert!(
            decode_secret_key(&normalized, None).is_ok(),
            "normalized text must still decode"
        );
    }

    #[test]
    fn normalize_private_key_text_drops_smart_dashes_and_br_tags() {
        // Rich-text copies swap ASCII dashes for smart dashes and drop <br>
        // tags between lines; neither survives normalization.
        let mangled = OPENSSH_ED25519_PLAIN
            .replace(
                "-----BEGIN OPENSSH PRIVATE KEY-----",
                "\u{2014}\u{2013}\u{2212}\u{2014}\u{2013}BEGIN OPENSSH PRIVATE KEY\u{2014}\u{2013}\u{2212}\u{2014}\u{2013}",
            )
            .replace(
                "-----END OPENSSH PRIVATE KEY-----",
                "\u{2014}\u{2013}\u{2212}\u{2014}\u{2013}END OPENSSH PRIVATE KEY\u{2014}\u{2013}\u{2212}\u{2014}\u{2013}",
            )
            .replace('\n', "<br>\n");
        let normalized = normalize_private_key_text(&mangled);
        assert!(normalized.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert!(normalized.ends_with("-----END OPENSSH PRIVATE KEY-----"));
        assert!(decode_secret_key(&normalized, None).is_ok());
    }

    #[test]
    fn private_key_decode_failure_names_public_keys_and_encrypted_keys() {
        let public = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB1234567890abcdefghijklmnopqrstuvwxyz me@host";
        let message = private_key_decode_failure(
            public,
            &russh::keys::Error::CouldNotReadKey,
            false,
        );
        assert!(message.contains("PUBLIC key"));

        let message = private_key_decode_failure(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
            &russh::keys::Error::KeyIsEncrypted,
            false,
        );
        assert!(message.contains("passphrase field"));

        // An encrypted key asks for a passphrase whether or not one was
        // stored (reference branch order); the wrong-passphrase guidance only
        // fires for decrypt failures on a decodable envelope.
        let message = private_key_decode_failure(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
            &russh::keys::Error::KeyIsEncrypted,
            true,
        );
        assert!(message.contains("passphrase field"));

        let wrong_passphrase = russh::keys::Error::IO(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "MAC mismatch",
        ));
        let message = private_key_decode_failure(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
            &wrong_passphrase,
            true,
        );
        assert!(message.contains("stored passphrase"));

        let html = "-----BEGIN OPENSSH PRIVATE KEY-----&lt;br&gt;\nabc";
        let message = private_key_decode_failure(html, &russh::keys::Error::CouldNotReadKey, false);
        assert!(message.contains("HTML-escaped"));
    }

    /// Upstream ssh-key test fixture (user@example.com, no passphrase); a
    /// discarded public fixture, never a real credential.
    const OPENSSH_ED25519_PLAIN: &str = "\
-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACDkhRLM2wxmY826/LvkQeMRNf9pptlryFMSddhmTmhSrwAAAJiaGi/pmhov
6QAAAAtzc2gtZWQyNTUxOQAAACDkhRLM2wxmY826/LvkQeMRNf9pptlryFMSddhmTmhSrw
AAAEA41GJvRrU3mTnSyjUyLinDInc6VUNdHcvGr1te4YW7S+SFEszbDGZjzbr8u+RB4xE1
/2mm2WvIUxJ12GZOaFKvAAAADm1hdHJpeC1lZDI1NTE5AQIDBAUGBw==
-----END OPENSSH PRIVATE KEY-----";
}
