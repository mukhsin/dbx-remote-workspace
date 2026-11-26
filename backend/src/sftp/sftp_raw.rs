// Minimal sequential SFTP v3 raw-packet client, extracted from
// jinpy666/dbx-plugin-ssh backend/src/sftp_raw.rs (MIT, Copyright (c) 2026
// jinpy.he). Modified from original: only the operation face the six
// byte-faithful name lanes need is kept (INIT/OPENDIR/READDIR/CLOSE, STAT/
// LSTAT, RENAME, MKDIR, RMDIR, REMOVE, OPEN/READ/CLOSE); the write lane
// (OPEN write/WRITE/pipelining/SETSTAT), READLINK and SYMLINK are cut
// (transfers and sftp/write stay on the high-level client by design), the
// in-memory scripted-server test harness is cut (the async client is
// verified against the live container in integration.rs, mirroring the
// reference's own "async client verified on real machines" split), and the
// request timeout widened 10s -> 60s to track this plugin's #206 widening of
// the high-level per-request budget.
//
// Why this exists: the upstream `russh-sftp` crate deserializes file names
// and handles with `from_utf8_lossy`, so under a non-UTF-8 server encoding
// the raw bytes are lost before any higher layer sees them. This client
// speaks the SFTP v3 packet grammar directly (draft-ietf-secsh-filexfer-02),
// strictly sequential (one request, one reply, no pipelining, no extended
// requests), on a channel of its own — never shared with the high-level
// `SftpSession`. Name bytes come back verbatim; interpreting them is
// `sftp_name`'s job.
//
// Attrs are parsed in the v3 layout only: INIT explicitly requests version 3
// and the RFC requires the server to answer with a version no higher.
//
// Real-machine regression that shaped the wire builders (reference CI
// ssh-smoke run 36146663371): MKDIR's wire layout must carry the ATTRS field
// (draft-ietf-secsh-filexfer-02 §5.2) — the OpenSSH sftp-server fatal-exits
// on MKDIR without attrs, which the client sees as channel EOF ("SFTP raw
// read failed: early eof").

use std::time::Duration;

use russh::ChannelStream;
use russh::client::Msg;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

/// One full client over an authenticated channel (the alias the reference
/// kept in ssh.rs:13370).
pub(crate) type RawSftpClient = RawSftp<ChannelStream<Msg>>;

/// Upper bound for one SFTP packet (readdir NAME batches can be large;
/// OpenSSH caps at 256 KiB, widened to 4 MiB for non-standard servers).
const MAX_PACKET_LEN: usize = 4 * 1024 * 1024;
/// READDIR batch entry cap (defends against a hostile server exhausting
/// memory).
const MAX_READDIR_ENTRIES: usize = 100_000;
/// Per-request wait cap, mirroring the high-level session's per-request
/// budget (60s here, this plugin's #206 widening of the reference's 10s).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// READ chunk granularity: the v3 spec's 32 KiB compatibility size.
const READ_CHUNK: usize = 32 * 1024;

// Packet type constants (draft-ietf-secsh-filexfer-02 §3).
const FXP_INIT: u8 = 1;
const FXP_VERSION: u8 = 2;
const FXP_OPEN: u8 = 3;
const FXP_CLOSE: u8 = 4;
const FXP_READ: u8 = 5;
const FXP_LSTAT: u8 = 7;
const FXP_OPENDIR: u8 = 11;
// READDIR is 12 (draft-ietf-secsh-filexfer-02 §3): 16 is REALPATH — it was
// once mistyped as 16, and the OpenSSH sftp-server parsed the frames as
// REALPATH (handle as path, containing NUL bytes), fatal-exited, and the
// channel EOF'd ("SFTP raw read failed: early eof").
const FXP_READDIR: u8 = 12;
const FXP_REMOVE: u8 = 13;
const FXP_MKDIR: u8 = 14;
const FXP_RMDIR: u8 = 15;
const FXP_STAT: u8 = 17;
const FXP_RENAME: u8 = 18;
const FXP_STATUS: u8 = 101;
const FXP_HANDLE: u8 = 102;
const FXP_DATA: u8 = 103;
const FXP_NAME: u8 = 104;
const FXP_ATTRS: u8 = 105;

// STATUS error codes.
const SSH_FX_EOF: u32 = 1;

// ATTRS flag bits (v3).
const ATTR_SIZE: u32 = 0x1;
const ATTR_UIDGID: u32 = 0x2;
const ATTR_PERMISSIONS: u32 = 0x4;
const ATTR_ACMODTIME: u32 = 0x8;
const ATTR_EXTENDED: u32 = 0x10;

// OPEN pflags.
const PFLAGS_READ: u32 = 0x1;

/// The transport subset of v3 attrs (listing and reads).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RawAttrs {
    pub(crate) size: Option<u64>,
    pub(crate) permissions: Option<u32>,
    pub(crate) atime: Option<u32>,
    pub(crate) mtime: Option<u32>,
}

