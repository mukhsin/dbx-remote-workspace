// Extracted from jinpy666/dbx-plugin-ssh backend/src/main.rs and ssh.rs (MIT,
// Copyright (c) 2026 jinpy.he) — the connection lifecycle handlers and
// `connection/test` dial-budget alignment. Modified from original: the
// local-shell/telnet/serial/vnc/rdp protocol branches and the workbench
// event fallback are cut; the budget re-arm keeps only the Host API 1.1
// dialog path, and the handlers drive this plugin's SessionManager.

use std::time::Duration;

use russh::Disconnect;

use crate::model::ConnectionProfile;
use crate::sessions::manager::SessionManager;
use crate::ssh::connection::{connect_authenticated, HOST_KEY_CHALLENGE_WAIT};

/// Host-side RPC deadline fallback for `connection/test` when the stored
/// connection omits `connect_timeout_secs`: the host materializes 0/absent
/// via dbx-core `default_connect_timeout_secs()` = 10s, not this plugin's
/// 30s parse default. Keep in sync with the host.
const HOST_FALLBACK_CONNECT_TIMEOUT_SECS: u64 = 10;

/// `connection/test` dial budget: the host kills the RPC at the effective
/// connect timeout, so the sidecar must answer one second earlier (the
/// margin covers stdio write, parse, and dispatch latency), floored at 1s.
/// An explicit `connect_timeout_secs` is the deadline itself; an absent one
/// means the host falls back to its own 10s default.
fn test_dial_budget_secs(connect_timeout_secs: u64, explicit: bool) -> u64 {
    let deadline = if explicit {
        connect_timeout_secs.max(1)
    } else {
        HOST_FALLBACK_CONNECT_TIMEOUT_SECS
    };
    deadline.saturating_sub(1).max(1)
}

/// Re-arm decision for the `connection/test` budget once it elapsed: a host
/// dialog keeps the probe parked past the mirrored dial budget, so when the
/// dialog path is serving the challenge the budget extends once by the
/// challenge wait plus the connect timeout. Every other timeout returns
/// `None` and keeps the readable error. The one-shot extension is folded
/// into the caller's `extended` flag so it can only arm a single time.
fn next_test_budget(connect_timeout_secs: u64, dialog_used: bool) -> Option<u64> {
    dialog_used.then(|| HOST_KEY_CHALLENGE_WAIT.as_secs() + connect_timeout_secs)
}

/// Actionable `connection/test` timeout: names the effective budget (flagged
/// as the host default when the field was absent) plus the user-side fix.
fn test_timeout_message(
    host: &str,
    port: u16,
    budget_secs: u64,
    host_default: bool,
) -> String {
    let source = if host_default { " (host default)" } else { "" };
    format!(
        "SSH connection to {host}:{port} timed out after {budget_secs} seconds{source}. \
         Increase the connect timeout in the connection form, or update DBX to a host \
         that supports host-key confirmation dialogs"
    )
}

/// `connection/test`: dials, verifies the host key, authenticates, and
/// disconnects again. The answer must arrive before the host's own RPC
/// deadline: the dial runs under a mirrored budget, and a host-key
/// confirmation dialog still in flight extends that budget exactly once.
pub(crate) async fn test_connection(
    manager: &SessionManager,
    profile: &ConnectionProfile,
) -> Result<(), String> {
    manager.prompts.clear_dialog_used();
    let mut budget_secs =
        test_dial_budget_secs(profile.connect_timeout_secs, profile.connect_timeout_explicit);
    let probe = connect_authenticated(profile, &manager.known_hosts_path, &manager.prompts);
    tokio::pin!(probe);
    let mut extended = false;
    let connected = loop {
        match tokio::time::timeout(Duration::from_secs(budget_secs), probe.as_mut()).await {
            Ok(result) => break result,
            Err(_elapsed) => {
                // A host dialog parks the probe while the user studies the
                // fingerprint; extend the mirrored budget once so the probe
                // survives the wait instead of dying with a timeout that
                // mislabels an open dialog.
                let dialog_used = !extended && manager.prompts.dialog_was_used();
                match next_test_budget(profile.connect_timeout_secs, dialog_used) {
                    Some(next_budget) => {
                        budget_secs = next_budget;
                        extended = true;
                    }
                    None => {
                        return Err(test_timeout_message(
                            &profile.runtime_host,
                            profile.runtime_port,
                            budget_secs,
                            !profile.connect_timeout_explicit,
                        ));
                    }
                }
            }
        }
    };
    let (handle, jumps) = connected?;
    handle
        .disconnect(
            Disconnect::ByApplication,
            "DBX Remote Workspace connection test complete",
            "English",
        )
        .await
        .map_err(|error| format!("SSH test disconnect failed: {error}"))?;
    for jump in jumps {
        let _ = jump
            .disconnect(
                Disconnect::ByApplication,
                "DBX Remote Workspace jump connection closed",
                "English",
            )
            .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_budget_aligns_with_the_host_deadline() {
        // An explicit timeout is its own deadline minus the 1s margin.
        assert_eq!(test_dial_budget_secs(30, true), 29);
        assert_eq!(test_dial_budget_secs(1, true), 1);
        // An absent timeout follows the host's 10s fallback, not the
        // plugin's 30s parse default.
        assert_eq!(test_dial_budget_secs(30, false), 9);
        assert_eq!(test_dial_budget_secs(0, false), 9);
    }

    #[test]
    fn budget_extends_once_only_while_a_host_dialog_serves_the_challenge() {
        assert_eq!(next_test_budget(30, false), None);
        assert_eq!(next_test_budget(30, true), Some(300 + 30));
    }

    #[test]
    fn timeout_message_names_the_budget_and_the_host_default() {
        let message = test_timeout_message("example.test", 2222, 9, true);
        assert!(message.contains("example.test:2222"), "{message}");
        assert!(message.contains("9 seconds (host default)"), "{message}");
        let message = test_timeout_message("example.test", 2222, 29, false);
        assert!(message.contains("29 seconds."), "{message}");
        assert!(!message.contains("host default"), "{message}");
    }
}
