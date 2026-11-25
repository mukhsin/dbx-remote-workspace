// Extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright
// (c) 2026 jinpy.he). Modified from original: terminal/PTY, port forwarding,
// X11, sudo, MCP auto-trust and the workbench `connection/challenge` event
// fallback are cut (out of M1 scope); the host-key challenge rides only the
// Host API 1.1 `host/requestUserInput` dialog, an unknown key is learned
// (TOFU) whenever the user accepts it per FR-1.5, the algorithm negotiation
// table moved in from ssh_algorithms.rs, and the jump chain dials its first
// hop at the first jump host's own address. The reference dials the first hop
// at the DBX runtime endpoint because its jump configs arrive host-resolved
// (tunnel_profiles); this sidecar owns the chain itself, so dialing the
// target endpoint with jump credentials would authenticate to the wrong
// server. The no-jump direct dial still prefers the runtime endpoint.

use std::borrow::Cow;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dbx_plugin_sdk::{
    host_client, PluginError, UserInputAnswer, UserInputOption, UserInputPrompt,
    HOST_REQUEST_USER_INPUT_FEATURE, HOST_REQUEST_USER_INPUT_METHOD,
};
use russh::client::{self, Handle};
use russh::keys::ssh_key::HashAlg;
use russh::{cipher, kex, mac, MethodKind, Preferred};
use tokio::time::Instant;

use crate::model::{AuthMethod, ConnectionProfile};
use crate::ssh::authentication::{
    advertised_methods, auth_partial_success, authenticate_keyboard_interactive,
    authenticate_password_or_interactive, authenticate_private_key_result, method_offered,
};
use crate::ssh::known_hosts::{HostKeyState, HostKeyVerifier};
use crate::ssh::proxy::DialTarget;

/// Returns the negotiation set every connection offers. russh's modern
/// defaults stay first so a capable server never negotiates anything weaker,
/// and the algorithms its defaults omit (SHA-1 MACs, SHA-1 DH groups, CBC,
/// 3DES) are appended at the tail, weakest last, for legacy appliances.
/// Fixed DH groups precede GEX-SHA1 because the GEX group-size floor can
/// abort a handshake against appliances whose largest moduli are smaller
/// than the requested minimum.
pub(crate) fn preferred() -> Preferred {
    let mut preferred = Preferred::default();
    preferred.mac = append_unique(
        preferred.mac.as_ref(),
        &[mac::HMAC_SHA1_ETM, mac::HMAC_SHA1],
    );
    preferred.kex = append_unique(
        preferred.kex.as_ref(),
        &[kex::DH_G14_SHA1, kex::DH_GEX_SHA1, kex::DH_G1_SHA1],
    );
    preferred.cipher = append_unique(
        preferred.cipher.as_ref(),
        &[
            cipher::AES_256_CBC,
            cipher::AES_192_CBC,
            cipher::AES_128_CBC,
            cipher::TRIPLE_DES_CBC,
        ],
    );
    preferred
}

fn append_unique<T: Copy + PartialEq>(base: &[T], additions: &[T]) -> Cow<'static, [T]> {
    let mut values = base.to_vec();
    for &addition in additions {
        if !values.contains(&addition) {
            values.push(addition);
        }
    }
    Cow::Owned(values)
}

/// Builds the client negotiation config for one connection. DH GEX group
/// bounds mirror ssh(1)'s 2048/3072/8192 because russh's 3072-bit default
/// minimum rejects appliances whose largest moduli are 2048 bits, and russh
/// aborts the handshake when the returned prime falls outside these bounds.
fn ssh_client_config(connection: &ConnectionProfile) -> client::Config {
    client::Config {
        nodelay: true,
        keepalive_interval: (connection.keepalive_interval_secs > 0)
            .then(|| Duration::from_secs(connection.keepalive_interval_secs)),
        keepalive_max: 3,
        preferred: preferred(),
        gex: client::GexParams::new(2048, 3072, 8192).expect("static GEX bounds are valid"),
        ..Default::default()
    }
}