/// One READDIR entry: file-name bytes verbatim plus attrs.
#[derive(Debug, Clone)]
pub(crate) struct RawEntry {
    pub(crate) name: Vec<u8>,
    pub(crate) attrs: RawAttrs,
}

// ---------------------------------------------------------------------------
// Pure codecs (unit-tested; the async client runs against the live container)
// ---------------------------------------------------------------------------

/// Frames one packet: `u32 BE length + payload`.
pub(crate) fn frame_packet(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Builds the INIT request (explicit version 3, no extensions).
pub(crate) fn build_init() -> Vec<u8> {
    let mut payload = vec![FXP_INIT];
    payload.extend_from_slice(&3_u32.to_be_bytes());
    frame_packet(&payload)
}

/// Builds a `type + id + string` request (OPEN/OPENDIR/STAT/LSTAT/REMOVE/
/// RMDIR/READLINK-shaped).
pub(crate) fn build_string_request(kind: u8, id: u32, path: &[u8]) -> Vec<u8> {
    let mut payload = vec![kind];
    payload.extend_from_slice(&id.to_be_bytes());
    payload.extend_from_slice(&(path.len() as u32).to_be_bytes());
    payload.extend_from_slice(path);
    frame_packet(&payload)
}

/// Builds a READDIR request.
fn build_readdir(id: u32, handle: &[u8]) -> Vec<u8> {
    build_string_request(FXP_READDIR, id, handle)
}

/// Builds a MKDIR request: `type + id + path string + ATTRS`. Per
/// draft-ietf-secsh-filexfer-02 §5.2 the final field is ATTRS and is not
/// optional — the OpenSSH sftp-server's `process_mkdir` hits `fatal` when
/// attrs are missing (process exit = channel EOF).
fn build_mkdir(id: u32, path: &[u8], attrs: &RawAttrs) -> Vec<u8> {
    let mut payload = vec![FXP_MKDIR];
    payload.extend_from_slice(&id.to_be_bytes());
    payload.extend_from_slice(&(path.len() as u32).to_be_bytes());
    payload.extend_from_slice(path);
    payload.extend_from_slice(&encode_attrs(attrs));
    frame_packet(&payload)
}

/// Builds a CLOSE request.
fn build_close(id: u32, handle: &[u8]) -> Vec<u8> {
    build_string_request(FXP_CLOSE, id, handle)
}

/// Builds a READ request (v3 has no seek: the offset rides every request).
fn build_read(id: u32, handle: &[u8], offset: u64, len: u32) -> Vec<u8> {
    let mut payload = vec![FXP_READ];
    payload.extend_from_slice(&id.to_be_bytes());
    payload.extend_from_slice(&(handle.len() as u32).to_be_bytes());
    payload.extend_from_slice(handle);
    payload.extend_from_slice(&offset.to_be_bytes());
    payload.extend_from_slice(&len.to_be_bytes());
    frame_packet(&payload)
}

/// Builds a RENAME request (v3: oldpath + newpath, no posix-rename overwrite
/// semantics).
fn build_rename(id: u32, old_path: &[u8], new_path: &[u8]) -> Vec<u8> {
    let mut payload = vec![FXP_RENAME];
    payload.extend_from_slice(&id.to_be_bytes());
    for path in [old_path, new_path] {
        payload.extend_from_slice(&(path.len() as u32).to_be_bytes());
        payload.extend_from_slice(path);
    }
    frame_packet(&payload)
}

/// Builds an OPEN request (read side: pflags + full attrs field, empty attrs
/// = flags 0).
fn build_open(id: u32, path: &[u8], pflags: u32, attrs: &RawAttrs) -> Vec<u8> {
    let mut payload = vec![FXP_OPEN];
    payload.extend_from_slice(&id.to_be_bytes());
    payload.extend_from_slice(&(path.len() as u32).to_be_bytes());
    payload.extend_from_slice(path);
    payload.extend_from_slice(&pflags.to_be_bytes());
    payload.extend_from_slice(&encode_attrs(attrs));
    frame_packet(&payload)
}

/// Parses v3 attrs; returns (attrs, bytes consumed). EXTENDED entries are
/// skipped by length.
pub(crate) fn parse_attrs(buf: &[u8]) -> Result<(RawAttrs, usize), String> {
    let mut cursor = 0;
    let flags = read_u32(buf, &mut cursor)?;
    let mut attrs = RawAttrs::default();
    if flags & ATTR_SIZE != 0 {
        attrs.size = Some(read_u64(buf, &mut cursor)?);
    }
    if flags & ATTR_UIDGID != 0 {
        // uid/gid are dead weight for listing and reads; skip the pair.
        read_u32(buf, &mut cursor)?;
        read_u32(buf, &mut cursor)?;
    }
    if flags & ATTR_PERMISSIONS != 0 {
        attrs.permissions = Some(read_u32(buf, &mut cursor)?);
    }
    if flags & ATTR_ACMODTIME != 0 {
        attrs.atime = Some(read_u32(buf, &mut cursor)?);
        attrs.mtime = Some(read_u32(buf, &mut cursor)?);
    }
    if flags & ATTR_EXTENDED != 0 {
        let count = read_u32(buf, &mut cursor)?;
        for _ in 0..count {
            skip_string(buf, &mut cursor)?;
            skip_string(buf, &mut cursor)?;
        }
    }
    Ok((attrs, cursor))
}

/// Encodes v3 attrs ([`parse_attrs`]'s inverse): only `Some` fields carry
/// flags; the v3 time fields always travel as the atime+mtime pair (a
/// missing side pads with 0).
pub(crate) fn encode_attrs(attrs: &RawAttrs) -> Vec<u8> {
    let mut flags = 0_u32;
    if attrs.size.is_some() {
        flags |= ATTR_SIZE;
    }
    if attrs.permissions.is_some() {
        flags |= ATTR_PERMISSIONS;
    }
    if attrs.atime.is_some() || attrs.mtime.is_some() {
        flags |= ATTR_ACMODTIME;
    }
    let mut out = Vec::with_capacity(32);
    out.extend_from_slice(&flags.to_be_bytes());
    if let Some(size) = attrs.size {
        out.extend_from_slice(&size.to_be_bytes());
    }
    if let Some(permissions) = attrs.permissions {
        out.extend_from_slice(&permissions.to_be_bytes());
    }
    if flags & ATTR_ACMODTIME != 0 {
        out.extend_from_slice(&attrs.atime.unwrap_or(0).to_be_bytes());
        out.extend_from_slice(&attrs.mtime.unwrap_or(0).to_be_bytes());
    }
    out
}

/// Unframes one response payload: returns (type, id_or_none, body).
pub(crate) fn parse_response_header(payload: &[u8]) -> Result<(u8, Option<u32>, &[u8]), String> {
    if payload.is_empty() {
        return Err("SFTP raw response is empty".to_string());
    }
    let kind = payload[0];
    if kind == FXP_VERSION {
        return Ok((kind, None, &payload[1..]));
    }
    if payload.len() < 5 {
        return Err("SFTP raw response is truncated".to_string());
    }
    let id = u32::from_be_bytes(payload[1..5].try_into().unwrap());
    Ok((kind, Some(id), &payload[5..]))
}

/// Parses a NAME body: `count + entries(name bytes, longname bytes, attrs)`.
pub(crate) fn parse_name_entries(body: &[u8]) -> Result<Vec<RawEntry>, String> {
    let mut cursor = 0;
    let count = read_u32(body, &mut cursor)?;
    if count as usize > MAX_READDIR_ENTRIES {
        return Err(format!("SFTP raw readdir batch too large: {count}"));
    }
    let mut entries = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let name = read_string_bytes(body, &mut cursor)?;
        skip_string(body, &mut cursor)?; // longname
        let (attrs, consumed) = parse_attrs(&body[cursor..])?;
        cursor += consumed;
        entries.push(RawEntry { name, attrs });
    }
    Ok(entries)
}

