// Extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright
// (c) 2026 jinpy.he) — the SessionEntry / SharedTransportLease / open- /
// close-session semantics. Modified from original: the registry is keyed by
// connection id holding one authenticated transport per connection (the
// reference's PTY session table and multi-session reuse are later-milestone
// work), the transport teardown moved from the terminal read loop into the
// lease's final release, and every terminal/sudo/forward/metrics field is
// cut.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use russh::client::Handle;
use russh::Disconnect;
use serde_json::{json, Value};
use tokio::sync::RwLock as AsyncRwLock;

use crate::model::ConnectionProfile;
use crate::ssh::connection::{connect_authenticated, PromptBroker, SshClient};

/// State of one connection's SSH session as reported by `ssh/status`.
/// Never a boolean: failure carries its reason, closed is a first-class
/// state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionState {
    Connecting,
    Connected,
    Failed(String),
    Closed,
}

impl SessionState {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Failed(_) => "failed",
            Self::Closed => "closed",
        }
    }

    fn error(&self) -> Option<&str> {
        match self {
            Self::Failed(error) => Some(error.as_str()),
            _ => None,
        }
    }
}

/// Refcount of live users of one authenticated transport.
struct TransportLeaseCounter(AtomicUsize);

/// `#[allow(deprecated)]`: the newest stable renamed `fetch_update` to
/// `try_update` (cosmetic; semantics unchanged). Calling the new name would
/// hard-break every older rustc, so keep the old name until the toolchain
/// floor moves past the renaming release.
#[allow(deprecated)]
impl TransportLeaseCounter {
    fn new() -> Self {
        Self(AtomicUsize::new(1))
    }

    fn retain(&self) {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                value.checked_add(1)
            })
            .expect("SSH transport lease count overflow");
    }

    /// Returns true when the released use was the final one.
    fn release(&self) -> bool {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                value.checked_sub(1)
            })
            .expect("SSH transport lease released more than once")
            == 1
    }

    #[cfg(test)]
    fn count(&self) -> usize {
        self.0.load(Ordering::Acquire)
    }
}

/// The authenticated transport of one connection and its reference-counted
/// lifetime: the target handle plus every jump-host handle that must stay
/// alive for the target tunnel to keep working. Every live user of the
/// transport (the session registry today, an SFTP session or log reader in
/// later milestones) holds a use via `retain`; the final `release` closes
/// the whole chain. Closing while other holders exist is a plain decrement:
/// the transport stays alive for them and the closer never panics.
pub(crate) struct SharedTransportLease {
    uses: TransportLeaseCounter,
    target: Arc<Handle<SshClient>>,
    jump_chain: Vec<Arc<Handle<SshClient>>>,
}

impl SharedTransportLease {
    fn new(target: Arc<Handle<SshClient>>, jump_chain: Vec<Arc<Handle<SshClient>>>) -> Self {
        Self {
            uses: TransportLeaseCounter::new(),
            target,
            jump_chain,
        }
    }

    /// The authenticated target handle; the M2 SFTP client opens its
    /// subsystem channel on it. Later milestones (log readers) reuse the
    /// same seam.
    pub(crate) fn target(&self) -> &Arc<Handle<SshClient>> {
        &self.target
    }

    /// Reserves one more use of the transport; the M2 SFTP operations hold
    /// one for their duration so a concurrent `ssh/disconnect` is a plain
    /// decrement, never a panic, and the operation finishes on a live
    /// transport.
    pub(crate) fn retain(&self) {
        self.uses.retain();
    }

    pub(crate) async fn release(&self) {
        if !self.uses.release() {
            return;
        }
        let _ = self
            .target
            .disconnect(
                Disconnect::ByApplication,
                "DBX Remote Workspace session closed",
                "English",
            )
            .await;
        for jump in &self.jump_chain {
            let _ = jump
                .disconnect(
                    Disconnect::ByApplication,
                    "DBX Remote Workspace jump connection closed",
                    "English",
                )
                .await;
        }
    }
}