/// Translates the opaque handshake errors legacy appliances produce into a
/// hint that names the likely device gap, without pretending the cause is
/// certain (russh reports several KEX framing failures as `KexInit` too).
fn dial_error_message(error: russh::Error) -> String {
    let base = format!("SSH connection failed: {error}");
    match error {
        russh::Error::KexInit => format!(
            "{base}. The server aborted key exchange; on legacy appliances this \
             usually means its DH moduli are smaller than the requested group \
             size (2048-bit minimum) or it only offers algorithms this client \
             does not implement"
        ),
        russh::Error::UnknownKey => format!(
            "{base}. The server's host key is not in the known_hosts store and was \
             not confirmed for this connection; the key changed, the confirmation \
             dialog was declined, or the DBX host cannot show it (Host API 1.1 \
             required)"
        ),
        _ => base,
    }
}

/// Host-key challenges wait up to this long for a decision; the value also
/// caps how far the dial deadline may be pushed out while a challenge runs.
pub(crate) const HOST_KEY_CHALLENGE_WAIT: Duration = Duration::from_secs(300);

/// Whether the attached DBX host advertised the Host API 1.1 user-input
/// dialog. The host sends the dot form; the slash form appears in docs, so
/// accept both when gating.
fn host_supports_user_input() -> bool {
    host_client()
        .map(|client| {
            client.supports(HOST_REQUEST_USER_INPUT_FEATURE)
                || client.supports(HOST_REQUEST_USER_INPUT_METHOD)
        })
        .unwrap_or(false)
}

/// Seam between the broker and Host API 1.1; tests script it instead of a
/// live host process.
pub(crate) trait HostPromptGateway: Send + Sync {
    fn supports_request_user_input(&self) -> bool;
    fn request_user_input(&self, prompt: &UserInputPrompt) -> Result<UserInputAnswer, PluginError>;
}

struct SdkHostPromptGateway;

impl HostPromptGateway for SdkHostPromptGateway {
    fn supports_request_user_input(&self) -> bool {
        host_supports_user_input()
    }

    fn request_user_input(&self, prompt: &UserInputPrompt) -> Result<UserInputAnswer, PluginError> {
        match host_client() {
            Some(client) => client.request_user_input(prompt),
            None => Err(PluginError::new(
                -32000,
                "Host API is unavailable: the plugin server is not running",
            )),
        }
    }
}

/// Routes one-time questions (host-key confirmation, keyboard-interactive
/// MFA) to the user through the host's dialog. Every answer is used once and
/// never persisted. When the host cannot serve a dialog, callers fail
/// closed: an unknown host key is rejected, an MFA question is left
/// unanswered.
#[derive(Clone)]
pub(crate) struct PromptBroker {
    gateway: Arc<dyn HostPromptGateway>,
    /// Sticky mark that a Host API 1.1 dialog took (or is still taking) a
    /// challenge: `connection/test` extends its mirrored dial budget once
    /// while a dialog may still be open.
    host_dialog_used: Arc<AtomicBool>,
}

