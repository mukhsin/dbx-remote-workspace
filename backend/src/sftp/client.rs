// SFTP session open and caching, extracted from jinpy666/dbx-plugin-ssh
// backend/src/ssh.rs (MIT, Copyright (c) 2026 jinpy.he): sftp_with_compat
// (ssh.rs:4488), sftp_client_config + the pipeline/timeout constants
// (ssh.rs:13876-13900), the channel-level error classifier (ssh.rs:13911)
// and sftp_error. Modified from original: the reference caches the SFTP
// session inside each PTY session entry, while this registry is keyed by
// connection id (M1), so the cache lives here and every reuse revalidates
// the cached channel against the live transport handle — a reconnect
// therefore rebuilds the SFTP channel instead of serving a dead one; the
// preferences-backed legacy-compat switch and its one-time hint are cut
// (the non-compat config is always used) until a preference surface
// exists; each operation holds a transport-lease guard so a concurrent
// ssh/disconnect is a plain decrement, never a panic. U6 adds the raw
// byte-lane seam (raw_session + the profile's name-encoding lookup): the
// raw-packet client of the reference (ssh.rs:5575) rides the same transport
// lease, one shot per operation.

use std::collections::HashMap;
use std::sync::Arc;

use russh::client::Handle;
use russh_sftp::client::{Config as SftpConfig, SftpSession};
use tokio::sync::Mutex as AsyncMutex;

use super::sftp_name::NameEncoding;
use super::sftp_raw::{RawSftp, RawSftpClient};
use crate::sessions::manager::{SessionManager, SharedTransportLease};
use crate::ssh::connection::SshClient;

/// SFTP per-request timeout (seconds). russh-sftp 3's `request_timeout_secs`
/// defaults to 10s counted per single request: over slow links or through a
/// jump host, a single write ack past 10s failed the whole transfer and
/// large uploads were killed spuriously (#206). Widened to 60s.
const SFTP_REQUEST_TIMEOUT_SECS: u64 = 60;

/// SFTP write pipeline in-flight depth (non-compat, #237). The crate
/// default is 16 × 32KiB = 512KiB of window, capping throughput on
/// high-RTT links (100ms ≈ 5 MiB/s); deepened to 64 × 32KiB = 2MiB. The
/// write packet size stays 32KiB (v3 compatibility); acks are still
/// collected in full by `File::flush` with errors surfaced.
const SFTP_WRITE_PIPELINE_DEPTH: usize = 64;

/// SFTP client config (pure, unit-tested). `compat` is the legacy-server
/// compatibility mode of the reference (M14-B): no request/response
/// pipelining (one read and one write in flight). This milestone always
/// passes `false`; the switch stays because U6's encoding policy reuses the
/// same pure config seam.
pub(crate) fn sftp_client_config(compat: bool) -> SftpConfig {
    SftpConfig {
        max_concurrent_reads: if compat {
            1
        } else {
            SftpConfig::default().max_concurrent_reads
        },
        max_concurrent_writes: if compat { 1 } else { SFTP_WRITE_PIPELINE_DEPTH },
        request_timeout_secs: SFTP_REQUEST_TIMEOUT_SECS,
        ..SftpConfig::default()
    }
}

pub(crate) fn sftp_error(error: impl std::fmt::Display) -> String {
    format!("SFTP operation failed: {error}")
}

/// Conservative channel-level (not file-level) SFTP error judgment. Errors
/// are already through `Display` (variant information lost): russh-sftp's
/// `Status` variant is the server's normal file-level answer (channel
/// healthy), while `I/O: …` / `Timeout` / `Unexpected …` shapes usually
/// mean the underlying channel died. Better to over-invalidate — a wrong
/// eviction only costs one extra handshake next call; a miss leaves every
/// later SFTP call on the connection failing forever.
pub(crate) fn is_channel_level_sftp_error(error: &str) -> bool {
    let lowered = error.to_ascii_lowercase();
    lowered.contains("i/o: ")
        || lowered.contains("timeout")
        || lowered.contains("unexpected packet")
        || lowered.contains("unexpected behavior")
        || lowered.contains("channel closed")
        || lowered.contains("channel open failed")
}

/// One connection's cached SFTP session plus the transport handle it was
/// opened on. The handle identity is the liveness test: after a reconnect
/// the registry holds a new handle, so a cached channel from the old one is
/// stale and gets rebuilt (the reference got this for free by keeping the
/// cache inside the session entry).
struct CachedSftp {
    handle: Arc<Handle<SshClient>>,
    sftp: Arc<AsyncMutex<SftpSession>>,
}