/// Parses a STATUS body: `code` (lang/tag strings tolerated absent).
pub(crate) fn parse_status_code(body: &[u8]) -> Result<u32, String> {
    let mut cursor = 0;
    read_u32(body, &mut cursor)
}

/// Parses a HANDLE body: the handle's raw bytes.
fn parse_handle(body: &[u8]) -> Result<Vec<u8>, String> {
    let mut cursor = 0;
    read_string_bytes(body, &mut cursor)
}

/// Parses a DATA body: the data bytes.
fn parse_data(body: &[u8]) -> Result<Vec<u8>, String> {
    let mut cursor = 0;
    read_string_bytes(body, &mut cursor)
}

/// Parses an ATTRS packet body.
fn parse_attrs_packet(body: &[u8]) -> Result<RawAttrs, String> {
    let (attrs, _) = parse_attrs(body)?;
    Ok(attrs)
}

fn read_u32(buf: &[u8], cursor: &mut usize) -> Result<u32, String> {
    if buf.len() < *cursor + 4 {
        return Err("SFTP raw packet is truncated".to_string());
    }
    let value = u32::from_be_bytes(buf[*cursor..*cursor + 4].try_into().unwrap());
    *cursor += 4;
    Ok(value)
}

fn read_u64(buf: &[u8], cursor: &mut usize) -> Result<u64, String> {
    if buf.len() < *cursor + 8 {
        return Err("SFTP raw packet is truncated".to_string());
    }
    let value = u64::from_be_bytes(buf[*cursor..*cursor + 8].try_into().unwrap());
    *cursor += 8;
    Ok(value)
}

fn read_string_bytes(buf: &[u8], cursor: &mut usize) -> Result<Vec<u8>, String> {
    let len = read_u32(buf, cursor)? as usize;
    if buf.len() < *cursor + len {
        return Err("SFTP raw packet is truncated".to_string());
    }
    let value = buf[*cursor..*cursor + len].to_vec();
    *cursor += len;
    Ok(value)
}