/// One connection's entry in the session registry: the refcounted transport
/// lease plus the session state. The lease is present exactly while the
/// state is `Connected`; `SessionManager` is the only writer of this pair.
pub(crate) struct SessionEntry {
    /// Unix seconds when the current session attempt started.
    created_at_secs: u64,
    inner: RwLock<SessionInner>,
}

struct SessionInner {
    state: SessionState,
    lease: Option<Arc<SharedTransportLease>>,
}

impl SessionEntry {
    fn connecting(created_at_secs: u64) -> Arc<Self> {
        Arc::new(Self {
            created_at_secs,
            inner: RwLock::new(SessionInner {
                state: SessionState::Connecting,
                lease: None,
            }),
        })
    }

    fn connected(created_at_secs: u64, lease: Arc<SharedTransportLease>) -> Arc<Self> {
        Arc::new(Self {
            created_at_secs,
            inner: RwLock::new(SessionInner {
                state: SessionState::Connected,
                lease: Some(lease),
            }),
        })
    }

    fn failed(created_at_secs: u64, error: String) -> Arc<Self> {
        Arc::new(Self {
            created_at_secs,
            inner: RwLock::new(SessionInner {
                state: SessionState::Failed(error),
                lease: None,
            }),
        })
    }

    fn state(&self) -> SessionState {
        self.inner
            .read()
            .map(|inner| inner.state.clone())
            .unwrap_or(SessionState::Closed)
    }

    /// Non-taking read of the live lease. The disconnect path takes the
    /// lease via `take_transport`; the SFTP client's per-operation guard
    /// needs the same read to retain the transport while it works.
    fn lease(&self) -> Option<Arc<SharedTransportLease>> {
        self.inner.read().ok().and_then(|inner| inner.lease.clone())
    }

    /// Final state transition of a deregistered entry: takes the transport
    /// out and marks the entry closed. The caller releases the taken lease.
    fn take_transport(&self) -> Option<Arc<SharedTransportLease>> {
        self.inner.write().ok().and_then(|mut inner| {
            inner.state = SessionState::Closed;
            inner.lease.take()
        })
    }
}

/// Owns the connection profiles pushed by the host lifecycle and the live
/// SSH sessions opened from them. One authenticated transport per
/// connection; `ssh/connect` is idempotent while a session is connecting or
/// connected.
pub struct SessionManager {
    connections: RwLock<HashMap<String, ConnectionProfile>>,
    sessions: AsyncRwLock<HashMap<String, Arc<SessionEntry>>>,
    pub(crate) known_hosts_path: PathBuf,
    pub(crate) prompts: PromptBroker,
}