/// Per-connection SFTP sessions. Opening is serialized per connection by
/// the slot mutex (mirroring the reference's `session.sftp` slot lock);
/// other connections are never blocked.
pub(crate) struct SftpClient {
    slots: AsyncMutex<HashMap<String, Arc<AsyncMutex<Option<CachedSftp>>>>>,
}

impl Default for SftpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl SftpClient {
    pub(crate) fn new() -> Self {
        Self {
            slots: AsyncMutex::new(HashMap::new()),
        }
    }

    /// The live SFTP session of one connection: cache hit when a session
    /// opened on the current transport exists, otherwise one subsystem
    /// channel is opened on the connection's authenticated handle
    /// (`sftp_with_compat` port). The returned [`SessionLease`] holds a
    /// transport-lease guard, so the transport stays alive for the whole
    /// operation even if `ssh/disconnect` runs concurrently.
    pub(crate) async fn session(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
    ) -> Result<SessionLease, String> {
        let lease = sessions
            .transport_lease(connection_id)
            .await
            .ok_or_else(|| {
                format!("No active SSH session exists for connection {connection_id}")
            })?;
        let slot = {
            let mut slots = self.slots.lock().await;
            slots
                .entry(connection_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(None)))
                .clone()
        };
        let mut cached = slot.lock().await;
        if let Some(entry) = cached.as_ref() {
            if Arc::ptr_eq(&entry.handle, lease.target()) {
                return Ok(SessionLease {
                    guard: LeaseGuard::new(&lease),
                    sftp: entry.sftp.clone(),
                });
            }
            // Stale: the connection reconnected under the same id.
            *cached = None;
        }
        let sftp = open_sftp_channel(lease.target()).await?;
        *cached = Some(CachedSftp {
            handle: lease.target().clone(),
            sftp: sftp.clone(),
        });
        Ok(SessionLease {
            guard: LeaseGuard::new(&lease),
            sftp,
        })
    }

    /// Drops a connection's cached SFTP session: the slot dies with the
    /// connection (`connection/disconnect` in U4) or on channel-level
    /// errors, so a dead channel is never reused.
    pub(crate) async fn invalidate(&self, connection_id: &str) {
        self.slots.lock().await.remove(connection_id);
    }
}

/// The connection's name-encoding policy (U6). A connection with no stored
/// profile defaults to auto: the session lookup that follows in every lane
/// is the authoritative gate and fails with the familiar "No active SSH
/// session" message, so this only ever softens the error text, never the
/// behavior.
pub(crate) fn name_encoding(sessions: &SessionManager, connection_id: &str) -> NameEncoding {
    sessions
        .profile(connection_id)
        .map(|profile| profile.name_encoding)
        .unwrap_or(NameEncoding::Auto)
}

/// A raw-packet v3 client plus the lease guard keeping its transport alive
/// for the whole operation. One-shot by design: every raw-lane operation
/// opens and drops its own channel (the reference caches a raw client only
/// for the download hot path, which stays on the high-level client in this
/// milestone).
pub(crate) struct RawSession {
    pub(crate) guard: LeaseGuard,
    pub(crate) client: RawSftpClient,
}

/// An SFTP session plus the lease guard keeping its transport alive. The
/// caller locks `sftp` for each operation, exactly like the reference's
/// `Arc<AsyncMutex<SftpSession>>` slot.
pub(crate) struct SessionLease {
    pub(crate) guard: LeaseGuard,
    pub(crate) sftp: Arc<AsyncMutex<SftpSession>>,
}

/// Opens one sftp subsystem channel on the authenticated handle
/// (`sftp_with_compat` body, compat lane cut — always the non-compat
/// config).
async fn open_sftp_channel(
    handle: &Handle<SshClient>,
) -> Result<Arc<AsyncMutex<SftpSession>>, String> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("Failed to open SFTP channel: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Failed to start SFTP: {error}"))?;
    let sftp = Arc::new(AsyncMutex::new(
        russh_sftp::client::SftpSession::new_with_config(
            channel.into_stream(),
            sftp_client_config(false),
        )
        .await
        .map_err(sftp_error)?,
    ));
    Ok(sftp)
}