fn skip_string(buf: &[u8], cursor: &mut usize) -> Result<(), String> {
    read_string_bytes(buf, cursor).map(|_| ())
}

// ---------------------------------------------------------------------------
// Sequential client
// ---------------------------------------------------------------------------

/// Sequential raw-packet client holding one channel stream that already
/// requested the `sftp` subsystem.
pub(crate) struct RawSftp<S> {
    stream: S,
    next_id: u32,
    /// Set after one timeout/desync: late reply frames may still sit in the
    /// stream, so any further request would read a stale frame as its reply
    /// (reply-id mismatch cascade). Retiring the whole client with a clear
    /// error beats silently shifting replies.
    poisoned: bool,
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin> RawSftp<S> {
    /// Handshake: sends INIT (version 3) and validates the VERSION reply. A
    /// server version above 3 is refused (v4+ attrs layouts differ; refuse
    /// rather than misparse silently).
    pub(crate) async fn init(stream: S) -> Result<Self, String> {
        let mut client = Self {
            stream,
            next_id: 1,
            poisoned: false,
        };
        client.send(&build_init()).await?;
        let payload = tokio::time::timeout(REQUEST_TIMEOUT, client.recv())
            .await
            .map_err(|_| "SFTP raw init timed out".to_string())??;
        let (kind, _, body) = parse_response_header(&payload)?;
        if kind != FXP_VERSION {
            return Err("SFTP raw handshake got a non-VERSION reply".to_string());
        }
        if body.len() < 4 {
            return Err("SFTP raw VERSION reply is truncated".to_string());
        }
        let version = u32::from_be_bytes(body[..4].try_into().unwrap());
        if version > 3 {
            return Err(format!(
                "SFTP raw client does not support server version {version}"
            ));
        }
        Ok(client)
    }

    /// Lists a directory: OPENDIR -> READDIR loop (STATUS EOF ends it) ->
    /// CLOSE. File names return as raw bytes; decoding is the caller's
    /// (`sftp_name`) job.
    pub(crate) async fn readdir(&mut self, path: &[u8]) -> Result<Vec<RawEntry>, String> {
        let handle = self.opendir(path).await?;
        let mut entries = Vec::new();
        loop {
            let id = self.next_id();
            let reply = self.request(build_readdir(id, &handle), id).await?;
            let (kind, _, body) = parse_response_header(&reply)?;
            match kind {
                FXP_NAME => {
                    let batch = parse_name_entries(body)?;
                    let overflow = entries.len() + batch.len() > MAX_READDIR_ENTRIES;
                    entries.extend(batch);
                    if overflow {
                        let _ = self.close(&handle).await;
                        return Err(format!(
                            "SFTP raw readdir exceeded {MAX_READDIR_ENTRIES} entries"
                        ));
                    }
                }
                FXP_STATUS => {
                    let code = parse_status_code(body)?;
                    if code == SSH_FX_EOF {
                        break;
                    }
                    let _ = self.close(&handle).await;
                    return Err(format!("SFTP raw readdir failed with status {code}"));
                }
                _ => {
                    let _ = self.close(&handle).await;
                    return Err("SFTP raw readdir got an unexpected reply".to_string());
                }
            }
        }
        self.close(&handle).await?;
        Ok(entries)
    }

    /// STAT: attrs for one path.
    pub(crate) async fn stat(&mut self, path: &[u8]) -> Result<RawAttrs, String> {
        let id = self.next_id();
        let reply = self
            .request(build_string_request(FXP_STAT, id, path), id)
            .await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        match kind {
            FXP_ATTRS => parse_attrs_packet(body),
            FXP_STATUS => Err(format!(
                "SFTP raw stat failed with status {}",
                parse_status_code(body)?
            )),
            _ => Err("SFTP raw stat got an unexpected reply".to_string()),
        }
    }

    /// Reads up to `cap` bytes from `offset`: OPEN(READ) once, READ in
    /// [`READ_CHUNK`] steps (explicit offset advance; STATUS EOF or empty
    /// DATA ends it), then CLOSE. `cap` is the caller's max+1 probe so the
    /// truncation flag stays exact; an offset at/after EOF returns empty.
    pub(crate) async fn read_file(
        &mut self,
        path: &[u8],
        offset: u64,
        cap: u64,
    ) -> Result<Vec<u8>, String> {
        let handle = self
            .open_handle(path, PFLAGS_READ, &RawAttrs::default())
            .await?;
        let result = async {
            let mut data = Vec::new();
            let mut position = offset;
            while (data.len() as u64) < cap {
                let requested = (cap - data.len() as u64).min(READ_CHUNK as u64) as u32;
                let id = self.next_id();
                let reply = self
                    .request(build_read(id, &handle, position, requested), id)
                    .await?;
                let (kind, _, body) = parse_response_header(&reply)?;
                let chunk = match kind {
                    FXP_DATA => parse_data(body)?,
                    FXP_STATUS => {
                        let code = parse_status_code(body)?;
                        if code == SSH_FX_EOF {
                            break;
                        }
                        return Err(format!("SFTP raw read failed with status {code}"));
                    }
                    _ => return Err("SFTP raw read got an unexpected reply".to_string()),
                };
                if chunk.is_empty() {
                    break;
                }
                position += chunk.len() as u64;
                data.extend_from_slice(&chunk);
            }
            Ok(data)
        }
        .await;
        self.close(&handle).await?;
        result
    }

    /// LSTAT: attrs for one path without following symlinks (the delete
    /// lane's type dispatch matches the high-level `symlink_metadata`).
    pub(crate) async fn lstat(&mut self, path: &[u8]) -> Result<RawAttrs, String> {
        let id = self.next_id();
        let reply = self
            .request(build_string_request(FXP_LSTAT, id, path), id)
            .await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        match kind {
            FXP_ATTRS => parse_attrs_packet(body),
            FXP_STATUS => Err(format!(
                "SFTP raw lstat failed with status {}",
                parse_status_code(body)?
            )),
            _ => Err("SFTP raw lstat got an unexpected reply".to_string()),
        }
    }

    /// REMOVE: deletes one file (or symlink).
    pub(crate) async fn remove(&mut self, path: &[u8]) -> Result<(), String> {
        let id = self.next_id();
        let reply = self
            .request(build_string_request(FXP_REMOVE, id, path), id)
            .await?;
        self.expect_status_ok(&reply, "remove").await
    }

    /// MKDIR: creates a directory. The v3 wire layout requires the ATTRS
    /// field (draft-ietf-secsh-filexfer-02 §5.2); OpenSSH's sftp-server
    /// fatal-exits at `decode_attrib` without it (channel EOF — the CI
    /// smoke's "SFTP raw read failed: early eof" was exactly this). Empty
    /// attrs (flags=0) make OpenSSH use 0777 & umask, same as the high-level
    /// client's default.
    pub(crate) async fn mkdir(&mut self, path: &[u8]) -> Result<(), String> {
        let id = self.next_id();
        let reply = self
            .request(build_mkdir(id, path, &RawAttrs::default()), id)
            .await?;
        self.expect_status_ok(&reply, "mkdir").await
    }

    /// RMDIR: removes an empty directory.
    pub(crate) async fn rmdir(&mut self, path: &[u8]) -> Result<(), String> {
        let id = self.next_id();
        let reply = self
            .request(build_string_request(FXP_RMDIR, id, path), id)
            .await?;
        self.expect_status_ok(&reply, "rmdir").await
    }

    /// RENAME: renames/moves one path (SFTPv3 never overwrites a target).
    pub(crate) async fn rename(&mut self, old_path: &[u8], new_path: &[u8]) -> Result<(), String> {
        let id = self.next_id();
        let reply = self
            .request(build_rename(id, old_path, new_path), id)
            .await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        match kind {
            FXP_STATUS => {
                let code = parse_status_code(body)?;
                if code == 0 {
                    return Ok(());
                }
                Err(format!("SFTP raw rename failed with status {code}"))
            }
            _ => Err("SFTP raw rename got an unexpected reply".to_string()),
        }
    }

    /// The "STATUS reply -> 0 is success" skeleton shared by REMOVE/MKDIR/
    /// RMDIR.
    async fn expect_status_ok(&mut self, reply: &[u8], op: &str) -> Result<(), String> {
        let (reply_kind, _, body) = parse_response_header(reply)?;
        match reply_kind {
            FXP_STATUS => {
                let code = parse_status_code(body)?;
                if code == 0 {
                    return Ok(());
                }
                Err(format!("SFTP raw {op} failed with status {code}"))
            }
            _ => Err(format!("SFTP raw {op} got an unexpected reply")),
        }
    }

    async fn opendir(&mut self, path: &[u8]) -> Result<Vec<u8>, String> {
        let id = self.next_id();
        let reply = self
            .request(build_string_request(FXP_OPENDIR, id, path), id)
            .await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        match kind {
            FXP_HANDLE => parse_handle(body),
            FXP_STATUS => Err(format!(
                "SFTP raw opendir failed with status {}",
                parse_status_code(body)?
            )),
            _ => Err("SFTP raw opendir got an unexpected reply".to_string()),
        }
    }

    /// CLOSE: releases a handle (open_read's tail; STATUS 0 and EOF both
    /// count as success).
    pub(crate) async fn close(&mut self, handle: &[u8]) -> Result<(), String> {
        let id = self.next_id();
        let reply = self.request(build_close(id, handle), id).await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        if kind == FXP_STATUS {
            let code = parse_status_code(body)?;
            if code == 0 || code == SSH_FX_EOF {
                return Ok(());
            }
            return Err(format!("SFTP raw close failed with status {code}"));
        }
        Err("SFTP raw close got an unexpected reply".to_string())
    }

    /// The OPEN skeleton: any pflags + attrs -> HANDLE.
    async fn open_handle(
        &mut self,
        path: &[u8],
        pflags: u32,
        attrs: &RawAttrs,
    ) -> Result<Vec<u8>, String> {
        let id = self.next_id();
        let reply = self
            .request(build_open(id, path, pflags, attrs), id)
            .await?;
        let (kind, _, body) = parse_response_header(&reply)?;
        match kind {
            FXP_HANDLE => parse_handle(body),
            FXP_STATUS => Err(format!(
                "SFTP raw open failed with status {}",
                parse_status_code(body)?
            )),
            _ => Err("SFTP raw open got an unexpected reply".to_string()),
        }
    }

    /// One send, one recv: sends the frame, reads the reply, checks the
    /// reply id. Timeout/IO failure/mismatched reply all poison the client —
    /// a desynced sequential stream cannot heal, so later requests fail
    /// fast.
    async fn request(&mut self, frame: Vec<u8>, id: u32) -> Result<Vec<u8>, String> {
        if self.poisoned {
            return Err("SFTP raw client is out of sync after an earlier failure".to_string());
        }
        self.send(&frame).await?;
        let payload = match tokio::time::timeout(REQUEST_TIMEOUT, self.recv()).await {
            Ok(Ok(payload)) => payload,
            Ok(Err(error)) => {
                self.poisoned = true;
                return Err(error);
            }
            Err(_) => {
                self.poisoned = true;
                return Err("SFTP raw request timed out".to_string());
            }
        };
        let (_, reply_id, _) = match parse_response_header(&payload) {
            Ok(parsed) => parsed,
            Err(error) => {
                self.poisoned = true;
                return Err(error);
            }
        };
        if reply_id != Some(id) {
            self.poisoned = true;
            return Err("SFTP raw reply id mismatch".to_string());
        }
        Ok(payload)
    }

    fn next_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    async fn send(&mut self, frame: &[u8]) -> Result<(), String> {
        self.stream
            .write_all(frame)
            .await
            .map_err(|error| format!("SFTP raw write failed: {error}"))?;
        self.stream
            .flush()
            .await
            .map_err(|error| format!("SFTP raw flush failed: {error}"))
    }

    async fn recv(&mut self) -> Result<Vec<u8>, String> {
        let mut length = [0_u8; 4];
        self.stream
            .read_exact(&mut length)
            .await
            .map_err(|error| format!("SFTP raw read failed: {error}"))?;
        let len = u32::from_be_bytes(length) as usize;
        if len == 0 || len > MAX_PACKET_LEN {
            return Err(format!("SFTP raw packet length out of range: {len}"));
        }
        let mut payload = vec![0_u8; len];
        self.stream
            .read_exact(&mut payload)
            .await
            .map_err(|error| format!("SFTP raw read failed: {error}"))?;
        Ok(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_carry_big_endian_length() {
        assert_eq!(frame_packet(&[1, 2, 3]), vec![0, 0, 0, 3, 1, 2, 3]);
        assert_eq!(frame_packet(&[]), vec![0, 0, 0, 0]);
    }

    #[test]
    fn init_requests_version_three() {
        let frame = build_init();
        assert_eq!(&frame[..4], &[0, 0, 0, 5]);
        assert_eq!(&frame[4..], &[FXP_INIT, 0, 0, 0, 3]);
    }

    #[test]
    fn string_requests_carry_type_id_and_path_bytes() {
        let frame = build_string_request(FXP_STAT, 7, b"/tmp");
        // type + id + len + path
        assert_eq!(frame.len(), 4 + 1 + 4 + 4 + 4);
        assert_eq!(frame[4], FXP_STAT);
        assert_eq!(&frame[5..9], &7_u32.to_be_bytes());
        assert_eq!(&frame[9..13], &4_u32.to_be_bytes());
        assert_eq!(&frame[13..], b"/tmp");
        let frame = build_close(1, b"h");
        assert_eq!(frame[4], FXP_CLOSE);
        let frame = build_readdir(2, b"h");
        assert_eq!(frame[4], FXP_READDIR);
        let frame = build_read(3, b"h", 9, 100);
        assert_eq!(frame[4], FXP_READ);
        // type + id + handle len + handle, then offset/len.
        assert_eq!(&frame[14..22], &9_u64.to_be_bytes());
        assert_eq!(&frame[22..26], &100_u32.to_be_bytes());
    }

    /// Request type codes against the draft-02 literals: guards the
    /// self-consistency blind spot where a constant and a validator share the
    /// same wrong value (READDIR was once 16 = REALPATH; the offline stubs
    /// could not see it, the real sftp-server fatal-exited instead).
    #[test]
    fn request_type_codes_match_draft02_literals() {
        assert_eq!(FXP_INIT, 1_u8);
        assert_eq!(FXP_VERSION, 2_u8);
        assert_eq!(FXP_OPEN, 3_u8);
        assert_eq!(FXP_CLOSE, 4_u8);
        assert_eq!(FXP_READ, 5_u8);
        assert_eq!(FXP_LSTAT, 7_u8);
        assert_eq!(FXP_OPENDIR, 11_u8);
        assert_eq!(FXP_READDIR, 12_u8);
        assert_eq!(FXP_REMOVE, 13_u8);
        assert_eq!(FXP_MKDIR, 14_u8);
        assert_eq!(FXP_RMDIR, 15_u8);
        // 16 = REALPATH: this client never sends it (no constant on purpose).
        assert_eq!(FXP_STAT, 17_u8);
        assert_eq!(FXP_RENAME, 18_u8);
        assert_eq!(FXP_STATUS, 101_u8);
        assert_eq!(FXP_HANDLE, 102_u8);
        assert_eq!(FXP_DATA, 103_u8);
        assert_eq!(FXP_NAME, 104_u8);
        assert_eq!(FXP_ATTRS, 105_u8);
        // The two frames that matter most, pinned by literal byte again.
        assert_eq!(build_readdir(2, b"h")[4], 12_u8);
        assert_eq!(build_string_request(FXP_OPENDIR, 3, b"h")[4], 11_u8);
    }

    /// The MKDIR wire layout carries the ATTRS field (draft-02 §5.2): the
    /// OpenSSH sftp-server fatal-exits on a missing attrs field and the
    /// channel EOFs — the real-machine regression this module pins offline.
    #[test]
    fn mkdir_requests_carry_the_attrs_field() {
        let path = b"/tmp/dir\xe9";
        let frame = build_mkdir(4, path, &RawAttrs::default());
        assert_eq!(frame[4], FXP_MKDIR);
        assert_eq!(&frame[5..9], &4_u32.to_be_bytes());
        assert_eq!(&frame[9..13], &(path.len() as u32).to_be_bytes());
        // The path string is followed by flags=0 attrs closing the packet.
        let attrs_at = 4 + 1 + 4 + 4 + path.len();
        assert_eq!(&frame[attrs_at..], &0_u32.to_be_bytes());
    }

    #[test]
    fn response_header_splits_type_and_id() {
        let payload = [FXP_HANDLE, 0, 0, 0, 9, 1, b'h'];
        let (kind, id, body) = parse_response_header(&payload).unwrap();
        assert_eq!(kind, FXP_HANDLE);
        assert_eq!(id, Some(9));
        assert_eq!(body, &[1, b'h']);
        // VERSION has no id.
        let payload = [FXP_VERSION, 0, 0, 0, 3];
        let (kind, id, body) = parse_response_header(&payload).unwrap();
        assert_eq!(kind, FXP_VERSION);
        assert_eq!(id, None);
        assert_eq!(body, &[0, 0, 0, 3]);
        assert!(parse_response_header(&[]).is_err());
        assert!(parse_response_header(&[FXP_STATUS, 0, 0]).is_err());
    }

    #[test]
    fn attrs_decode_v3_layouts() {
        // flags=0: empty attrs.
        let (attrs, used) = parse_attrs(&0_u32.to_be_bytes()).unwrap();
        assert_eq!(attrs, RawAttrs::default());
        assert_eq!(used, 4);
        // size + permissions + acmodtime + skipped extensions.
        let mut buf = Vec::new();
        let flags = ATTR_SIZE | ATTR_PERMISSIONS | ATTR_ACMODTIME | ATTR_EXTENDED;
        buf.extend_from_slice(&flags.to_be_bytes());
        buf.extend_from_slice(&4096_u64.to_be_bytes());
        buf.extend_from_slice(&0o100644_u32.to_be_bytes());
        buf.extend_from_slice(&100_u32.to_be_bytes()); // atime
        buf.extend_from_slice(&200_u32.to_be_bytes()); // mtime
        buf.extend_from_slice(&1_u32.to_be_bytes()); // extension count
        buf.extend_from_slice(&2_u32.to_be_bytes());
        buf.extend_from_slice(b"ex");
        buf.extend_from_slice(&1_u32.to_be_bytes());
        buf.extend_from_slice(b"v");
        let (attrs, used) = parse_attrs(&buf).unwrap();
        assert_eq!(attrs.size, Some(4096));
        assert_eq!(attrs.permissions, Some(0o100644));
        assert_eq!(attrs.mtime, Some(200));
        assert_eq!(used, buf.len());
        // Skipping uid/gid must not shift later fields (v3 order: size first).
        let mut buf = Vec::new();
        buf.extend_from_slice(&(ATTR_UIDGID | ATTR_SIZE).to_be_bytes());
        buf.extend_from_slice(&7_u64.to_be_bytes());
        buf.extend_from_slice(&1000_u32.to_be_bytes());
        buf.extend_from_slice(&1000_u32.to_be_bytes());
        let (attrs, _) = parse_attrs(&buf).unwrap();
        assert_eq!(attrs.size, Some(7));
        // Truncation is refused.
        assert!(parse_attrs(&(ATTR_SIZE | ATTR_UIDGID).to_be_bytes()).is_err());
    }

    #[test]
    fn name_entries_decode_raw_filename_bytes() {
        // Two entries: latin-1 "caf\xe9" and UTF-8 "生产".
        let mut body = Vec::new();
        body.extend_from_slice(&2_u32.to_be_bytes());
        body.extend_from_slice(&4_u32.to_be_bytes());
        body.extend_from_slice(b"caf\xe9");
        body.extend_from_slice(&0_u32.to_be_bytes()); // empty longname
        body.extend_from_slice(&ATTR_SIZE.to_be_bytes());
        body.extend_from_slice(&12_u64.to_be_bytes());
        body.extend_from_slice(&6_u32.to_be_bytes());
        body.extend_from_slice("生产".as_bytes());
        body.extend_from_slice(&0_u32.to_be_bytes());
        body.extend_from_slice(&ATTR_SIZE.to_be_bytes());
        body.extend_from_slice(&24_u64.to_be_bytes());
        let entries = parse_name_entries(&body).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, b"caf\xe9".to_vec());
        assert_eq!(entries[0].attrs.size, Some(12));
        assert_eq!(entries[1].name, "生产".as_bytes().to_vec());
        assert_eq!(entries[1].attrs.size, Some(24));
        // Truncation is refused.
        assert!(parse_name_entries(&2_u32.to_be_bytes()).is_err());
    }

    #[test]
    fn status_handle_data_packets_parse() {
        assert_eq!(
            parse_status_code(&SSH_FX_EOF.to_be_bytes()).unwrap(),
            SSH_FX_EOF
        );
        assert_eq!(parse_handle(&[0, 0, 0, 1, b'h']).unwrap(), b"h".to_vec());
        let mut data = 3_u32.to_be_bytes().to_vec();
        data.extend_from_slice(b"abc");
        assert_eq!(parse_data(&data).unwrap(), b"abc".to_vec());
    }

    #[test]
    fn rename_requests_carry_both_path_strings() {
        let frame = build_rename(9, b"/old\xE9", b"/new");
        // type + id + (len + path) * 2
        assert_eq!(frame.len(), 4 + 1 + 4 + 4 + 5 + 4 + 4);
        assert_eq!(frame[4], FXP_RENAME);
        assert_eq!(&frame[5..9], &9_u32.to_be_bytes());
        assert_eq!(&frame[9..13], &5_u32.to_be_bytes());
        assert_eq!(&frame[13..18], b"/old\xE9");
        assert_eq!(&frame[18..22], &4_u32.to_be_bytes());
        assert_eq!(&frame[22..], b"/new");
    }

    #[test]
    fn encode_attrs_round_trips_the_parsed_subset() {
        // Empty attrs.
        assert_eq!(encode_attrs(&RawAttrs::default()), 0_u32.to_be_bytes());
        // The atime/mtime pair encodes together.
        let attrs = RawAttrs {
            atime: Some(100),
            mtime: Some(200),
            ..RawAttrs::default()
        };
        let mut expected = ATTR_ACMODTIME.to_be_bytes().to_vec();
        expected.extend_from_slice(&100_u32.to_be_bytes());
        expected.extend_from_slice(&200_u32.to_be_bytes());
        assert_eq!(encode_attrs(&attrs), expected);
        // Parse <-> encode closes over every field this client uses.
        let mut buf = Vec::new();
        let flags = ATTR_SIZE | ATTR_PERMISSIONS | ATTR_ACMODTIME;
        buf.extend_from_slice(&flags.to_be_bytes());
        buf.extend_from_slice(&9_u64.to_be_bytes());
        buf.extend_from_slice(&0o100755_u32.to_be_bytes());
        buf.extend_from_slice(&11_u32.to_be_bytes());
        buf.extend_from_slice(&22_u32.to_be_bytes());
        let (attrs, _) = parse_attrs(&buf).unwrap();
        assert_eq!(attrs.size, Some(9));
        assert_eq!(attrs.permissions, Some(0o100755));
        assert_eq!(attrs.atime, Some(11));
        assert_eq!(attrs.mtime, Some(22));
        assert_eq!(encode_attrs(&attrs), buf);
    }

    #[test]
    fn read_requests_target_the_handle_with_offset_and_len() {
        // OPEN: type + id + len+path + pflags + attrs(flags=0).
        let frame = build_open(5, b"/up/a\xE9.bin", PFLAGS_READ, &RawAttrs::default());
        assert_eq!(frame[4], FXP_OPEN);
        assert_eq!(&frame[5..9], &5_u32.to_be_bytes());
        let path_len = 10_u32.to_be_bytes();
        assert_eq!(&frame[9..13], &path_len);
        assert_eq!(&frame[13..23], b"/up/a\xE9.bin");
        assert_eq!(&frame[23..27], &PFLAGS_READ.to_be_bytes());
        assert_eq!(&frame[27..], &0_u32.to_be_bytes()); // empty attrs
    }
}