impl SessionManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let known_hosts_path = data_dir.join("known_hosts");
        Self {
            connections: RwLock::new(HashMap::new()),
            sessions: AsyncRwLock::new(HashMap::new()),
            known_hosts_path,
            prompts: PromptBroker::default(),
        }
    }

    /// Test-only seam injection so scripted gateways can drive host-key and
    /// MFA dialogs without a live host process.
    #[cfg(test)]
    pub(crate) fn with_prompts(mut self, prompts: PromptBroker) -> Self {
        self.prompts = prompts;
        self
    }

    pub(crate) fn profile(&self, connection_id: &str) -> Result<ConnectionProfile, String> {
        self.connections
            .read()
            .map_err(|_| "Connection registry is poisoned".to_string())?
            .get(connection_id)
            .cloned()
            .ok_or_else(|| format!("Connection {connection_id} is not active; reopen it from DBX"))
    }

    /// Registers (or refreshes) the profile of a connected connection. A
    /// live session keeps its transport: the host may re-push credentials
    /// after a form save, and FR-1.2 keeps one session per connection.
    pub fn store_profile(&self, profile: ConnectionProfile) -> Result<(), String> {
        self.connections
            .write()
            .map_err(|_| "Connection registry is poisoned".to_string())?
            .insert(profile.id.clone(), profile);
        Ok(())
    }

    /// `ssh/connect`: opens the SSH session of one connection with one
    /// authenticated transport, reused while connected, retried after a
    /// failure. Returns the session status row; the dial error itself
    /// surfaces as `Err` while the registry records the failed state for
    /// `ssh/status`.
    pub async fn connect(&self, connection_id: &str) -> Result<Value, String> {
        let profile = self.profile(connection_id)?;
        // Claim the slot before dialing so a concurrent connect never dials
        // twice; while connecting or connected the call is idempotent.
        {
            let mut sessions = self.sessions.write().await;
            match sessions.get(connection_id).map(|entry| entry.state()) {
                Some(SessionState::Connecting | SessionState::Connected) => {
                    let entry = sessions
                        .get(connection_id)
                        .expect("state came from an entry");
                    return Ok(session_row(connection_id, Some(&profile), Some(entry)));
                }
                _ => {
                    sessions.insert(
                        connection_id.to_string(),
                        SessionEntry::connecting(unix_now_secs()),
                    );
                }
            }
        }
        // The dial runs outside the registry lock: a host-key dialog can
        // park it for minutes.
        let outcome = connect_authenticated(&profile, &self.known_hosts_path, &self.prompts).await;
        let mut sessions = self.sessions.write().await;
        match outcome {
            Ok((handle, jumps)) => {
                let lease = Arc::new(SharedTransportLease::new(
                    Arc::new(handle),
                    jumps.into_iter().map(Arc::new).collect(),
                ));
                let entry = SessionEntry::connected(unix_now_secs(), lease);
                sessions.insert(connection_id.to_string(), entry.clone());
                Ok(session_row(connection_id, Some(&profile), Some(&entry)))
            }
            Err(error) => {
                let entry = SessionEntry::failed(unix_now_secs(), error.clone());
                sessions.insert(connection_id.to_string(), entry);
                Err(error)
            }
        }
    }

    /// `ssh/disconnect`: closes and removes the session of one connection.
    /// The transport dies with the last lease holder, so a subsystem that
    /// retained it (M2's SFTP, M4's log readers) keeps working and this
    /// call never panics.
    pub async fn disconnect(&self, connection_id: &str) -> Result<Value, String> {
        let entry = self
            .sessions
            .write()
            .await
            .remove(connection_id)
            .ok_or_else(|| format!("Connection {connection_id} has no open SSH session"))?;
        let lease = entry.take_transport();
        if let Some(lease) = lease {
            lease.release().await;
        }
        Ok(json!({ "connectionId": connection_id, "state": SessionState::Closed.name() }))
    }

    /// `connection/disconnect`: forgets the profile and closes any session
    /// still open for it.
    pub async fn drop_connection(&self, connection_id: &str) -> Result<(), String> {
        self.connections
            .write()
            .map_err(|_| "Connection registry is poisoned".to_string())?
            .remove(connection_id);
        let entry = self.sessions.write().await.remove(connection_id);
        if let Some(entry) = entry {
            let lease = entry.take_transport();
            if let Some(lease) = lease {
                lease.release().await;
            }
        }
        Ok(())
    }

    /// `ssh/status`: one row per connection (profile summary plus session
    /// state); without `connection_id`, every known connection plus every
    /// leftover session entry.
    pub async fn status(&self, connection_id: Option<&str>) -> Value {
        let sessions = self.sessions.read().await;
        let connections = self.connections.read().ok();
        let mut ids: Vec<String> = match connection_id {
            Some(id) => vec![id.to_string()],
            None => {
                let mut ids: Vec<String> = connections
                    .as_deref()
                    .map(|store| store.keys().cloned().collect())
                    .unwrap_or_default();
                for session_id in sessions.keys() {
                    if !ids.contains(session_id) {
                        ids.push(session_id.clone());
                    }
                }
                ids
            }
        };
        ids.sort();
        let rows: Vec<Value> = ids
            .iter()
            .map(|id| {
                let profile = connections.as_deref().and_then(|store| store.get(id));
                let entry = sessions.get(id);
                session_row(id, profile, entry.map(|entry| &**entry))
            })
            .collect();
        json!({ "sessions": rows })
    }

    /// Live transport of a connected session, for subsystems (the M2 SFTP
    /// client) that open channels on it. `None` when no live session exists.
    pub(crate) async fn transport_lease(
        &self,
        connection_id: &str,
    ) -> Option<Arc<SharedTransportLease>> {
        self.sessions
            .read()
            .await
            .get(connection_id)
            .and_then(|entry| entry.lease())
    }
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

