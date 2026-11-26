// Chunked transfer engine (M2 U3): upload push via the binary channel,
// download pull, cancel, resume and progress throttling, extracted from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs + backend/src/progress_throttle.rs
// (MIT, Copyright (c) 2026 jinpy.he). Modified from original: the sudo
// lanes, the gzip/lzpack compression channel, the multistream read-ahead
// window, the tree download, the archive/extract lanes and the transfer
// history UI state are cut (recorded per file below); the reference's
// per-session task keys become connection ids (M2 decision #1); the
// progress interval is 250 ms (NFR-2.3) where the reference is 100 ms.
//
// Dispatch wiring belongs to U4; until then the RPC surface is
// intentionally uncalled from outside tests. What U4 constructs:
//
//     let engine = Arc::new(TransferEngine::new(
//         Arc::clone(&sessions),          // Arc<SessionManager> (M1)
//         SftpClient::new(),              // shared with the sftp/* methods
//         data_dir.join("transfers"),     // spool + meta directory
//         Arc::new(emitter) as Arc<dyn TransferEvents>,
//     ));
//
// and hands each RPC arm + the binary router to it (`sftp/upload/<taskId>`
// frames go to `append_upload`; `PluginEmitter` implements
// `TransferEvents`).

mod download;
mod events;
mod registry;
mod spool;
mod throttle;
mod upload;

pub(crate) use events::TransferEvents;
pub(crate) use registry::TransferEngine;

#[cfg(test)]
mod integration;
#[cfg(test)]
pub(crate) mod test_support;

pub(crate) use upload::ensure_transfer_size;
/// Transfer constants taken identical from the reference (model.rs:5-6):
/// the chunk size doubles as the progress event cadence upper bound.
pub(crate) const TRANSFER_CHUNK_SIZE: usize = 256 * 1024;
/// Hard ceiling for one transfer task (upload start declares it, download
/// start verifies the remote stat against it).
pub(crate) const MAX_TRANSFER_SIZE: u64 = 16 * 1024 * 1024 * 1024;

/// The progress event method every transfer state change reports through.
pub(crate) const TRANSFER_PROGRESS_EVENT: &str = "sftp/transfer/progress";
