// SFTP file-manager engine: session open/compat layer, directory browsing,
// file operations, entry metadata shaping, the latin-1 name-encoding policy
// (sftp_name) with its raw-packet client (sftp_raw), extracted from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs + backend/src/sftp_ext.rs + the
// same-named raw/name modules (MIT, Copyright (c) 2026 jinpy.he). Modified
// from original: the monolith's method-shaped tail is cut (transfer/spool/
// progress lanes live in transfer/, sudo gates and the preferences-backed
// legacy-compat switch never ship here), the per-session cache of the
// reference becomes a per-connection cache keyed by connection id,
// revalidated against the live transport handle of the M1 registry so a
// reconnect can never reuse a dead SFTP channel, and the byte-faithful name
// lanes (U6) resolve their policy from the connection profile instead of the
// reference's preferences.rs infrastructure.
//
// Entry points are wired by the U4 dispatch; until then the RPC surface is
// intentionally uncalled from outside this module (same pattern the
// reference uses for sftp_ext.rs).
#![allow(dead_code)]

mod browser;
mod client;
#[cfg(test)]
pub(crate) mod container_env;
#[cfg(test)]
mod integration;
pub(crate) mod metadata;
mod operations;
pub(crate) mod sftp_name;
mod sftp_raw;
mod transfer;

pub(crate) use client::{SessionLease, SftpClient};
pub(crate) use transfer::{TransferEngine, TransferEvents};
