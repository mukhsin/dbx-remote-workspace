// SFTP file-manager engine: session open/compat layer, directory browsing,
// file operations, and entry metadata shaping, extracted from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs + backend/src/sftp_ext.rs (MIT,
// Copyright (c) 2026 jinpy.he). Modified from original: the monolith's
// method-shaped tail is cut (latin-1 raw byte lanes and their sftp_name
// escape paths land in U6, transfer/spool/progress lanes in U3, sudo gates
// and the preferences-backed legacy-compat switch never ship here), and the
// per-session cache of the reference becomes a per-connection cache keyed by
// connection id, revalidated against the live transport handle of the M1
// registry so a reconnect can never reuse a dead SFTP channel.
//
// Entry points are wired by the U4 dispatch; until then the RPC surface is
// intentionally uncalled from outside this module (same pattern the
// reference uses for sftp_ext.rs).
#![allow(dead_code)]

mod browser;
mod client;
#[cfg(test)]
mod container_env;
#[cfg(test)]
mod integration;
mod metadata;
mod operations;
mod transfer;

pub(crate) use client::SftpClient;
pub(crate) use transfer::{TransferEngine, TransferEvents};