/// One `ssh/status`/`ssh/connect` row: profile metadata (never credentials)
/// plus the session state. An entry that is not in the registry reports
/// closed.
fn session_row(
    connection_id: &str,
    profile: Option<&ConnectionProfile>,
    entry: Option<&SessionEntry>,
) -> Value {
    let mut row = match profile {
        Some(profile) => profile.summary(),
        None => json!({}),
    };
    row["connectionId"] = json!(connection_id);
    let state = entry
        .map(SessionEntry::state)
        .unwrap_or(SessionState::Closed);
    row["state"] = json!(state.name());
    if let Some(error) = state.error() {
        row["error"] = json!(error);
    }
    if let Some(entry) = entry {
        row["createdAt"] = json!(entry.created_at_secs);
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::connection::HostPromptGateway;
    use dbx_plugin_sdk::{PluginError, UserInputAnswer, UserInputPrompt};
    use russh::keys::ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey};
    use russh::server::{Auth, ChannelOpenHandle, Msg, Response, Server as _, Session};
    use russh::{Channel, MethodKind, MethodSet};
    use serde_json::json;
    use std::net::SocketAddr;
    use std::time::Duration;

    const LOGIN_PASSWORD: &str = "jump-pw";

    /// Test-only ed25519 key from a fixed seed: deterministic per seed, never
    /// a real private key, used only by the local mock server.
    fn test_key(seed: u8) -> russh::keys::PrivateKey {
        russh::keys::PrivateKey::from(Ed25519Keypair::from_seed(
            &[seed; Ed25519PrivateKey::BYTE_SIZE],
        ))
    }

    /// Controls the environment so `check()`'s system-store leg never
    /// consults the developer's real ~/.ssh/known_hosts (the tempdir HOME
    /// makes that path missing, matching a fresh machine).
    struct HomeIsolation {
        previous: Option<std::ffi::OsString>,
    }

    impl Default for HomeIsolation {
        fn default() -> Self {
            let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            let previous = std::env::var_os(var);
            std::env::set_var(var, std::env::temp_dir());
            Self { previous }
        }
    }

    impl Drop for HomeIsolation {
        fn drop(&mut self) {
            let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            match &self.previous {
                Some(value) => std::env::set_var(var, value),
                None => std::env::remove_var(var),
            }
        }
    }

    /// A gateway that answers every host-key dialog with "trust" and counts
    /// the prompts it served.
    struct TrustingGateway {
        prompts_seen: RwLock<usize>,
    }

    impl TrustingGateway {
        fn new() -> Self {
            Self {
                prompts_seen: RwLock::new(0),
            }
        }

        fn seen(&self) -> usize {
            *self.prompts_seen.read().unwrap()
        }
    }

    impl HostPromptGateway for TrustingGateway {
        fn supports_request_user_input(&self) -> bool {
            true
        }

        fn request_user_input(
            &self,
            _prompt: &UserInputPrompt,
        ) -> Result<UserInputAnswer, PluginError> {
            *self.prompts_seen.write().unwrap() += 1;
            Ok(UserInputAnswer {
                action: "submit".into(),
                value: Some("trust".into()),
            })
        }
    }

    /// A gateway that declines every host-key dialog.
    struct DecliningGateway;

    impl HostPromptGateway for DecliningGateway {
        fn supports_request_user_input(&self) -> bool {
            true
        }

        fn request_user_input(
            &self,
            _prompt: &UserInputPrompt,
        ) -> Result<UserInputAnswer, PluginError> {
            Ok(UserInputAnswer {
                action: "cancel".into(),
                value: None,
            })
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum AuthShape {
        /// Password method enabled; the fixed password authenticates.
        Password,
        /// Password method disabled: the password is asked (and accepted)
        /// through keyboard-interactive (PAM shape).
        KeyboardInteractiveOnly,
    }

    /// A local mock SSH server: accepts one fixed password, either through
    /// the password method or through a keyboard-interactive "Password:"
    /// prompt, and relays direct-tcpip channels so ProxyJump chains can be
    /// dialed through it.
    struct MockServer {
        shape: AuthShape,
        connections: Arc<AtomicUsize>,
    }

    struct MockSession {
        shape: AuthShape,
    }

    impl russh::server::Handler for MockSession {
        type Error = russh::Error;

        async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
            let mut methods = MethodSet::empty();
            if self.shape == AuthShape::Password {
                methods.push(MethodKind::Password);
            }
            methods.push(MethodKind::KeyboardInteractive);
            Ok(Auth::Reject {
                proceed_with_methods: Some(methods),
                partial_success: false,
            })
        }

        async fn auth_password(
            &mut self,
            _user: &str,
            password: &str,
        ) -> Result<Auth, Self::Error> {
            if self.shape == AuthShape::Password && password == LOGIN_PASSWORD {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn auth_publickey(
            &mut self,
            _user: &str,
            _public_key: &russh::keys::PublicKey,
        ) -> Result<Auth, Self::Error> {
            let mut methods = MethodSet::empty();
            if self.shape == AuthShape::Password {
                methods.push(MethodKind::Password);
            }
            methods.push(MethodKind::KeyboardInteractive);
            Ok(Auth::Reject {
                proceed_with_methods: Some(methods),
                partial_success: false,
            })
        }

        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _user: &str,
            _submethods: &str,
            response: Option<Response<'a>>,
        ) -> Result<Auth, Self::Error> {
            let Some(mut response) = response else {
                // Opening question: PAM shape asks the password via KI.
                if self.shape != AuthShape::KeyboardInteractiveOnly {
                    return Ok(Auth::reject());
                }
                return Ok(Auth::Partial {
                    name: "mock-pam".into(),
                    instructions: "Please authenticate.".into(),
                    prompts: vec![("Password: ".into(), false)].into(),
                });
            };
            let answer = response
                .next()
                .map(|bytes| String::from_utf8_lossy(bytes.as_ref()).into_owned())
                .unwrap_or_default();
            if self.shape == AuthShape::KeyboardInteractiveOnly && answer == LOGIN_PASSWORD {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        #[allow(clippy::too_many_arguments)]
        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host_to_connect: &str,
            port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            reply: ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            // Jump-host behavior: relay the tunnel to the requested target.
            let Ok(port) = u16::try_from(port_to_connect) else {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                return Ok(());
            };
            let target = (host_to_connect.to_string(), port);
            let mut channel = channel.into_stream();
            let Ok(mut tcp) = tokio::net::TcpStream::connect(target).await else {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                return Ok(());
            };
            reply.accept().await;
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut channel, &mut tcp).await;
            });
            Ok(())
        }
    }

    impl russh::server::Server for MockServer {
        type Handler = MockSession;

        fn new_client(&mut self, _peer: Option<SocketAddr>) -> Self::Handler {
            // Every accepted connection counts: the idempotency tests assert
            // no second dial.
            self.connections.fetch_add(1, Ordering::AcqRel);
            MockSession { shape: self.shape }
        }
    }

    async fn spawn_mock(
        shape: AuthShape,
        key_seed: u8,
        connections: Arc<AtomicUsize>,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock ssh server");
        let port = listener.local_addr().expect("mock address").port();
        let mut methods = MethodSet::empty();
        if shape == AuthShape::Password {
            methods.push(MethodKind::Password);
        }
        methods.push(MethodKind::KeyboardInteractive);
        let config = Arc::new(russh::server::Config {
            methods,
            keys: vec![test_key(key_seed)],
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::from_millis(10)),
            ..Default::default()
        });
        let mut server = MockServer { shape, connections };
        let task = tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });
        (port, task)
    }

    fn temp_manager() -> (tempfile::TempDir, SessionManager) {
        let dir = tempfile::tempdir().expect("temp data dir");
        let manager = SessionManager::new(dir.path().to_path_buf());
        (dir, manager)
    }

    fn profile_for(port: u16, password: &str, strict_host_key_checking: bool) -> ConnectionProfile {
        ConnectionProfile::from_lifecycle_params(&json!({
            "connection": {
                "id": "conn-1",
                "name": "Mock",
                "host": "127.0.0.1",
                "port": port,
                "username": "ops",
                "external_config": {
                    "auth_method": "password",
                    "connect_timeout_secs": 5,
                    "strict_host_key_checking": strict_host_key_checking,
                },
                "connection_secrets": { "password": password },
            }
        }))
        .expect("parse test profile")
    }

    #[tokio::test]
    async fn refused_dial_maps_to_failed_state() {
        // A dropped listener leaves a refused port: a real dial failure with
        // no SSH server in the picture.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let _guard = HomeIsolation::default();
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();

        let error = manager.connect("conn-1").await.expect_err("dial must fail");
        assert!(error.contains("SSH connection failed"), "{error}");
        let status = manager.status(Some("conn-1")).await;
        assert_eq!(status["sessions"][0]["state"], "failed");
        assert!(status["sessions"][0]["error"]
            .as_str()
            .unwrap()
            .contains("SSH connection failed"));
    }

    #[tokio::test]
    async fn wrong_password_maps_to_failed_state() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, "wrong", false))
            .unwrap();

        let error = manager.connect("conn-1").await.expect_err("auth must fail");
        // The mock keeps advertising keyboard-interactive next to password, so
        // the reference flow retries the password through a KI round before
        // giving up; either rejection text is an auth failure mapped to the
        // failed state.
        assert!(error.contains("rejected"), "{error}");
        let status = manager.status(Some("conn-1")).await;
        assert_eq!(status["sessions"][0]["state"], "failed");
        assert!(status["sessions"][0]["error"]
            .as_str()
            .unwrap()
            .contains("rejected"));
        server.abort();
    }

    #[tokio::test]
    async fn connect_status_disconnect_lifecycle() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();

        let row = manager
            .connect("conn-1")
            .await
            .expect("connect must succeed");
        assert_eq!(row["state"], "connected");
        assert_eq!(row["connectionId"], "conn-1");
        assert_eq!(row["host"], "127.0.0.1");
        assert_eq!(row["defaultRemotePath"], "/");
        let status = manager.status(None).await;
        assert_eq!(status["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(status["sessions"][0]["state"], "connected");
        assert_eq!(connections.load(Ordering::Acquire), 1);

        // Idempotent: a second connect reuses the transport, no second dial.
        let row = manager
            .connect("conn-1")
            .await
            .expect("second connect reuses");
        assert_eq!(row["state"], "connected");
        assert_eq!(connections.load(Ordering::Acquire), 1);

        // The status row never carries credentials.
        let status_text = status.to_string();
        assert!(!status_text.contains(LOGIN_PASSWORD), "{status_text}");

        let closed = manager.disconnect("conn-1").await.expect("disconnect");
        assert_eq!(closed["state"], "closed");
        let status = manager.status(Some("conn-1")).await;
        assert_eq!(status["sessions"][0]["state"], "closed");
        assert!(
            manager.disconnect("conn-1").await.is_err(),
            "second disconnect has no session to close"
        );
        server.abort();
    }

    #[tokio::test]
    async fn connect_without_a_stored_profile_fails_cleanly() {
        let (_dir, manager) = temp_manager();
        let error = manager.connect("missing").await.expect_err("no profile");
        assert!(error.contains("not active"), "{error}");
        let status = manager.status(Some("missing")).await;
        assert_eq!(status["sessions"][0]["state"], "closed");
    }

    #[tokio::test]
    async fn retry_after_failure_dials_again() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        // First attempt: wrong password -> failed state.
        manager
            .store_profile(profile_for(port, "wrong", false))
            .unwrap();
        assert!(manager.connect("conn-1").await.is_err());
        assert_eq!(connections.load(Ordering::Acquire), 1);
        // The host re-pushes the corrected credentials, the UI retries.
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();
        let row = manager
            .connect("conn-1")
            .await
            .expect("retry must dial again");
        assert_eq!(row["state"], "connected");
        assert_eq!(connections.load(Ordering::Acquire), 2);
        server.abort();
    }

    #[tokio::test]
    async fn unknown_host_key_prompts_then_learns_on_accept() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (dir, manager) = temp_manager();
        let gateway = Arc::new(TrustingGateway::new());
        let manager = manager.with_prompts(PromptBroker::with_gateway(
            Arc::clone(&gateway) as Arc<dyn HostPromptGateway>
        ));
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, true))
            .unwrap();

        // Strict mode: the unknown key must be confirmed through the dialog.
        manager
            .connect("conn-1")
            .await
            .expect("trust answer connects");
        assert_eq!(gateway.seen(), 1, "exactly one host-key dialog");

        manager.disconnect("conn-1").await.unwrap();
        // The learned key makes the second dial prompt-free.
        manager
            .connect("conn-1")
            .await
            .expect("learned key connects without a prompt");
        assert_eq!(gateway.seen(), 1);
        assert!(
            dir.path().join("known_hosts").exists(),
            "accepted key was learned"
        );
        server.abort();
    }

    #[tokio::test]
    async fn changed_host_key_is_rejected_without_a_prompt() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        // The store learns the key of seed 3; the server presents seed 2.
        let (port, server) = spawn_mock(AuthShape::Password, 2, Arc::clone(&connections)).await;
        let (dir, manager) = temp_manager();
        let verifier =
            crate::ssh::known_hosts::HostKeyVerifier::new(dir.path().join("known_hosts"));
        let recorded_key = test_key(3).public_key().clone();
        verifier.learn("127.0.0.1", port, &recorded_key).unwrap();

        let gateway = Arc::new(TrustingGateway::new());
        let manager = manager.with_prompts(PromptBroker::with_gateway(
            Arc::clone(&gateway) as Arc<dyn HostPromptGateway>
        ));
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, true))
            .unwrap();

        let error = manager
            .connect("conn-1")
            .await
            .expect_err("changed key must fail");
        assert!(error.contains("changed"), "{error}");
        assert!(
            error.contains("man-in-the-middle"),
            "the MITM warning must reach the caller: {error}"
        );
        // A changed key is never promptable around (FR-1.5).
        assert_eq!(gateway.seen(), 0);
        let status = manager.status(Some("conn-1")).await;
        assert_eq!(status["sessions"][0]["state"], "failed");
        server.abort();
    }

    #[tokio::test]
    async fn declined_host_key_fails_closed() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        let manager = manager.with_prompts(PromptBroker::with_gateway(Arc::new(DecliningGateway)));
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, true))
            .unwrap();

        let error = manager
            .connect("conn-1")
            .await
            .expect_err("declined key must fail");
        assert!(error.contains("Unknown server key"), "{error}");
        server.abort();
    }

    #[tokio::test]
    async fn keyboard_interactive_only_server_gets_the_password_answered() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(
            AuthShape::KeyboardInteractiveOnly,
            1,
            Arc::clone(&connections),
        )
        .await;
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();

        let row = manager
            .connect("conn-1")
            .await
            .expect("KI password carrier must authenticate");
        assert_eq!(row["state"], "connected");
        assert_eq!(connections.load(Ordering::Acquire), 1);
        server.abort();
    }

    #[tokio::test]
    async fn proxyjump_chain_dials_through_the_jump_host() {
        let _guard = HomeIsolation::default();
        let target_connections = Arc::new(AtomicUsize::new(0));
        let (target_port, target_server) =
            spawn_mock(AuthShape::Password, 1, Arc::clone(&target_connections)).await;
        let jump_connections = Arc::new(AtomicUsize::new(0));
        let (jump_port, jump_server) =
            spawn_mock(AuthShape::Password, 7, Arc::clone(&jump_connections)).await;

        let (_dir, manager) = temp_manager();
        let gateway = Arc::new(TrustingGateway::new());
        let manager = manager.with_prompts(PromptBroker::with_gateway(
            Arc::clone(&gateway) as Arc<dyn HostPromptGateway>
        ));
        let profile = ConnectionProfile::from_lifecycle_params(&json!({
            "connection": {
                "id": "conn-1",
                "host": "127.0.0.1",
                "port": target_port,
                "username": "ops",
                "external_config": {
                    "auth_method": "password",
                    "connect_timeout_secs": 10,
                    "jump_hosts": [
                        {
                            "host": "127.0.0.1",
                            "port": jump_port,
                            "username": "jumper",
                            "password": LOGIN_PASSWORD,
                        }
                    ],
                },
                "connection_secrets": { "password": LOGIN_PASSWORD },
            }
        }))
        .expect("parse jump profile");
        manager.store_profile(profile).unwrap();

        let row = manager
            .connect("conn-1")
            .await
            .expect("jump chain must connect");
        assert_eq!(row["state"], "connected");
        assert_eq!(target_connections.load(Ordering::Acquire), 1);
        assert_eq!(jump_connections.load(Ordering::Acquire), 1);
        manager.disconnect("conn-1").await.unwrap();
        jump_server.abort();
        target_server.abort();
    }

    #[tokio::test]
    async fn disconnect_does_not_panic_when_the_transport_is_shared() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();
        manager
            .connect("conn-1")
            .await
            .expect("connect must succeed");

        // Simulate an M2 SFTP session holding the transport: the registry's
        // disconnect must be a plain decrement, never a panic, and the
        // handle stays alive for the holder.
        let lease = manager.transport_lease("conn-1").await.expect("live lease");
        lease.retain();
        manager
            .disconnect("conn-1")
            .await
            .expect("shared disconnect succeeds");
        // The final holder's release tears the transport down without
        // panicking (disconnect on a closed handle is best-effort).
        lease.release().await;
        server.abort();
    }

    #[test]
    fn lease_counter_never_releases_a_transport_reserved_by_a_holder() {
        let uses = TransportLeaseCounter::new();
        uses.retain(); // pending subsystem open
        assert_eq!(uses.count(), 2);
        assert!(
            !uses.release(),
            "closing the session must not release a transport reserved by a holder"
        );
        assert_eq!(uses.count(), 1);
        assert!(
            uses.release(),
            "the last holder owns the final transport release"
        );
    }

    #[tokio::test]
    async fn connection_disconnect_closes_the_session_and_forgets_the_profile() {
        let _guard = HomeIsolation::default();
        let connections = Arc::new(AtomicUsize::new(0));
        let (port, server) = spawn_mock(AuthShape::Password, 1, Arc::clone(&connections)).await;
        let (_dir, manager) = temp_manager();
        manager
            .store_profile(profile_for(port, LOGIN_PASSWORD, false))
            .unwrap();
        manager
            .connect("conn-1")
            .await
            .expect("connect must succeed");

        manager.drop_connection("conn-1").await.unwrap();
        let status = manager.status(Some("conn-1")).await;
        assert_eq!(status["sessions"][0]["state"], "closed");
        let error = manager
            .connect("conn-1")
            .await
            .expect_err("profile is gone");
        assert!(error.contains("not active"), "{error}");
        server.abort();
    }
}