impl Default for PromptBroker {
    fn default() -> Self {
        Self {
            gateway: Arc::new(SdkHostPromptGateway),
            host_dialog_used: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl PromptBroker {
    /// Test-only seam injection; production brokers use `Default`.
    #[cfg(test)]
    pub(crate) fn with_gateway(gateway: Arc<dyn HostPromptGateway>) -> Self {
        Self {
            gateway,
            ..Self::default()
        }
    }

    /// One clear entry for the sticky dialog mark so every new probe starts
    /// from a clean slate.
    pub(crate) fn clear_dialog_used(&self) {
        self.host_dialog_used.store(false, Ordering::Relaxed);
    }

    pub(crate) fn dialog_was_used(&self) -> bool {
        self.host_dialog_used.load(Ordering::Relaxed)
    }

    /// Asks the user to confirm an unknown host key. `Some(true)` means the
    /// key was confirmed (the caller learns it), `Some(false)` an explicit
    /// rejection, `None` no answer at all (timeout, unavailable dialog);
    /// every non-confirming outcome must reject the key.
    pub(crate) async fn request_host_key_decision(
        &self,
        host: &str,
        port: u16,
        key_type: &str,
        fingerprint: &str,
    ) -> Option<bool> {
        if !self.gateway.supports_request_user_input() {
            return None;
        }
        match self.request_host_key_via_gateway(host, port, key_type, fingerprint).await {
            Ok(decision) => decision,
            // Unavailable dialog, over-limit fields, or "did not answer"
            // timeout: all fail closed instead of guessing trust.
            Err(_) => None,
        }
    }

    /// The gateway call blocks until the user answers, so it runs on the
    /// blocking pool: the dispatch worker stays free and the enclosing
    /// `connection/test` budget can observe the wait and re-arm while the
    /// dialog is open (the host pauses its own RPC deadline meanwhile).
    async fn request_host_key_via_gateway(
        &self,
        host: &str,
        port: u16,
        key_type: &str,
        fingerprint: &str,
    ) -> Result<Option<bool>, PluginError> {
        // The host caps the title at 200 and the prompt at 2000 chars; a
        // near-limit FQDN shrinks here instead of coming back as -32602.
        let title: String = format!("SSH host key: {host}:{port}")
            .chars()
            .take(200)
            .collect();
        let prompt_text: String = format!(
            "The authenticity of host {host}:{port} can't be established.\n\
             Key type: {key_type}\n\
             SHA-256 fingerprint: {fingerprint}\n\
             Trust this host and continue connecting?"
        )
        .chars()
        .take(2000)
        .collect();
        let prompt = UserInputPrompt::choice(
            prompt_text,
            vec![UserInputOption {
                value: "trust".to_string(),
                label: "Trust and continue".to_string(),
            }],
        )
        .with_title(title)
        .with_timeout_secs(HOST_KEY_CHALLENGE_WAIT.as_secs());
        // Mark before parking on the answer: `connection/test` re-arms its
        // budget on this flag while the dialog is still open.
        self.host_dialog_used.store(true, Ordering::Relaxed);
        let gateway = Arc::clone(&self.gateway);
        let answer =
            match tokio::task::spawn_blocking(move || gateway.request_user_input(&prompt)).await {
                Ok(Ok(answer)) => answer,
                Ok(Err(error)) => return Err(error),
                // The blocking task died without an answer; fail closed.
                Err(error) => {
                    return Err(PluginError::new(
                        -32000,
                        format!("host dialog task failed: {error}"),
                    ));
                }
            };
        Ok(Some(
            // Only an explicit trust value grants it; a missing or unknown
            // value (and any non-submit action) is a rejection: never guess.
            match (answer.action.as_str(), answer.value.as_deref()) {
                ("submit", Some("trust")) => true,
                _ => false,
            },
        ))
    }

    /// Asks the user for one keyboard-interactive answer without persisting
    /// it. Used for an answer that stayed empty after the automatic password
    /// pass (hardware tokens, SMS codes, custom MFA wording). `Ok(None)`
    /// means no dialog was available; the caller leaves the answer empty so
    /// the server can re-prompt or fail.
    pub(crate) async fn request_keyboard_interactive_answer(
        &self,
        host: &str,
        port: u16,
        username: &str,
        challenge: String,
    ) -> Result<Option<String>, String> {
        if !self.gateway.supports_request_user_input() {
            return Ok(None);
        }
        let title: String = format!("SSH verification: {username}@{host}:{port}")
            .chars()
            .take(200)
            .collect();
        let challenge = if challenge.trim().is_empty() {
            "The server requires additional verification for this login.".to_string()
        } else {
            challenge
        };
        let prompt_text: String = format!(
            "Enter the verification the server is asking for. This answer is used \
             once and never saved.\n\nServer prompt:\n{challenge}"
        )
        .chars()
        .take(2000)
        .collect();
        let prompt = UserInputPrompt::secret(prompt_text)
            .with_title(title)
            .with_timeout_secs(HOST_KEY_CHALLENGE_WAIT.as_secs());

        // `connection/test` mirrors the host's short RPC deadline. Mark the
        // dialog before waiting so the outer probe can extend its budget
        // just as it already does for host-key confirmation.
        let dialog_was_already_used = self.host_dialog_used.swap(true, Ordering::Relaxed);
        let gateway = Arc::clone(&self.gateway);
        let answer =
            match tokio::task::spawn_blocking(move || gateway.request_user_input(&prompt)).await {
                Ok(Ok(answer)) => answer,
                Ok(Err(error)) if Self::host_prompt_unavailable(&error) => {
                    if !dialog_was_already_used {
                        self.host_dialog_used.store(false, Ordering::Relaxed);
                    }
                    return Ok(None);
                }
                Ok(Err(error)) => {
                    return Err(format!(
                        "SSH keyboard-interactive prompt failed: {}",
                        error.message
                    ));
                }
                Err(error) => {
                    return Err(format!(
                        "SSH keyboard-interactive prompt task failed: {error}"
                    ));
                }
            };

        match answer.action.as_str() {
            "submit" => match answer.value.filter(|value| !value.is_empty()) {
                Some(value) => Ok(Some(value)),
                None => Err("SSH keyboard-interactive answer was empty".to_string()),
            },
            "cancel" => Err("SSH keyboard-interactive authentication was cancelled".to_string()),
            "timeout" => {
                Err("SSH keyboard-interactive authentication prompt timed out".to_string())
            }
            _ => Err("SSH keyboard-interactive authentication received no answer".to_string()),
        }
    }

    /// Errors that mean "no usable dialog surface" rather than "no answer".
    /// -32601 unknown method (host predates Host API 1.1), -32602 invalid
    /// params, and -32001 when it is not the SDK's own "did not answer"
    /// timeout.
    fn host_prompt_unavailable(error: &PluginError) -> bool {
        error.code == -32601
            || error.code == -32602
            || (error.code == -32001 && !error.message.contains("did not answer"))
    }
}

/// Shared dial deadline. While a host-key challenge waits for the user, the
/// dial timeout budget is suspended so the SSH connect future is not killed
/// underneath the confirmation dialog.
#[derive(Default)]
pub(crate) struct DialDeadline {
    deadline_ms: std::sync::atomic::AtomicU64,
    challenge_pending: std::sync::atomic::AtomicBool,
}

impl DialDeadline {
    fn start(timeout: Duration) -> Arc<Self> {
        let state = Arc::new(Self::default());
        state.deadline_ms.store(
            Self::epoch_ms() + timeout.as_millis() as u64,
            Ordering::SeqCst,
        );
        state
    }

    fn epoch_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    }

    fn enter_challenge(&self, extra: Duration) {
        self.challenge_pending.store(true, Ordering::SeqCst);
        self.deadline_ms.store(
            Self::epoch_ms() + extra.as_millis() as u64,
            Ordering::SeqCst,
        );
    }

    fn exit_challenge(&self, timeout: Duration) {
        self.challenge_pending.store(false, Ordering::SeqCst);
        self.deadline_ms.store(
            Self::epoch_ms() + timeout.as_millis() as u64,
            Ordering::SeqCst,
        );
    }

    fn remaining(&self) -> Option<Duration> {
        let now = Self::epoch_ms();
        let deadline = self.deadline_ms.load(Ordering::SeqCst);
        deadline.checked_sub(now).map(Duration::from_millis)
    }
}

/// russh client handler for every hop of one connection: the only
/// host-key-verification boundary in the plugin.
pub(crate) struct SshClient {
    verifier: Arc<HostKeyVerifier>,
    prompts: PromptBroker,
    host: String,
    port: u16,
    /// Trust-on-first-use without a confirmation dialog (the profile's
    /// strict_host_key_checking = false). Keys still land in the
    /// known_hosts store and changes are still rejected.
    auto_trust: bool,
    dial_deadline: Arc<DialDeadline>,
    connect_timeout: Duration,
}

impl client::Handler for SshClient {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        match self
            .verifier
            .check(&self.host, self.port, server_public_key)
        {
            Ok(HostKeyState::Trusted) => Ok(true),
            Ok(HostKeyState::Unknown) => {
                eprintln!(
                    "[ssh] host-key unknown {}:{} (auto_trust={})",
                    self.host, self.port, self.auto_trust
                );
                if self.auto_trust {
                    if let Err(error) =
                        self.verifier
                            .learn(&self.host, self.port, server_public_key)
                    {
                        eprintln!("[ssh] failed to record host key: {error}");
                    }
                    return Ok(true);
                }
                // The user may take arbitrarily long to confirm the
                // fingerprint; that wait must not consume the dial timeout.
                self.dial_deadline
                    .enter_challenge(HOST_KEY_CHALLENGE_WAIT + self.connect_timeout);
                eprintln!("[ssh] host-key challenge raised, waiting for user decision");
                let decision = self
                    .prompts
                    .request_host_key_decision(
                        &self.host,
                        self.port,
                        &server_public_key.algorithm().to_string(),
                        &server_public_key.fingerprint(HashAlg::Sha256).to_string(),
                    )
                    .await;
                self.dial_deadline.exit_challenge(self.connect_timeout);
                let Some(accepted) = decision else {
                    return Ok(false);
                };
                if !accepted {
                    return Ok(false);
                }
                // TOFU: the confirmed key is persisted so later connections
                // reject a changed key outright (FR-1.5).
                if let Err(error) =
                    self.verifier
                        .learn(&self.host, self.port, server_public_key)
                {
                    eprintln!(
                        "[ssh] failed to persist host key for {}:{}: {error}",
                        self.host, self.port
                    );
                }
                Ok(true)
            }
            Err(error) => {
                // A changed key is a possible man-in-the-middle: reject
                // outright, never prompt around it (FR-1.5).
                eprintln!(
                    "[ssh] host key CHANGED for {}:{}: {error}",
                    self.host, self.port
                );
                Err(russh::Error::from(error))
            }
        }
    }
}

/// Dials the ProxyJump chain (if any) and returns the authenticated target
/// handle plus the jump-host handles that must stay alive for the target
/// tunnel to keep working. Ported from tiny-rdm's dialThroughJump.
pub(crate) async fn connect_authenticated(
    connection: &ConnectionProfile,
    known_hosts_path: &Path,
    prompts: &PromptBroker,
) -> Result<(Handle<SshClient>, Vec<Handle<SshClient>>), String> {
    let mut jump_handles = Vec::new();
    // The chain's first TCP dial goes to its first hop; without jumps the
    // host-provided runtime endpoint (DBX web/docker tunnel) wins over the
    // plain host:port.
    let mut dial = match connection.jump_hosts.first() {
        Some(first) => DialTarget::Tcp((first.host.clone(), first.port)),
        None => DialTarget::Tcp((connection.runtime_host.clone(), connection.runtime_port)),
    };
    for (position, jump) in connection.jump_hosts.iter().enumerate() {
        let jump_profile = jump.to_profile(
            &format!("jump-{}-{}", position + 1, connection.id),
            connection.connect_timeout_secs,
            connection.keepalive_interval_secs,
        );
        let handle = dial_and_authenticate(&jump_profile, dial, known_hosts_path, prompts)
            .await
            .map_err(|error| {
                format!(
                    "Jump host #{} ({}:{}) failed: {error}",
                    position + 1,
                    jump.host,
                    jump.port
                )
            })?;
        // The next hop dials through a direct-tcpip channel on this jump.
        let next = if position + 1 < connection.jump_hosts.len() {
            let target = &connection.jump_hosts[position + 1];
            (target.host.clone(), target.port)
        } else {
            (connection.host.clone(), connection.port)
        };
        dial = DialTarget::through_jump(&handle, &next.0, next.1).await?;
        jump_handles.push(handle);
    }
    let target = dial_and_authenticate(connection, dial, known_hosts_path, prompts).await?;
    Ok((target, jump_handles))
}

async fn dial_and_authenticate(
    connection: &ConnectionProfile,
    dial: DialTarget,
    known_hosts_path: &Path,
    prompts: &PromptBroker,
) -> Result<Handle<SshClient>, String> {
    // Match tiny-rdm: after 3 unanswered keepalive probes the connection is
    // declared dead so the workbench can reconnect.
    let config = Arc::new(ssh_client_config(connection));
    let verifier = Arc::new(HostKeyVerifier::new(known_hosts_path.to_path_buf()));
    let timeout = Duration::from_secs(connection.connect_timeout_secs);
    let dial_deadline = DialDeadline::start(timeout);
    let handler = SshClient {
        verifier,
        prompts: prompts.clone(),
        host: connection.host.clone(),
        port: connection.port,
        auto_trust: !connection.strict_host_key_checking,
        dial_deadline: dial_deadline.clone(),
        connect_timeout: timeout,
    };
    let timeout_message = || {
        format!(
            "SSH connection timed out after {} seconds",
            connection.connect_timeout_secs
        )
    };
    // The deadline is dynamic: a pending host-key challenge suspends the
    // dial timeout while the user studies the fingerprint dialog.
    let mut session = match dial {
        DialTarget::Tcp(address) => {
            let connect = client::connect(config, (address.0.as_str(), address.1), handler);
            connect_with_deadline(connect, &dial_deadline, timeout_message).await?
        }
        DialTarget::JumpStream(stream) => {
            let connect = client::connect_stream(config, stream, handler);
            connect_with_deadline(connect, &dial_deadline, timeout_message).await?
        }
    };

    let none = tokio::time::timeout(timeout, session.authenticate_none(&connection.username))
        .await
        .map_err(|_| "SSH authentication probe timed out".to_string())?
        .map_err(|error| format!("SSH auth probe failed: {error}"))?;
    if none.success() {
        return Ok(session);
    }

    // The none probe's server advertisement is the initial gate for the
    // password/keyboard-interactive method choice. An unavailable
    // advertisement (transport died mid-probe) falls back to per-step
    // gating; it never fail-closes the login.
    let advertised_none = advertised_methods(&none);

    match connection.authentication {
        AuthMethod::Password => {
            authenticate_password_or_interactive(
                &mut session,
                connection,
                advertised_none,
                &none,
                prompts,
            )
            .await?;
        }
        AuthMethod::PrivateKey => {
            let key_result = authenticate_private_key_result(&mut session, connection).await?;
            if !key_result.success() {
                // Key accepted, server still demands MFA (koko shape):
                // continue into keyboard-interactive. A plain rejection is
                // a key failure, never a silent password fallback.
                if auth_partial_success(&key_result)
                    && method_offered(&key_result, MethodKind::KeyboardInteractive)
                {
                    eprintln!(
                        "[ssh] auth: publickey partial success, continuing with keyboard-interactive"
                    );
                    authenticate_keyboard_interactive(&mut session, connection, true, prompts)
                        .await?;
                } else {
                    return Err("SSH private-key authentication was rejected".to_string());
                }
            }
        }
    }

    Ok(session)
}

/// Runs one dial future against the dynamic deadline: each poll window ends
/// at the current deadline, and a challenge that suspends the deadline
/// simply extends the next window.
async fn connect_with_deadline<F>(
    connect: F,
    dial_deadline: &Arc<DialDeadline>,
    timeout_message: impl Fn() -> String,
) -> Result<Handle<SshClient>, String>
where
    F: Future<Output = Result<Handle<SshClient>, russh::Error>>,
{
    tokio::pin!(connect);
    loop {
        let remaining = dial_deadline.remaining().ok_or_else(&timeout_message)?;
        match tokio::time::timeout_at(Instant::now() + remaining, &mut connect).await {
            Ok(result) => break result.map_err(dial_error_message),
            Err(_elapsed) => continue,
        }
    }
}

/// Verifies a `russh::Error` value describing a rejected server key while
/// asserting the mapped message keeps its guidance; the mapping is pure so
/// it is testable without a server.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    struct ScriptedGateway {
        supports: bool,
        answer: Result<UserInputAnswer, PluginError>,
        prompts_seen: std::sync::Mutex<Vec<Value>>,
    }

    impl ScriptedGateway {
        fn answering(answer: UserInputAnswer) -> Self {
            Self {
                supports: true,
                answer: Ok(answer),
                prompts_seen: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn failing(error: PluginError) -> Self {
            Self {
                supports: true,
                answer: Err(error),
                prompts_seen: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn prompts(&self) -> serde_json::Value {
            let seen = self.prompts_seen.lock().unwrap();
            serde_json::to_value(&*seen).unwrap()
        }
    }

    impl HostPromptGateway for ScriptedGateway {
        fn supports_request_user_input(&self) -> bool {
            self.supports
        }

        fn request_user_input(
            &self,
            prompt: &UserInputPrompt,
        ) -> Result<UserInputAnswer, PluginError> {
            self.prompts_seen
                .lock()
                .unwrap()
                .push(serde_json::to_value(prompt).unwrap());
            self.answer.clone()
        }
    }

    fn submitted(value: Option<&str>) -> UserInputAnswer {
        UserInputAnswer {
            action: "submit".into(),
            value: value.map(str::to_string),
        }
    }

    #[tokio::test]
    async fn host_key_decision_trusts_only_an_explicit_trust_answer() {
        let cases = [
            (submitted(Some("trust")), Some(true)),
            (submitted(Some("other")), Some(false)),
            (submitted(None), Some(false)),
            (
                UserInputAnswer {
                    action: "cancel".into(),
                    value: None,
                },
                Some(false),
            ),
        ];
        for (answer, expected) in cases {
            let gateway = Arc::new(ScriptedGateway::answering(answer));
            let broker = PromptBroker::with_gateway(gateway);
            let decision = broker
                .request_host_key_decision("example.test", 2222, "ssh-ed25519", "SHA256:abc")
                .await;
            assert_eq!(decision, expected);
        }
    }

    #[tokio::test]
    async fn host_key_decision_fails_closed_without_a_dialog() {
        let gateway = Arc::new(ScriptedGateway {
            supports: false,
            answer: Ok(submitted(Some("trust"))),
            prompts_seen: std::sync::Mutex::new(Vec::new()),
        });
        let broker = PromptBroker::with_gateway(gateway);
        let decision = broker
            .request_host_key_decision("example.test", 22, "ssh-ed25519", "SHA256:abc")
            .await;
        assert_eq!(decision, None);

        let broker =
            PromptBroker::with_gateway(Arc::new(ScriptedGateway::failing(PluginError::new(
                -32001,
                "Host did not answer 'host/requestUserInput' in time",
            ))));
        let decision = broker
            .request_host_key_decision("example.test", 22, "ssh-ed25519", "SHA256:abc")
            .await;
        assert_eq!(decision, None);
    }

    #[tokio::test]
    async fn host_key_prompt_carries_fingerprint_and_masks_the_dialog_budget() {
        let gateway = Arc::new(ScriptedGateway::answering(submitted(Some("trust"))));
        let broker = PromptBroker::with_gateway(gateway.clone());
        assert!(!broker.dialog_was_used());
        let decision = broker
            .request_host_key_decision("bastion.example", 2222, "ssh-ed25519", "SHA256:fingerprint")
            .await;
        assert_eq!(decision, Some(true));
        assert!(broker.dialog_was_used());
        let prompts = gateway.prompts();
        assert_eq!(prompts[0]["title"], "SSH host key: bastion.example:2222");
        assert!(prompts[0]["prompt"]
            .as_str()
            .unwrap()
            .contains("SHA-256 fingerprint: SHA256:fingerprint"));
        assert_eq!(prompts[0]["options"][0]["value"], "trust");
        // The SDK serializes prompt fields in camelCase for the host wire.
        assert_eq!(prompts[0]["timeoutSecs"], 300);
        // One-shot: the next probe starts clean.
        broker.clear_dialog_used();
        assert!(!broker.dialog_was_used());
    }

    #[tokio::test]
    async fn keyboard_interactive_answer_is_masked_and_single_use() {
        let gateway = Arc::new(ScriptedGateway::answering(submitted(Some("654321"))));
        let broker = PromptBroker::with_gateway(gateway.clone());
        let answer = broker
            .request_keyboard_interactive_answer(
                "example.test",
                22,
                "ops",
                "[OTP Code]: ".to_string(),
            )
            .await
            .unwrap();
        assert_eq!(answer.as_deref(), Some("654321"));
        let prompts = gateway.prompts();
        assert_eq!(prompts[0]["title"], "SSH verification: ops@example.test:22");
        assert_eq!(prompts[0]["echo"], false, "the MFA input must be masked");
        assert!(prompts[0]["prompt"].as_str().unwrap().contains("[OTP Code]: "));
    }

    #[test]
    fn host_prompt_unavailable_classifies_host_capability_errors() {
        assert!(PromptBroker::host_prompt_unavailable(&PluginError::new(
            -32601,
            "Method not found"
        )));
        assert!(PromptBroker::host_prompt_unavailable(&PluginError::new(
            -32602,
            "Invalid params"
        )));
        assert!(PromptBroker::host_prompt_unavailable(&PluginError::new(
            -32001,
            "no dialog surface"
        )));
        assert!(!PromptBroker::host_prompt_unavailable(&PluginError::new(
            -32001,
            "Host did not answer 'host/requestUserInput' in time"
        )));
        assert!(!PromptBroker::host_prompt_unavailable(&PluginError::new(
            -32000,
            "other"
        )));
    }

    #[tokio::test]
    async fn dial_deadline_suspends_while_a_challenge_waits() {
        let deadline = DialDeadline::start(Duration::from_millis(50));
        assert!(deadline.remaining().unwrap() <= Duration::from_millis(50));
        deadline.enter_challenge(HOST_KEY_CHALLENGE_WAIT);
        // While the user studies the dialog the budget is the challenge
        // window, not the original dial timeout.
        let remaining = deadline.remaining().unwrap();
        assert!(remaining > Duration::from_secs(290), "{remaining:?}");
        deadline.exit_challenge(Duration::from_secs(5));
        let remaining = deadline.remaining().unwrap();
        assert!(remaining <= Duration::from_secs(5), "{remaining:?}");
    }

    #[test]
    fn modern_defaults_stay_first_in_every_algorithm_list() {
        let actual = preferred();
        let defaults = Preferred::default();
        assert_eq!(
            &actual.mac.as_ref()[..defaults.mac.len()],
            defaults.mac.as_ref()
        );
        assert_eq!(
            &actual.kex.as_ref()[..defaults.kex.len()],
            defaults.kex.as_ref()
        );
        assert_eq!(
            &actual.cipher.as_ref()[..defaults.cipher.len()],
            defaults.cipher.as_ref()
        );
    }

    #[test]
    fn legacy_tail_appends_sha1_dh_cbc_and_3des_weakest_last() {
        let actual = preferred();
        assert_eq!(actual.mac.last(), Some(&mac::HMAC_SHA1));
        assert!(actual.mac.contains(&mac::HMAC_SHA1_ETM));
        assert!(actual.kex.contains(&kex::DH_G14_SHA1));
        assert!(actual.kex.contains(&kex::DH_GEX_SHA1));
        assert!(actual.kex.contains(&kex::DH_G1_SHA1));
        assert_eq!(actual.cipher.last(), Some(&cipher::TRIPLE_DES_CBC));
    }
}