impl SftpClient {
    /// Opens a dedicated sftp-subsystem channel and hand-shakes the raw v3
    /// packet client on it (the reference's `raw_sftp_client`,
    /// ssh.rs:5575). The transport lease is retained for the operation's
    /// whole lifetime, so a concurrent `ssh/disconnect` stays a plain
    /// decrement.
    pub(crate) async fn raw_session(
        &self,
        sessions: &SessionManager,
        connection_id: &str,
    ) -> Result<RawSession, String> {
        let lease = sessions
            .transport_lease(connection_id)
            .await
            .ok_or_else(|| {
                format!("No active SSH session exists for connection {connection_id}")
            })?;
        let channel = lease
            .target()
            .channel_open_session()
            .await
            .map_err(|error| format!("Failed to open SFTP channel: {error}"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|error| format!("Failed to start SFTP: {error}"))?;
        let client = RawSftp::init(channel.into_stream()).await?;
        Ok(RawSession {
            guard: LeaseGuard::new(&lease),
            client,
        })
    }
}

/// Holds one extra use of a connection's transport for the duration of one
/// SFTP operation. Retain is synchronous; the final release disconnects the
/// transport chain and is awaited on a spawned task from `Drop` (drop
/// cannot await; the release is fire-and-forget teardown, and a losing race
/// with process shutdown simply skips it).
pub(crate) struct LeaseGuard {
    lease: Option<Arc<SharedTransportLease>>,
}

impl LeaseGuard {
    fn new(lease: &Arc<SharedTransportLease>) -> Self {
        lease.retain();
        Self {
            lease: Some(Arc::clone(lease)),
        }
    }
}

impl Drop for LeaseGuard {
    fn drop(&mut self) {
        if let Some(lease) = self.lease.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move { lease.release().await });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn operations_without_a_live_session_fail_cleanly() {
        // No profile, no connect: the registry lookup is the first gate, so
        // an unknown connection id fails before any channel is opened.
        let store = tempfile::tempdir().expect("temp store");
        let sessions = crate::sessions::manager::SessionManager::new(store.path().to_path_buf());
        let client = SftpClient::new();
        let error = match client.session(&sessions, "unknown-conn").await {
            Ok(_) => panic!("no session is registered for the connection"),
            Err(error) => error,
        };
        assert!(error.contains("No active SSH session exists"), "{error}");
    }

    #[test]
    fn sftp_client_config_compat_serializes_pipelines_and_widens_timeout() {
        // compat (M14-B): no request/response pipelining (one read and one
        // write in flight).
        let config = sftp_client_config(true);
        assert_eq!(config.max_concurrent_reads, 1);
        assert_eq!(config.max_concurrent_writes, 1);
        // #206: the russh-sftp default 10s per-request timeout killed large
        // uploads over slow links and jump chains.
        assert_eq!(config.request_timeout_secs, 60);
    }

    #[test]
    fn sftp_client_config_non_compat_deepens_write_pipeline() {
        // Non-compat: read concurrency keeps the crate default; the write
        // window deepens to 64 in-flight (#237) with the widened timeout.
        let config = sftp_client_config(false);
        assert_eq!(
            config.max_concurrent_reads,
            SftpConfig::default().max_concurrent_reads
        );
        assert_eq!(config.max_concurrent_writes, SFTP_WRITE_PIPELINE_DEPTH);
        assert_eq!(config.request_timeout_secs, 60);
        // In-flight window = depth × write packet size (russh-sftp default
        // 32KiB): 2MiB.
        assert_eq!(
            config.max_concurrent_writes * SftpConfig::default().max_write_packet_len as usize,
            2 * 1024 * 1024
        );
    }

    #[test]
    fn classifies_channel_vs_file_level_sftp_errors() {
        // File-level (server's normal Status answer): do not invalidate.
        assert!(!is_channel_level_sftp_error(
            "SFTP operation failed: no-such-file: /tmp/x"
        ));
        assert!(!is_channel_level_sftp_error(
            "SFTP operation failed: permission-denied: denied"
        ));
        // Channel-level shapes: invalidate (a wrong eviction is harmless —
        // rebuild is one extra handshake).
        assert!(is_channel_level_sftp_error(
            "SFTP download failed: I/O: connection reset by peer"
        ));
        assert!(is_channel_level_sftp_error(
            "SFTP operation failed: Timeout"
        ));
        assert!(is_channel_level_sftp_error(
            "SFTP operation failed: Unexpected packet"
        ));
        assert!(is_channel_level_sftp_error(
            "SFTP operation failed: I/O: channel closed"
        ));
    }
}
