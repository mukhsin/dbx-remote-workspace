# AUDIT, technical spike DBX Remote Workspace

Tanggal: 2026-11-25. Metode: dua repositori referensi di-clone shallow, diaudit dua explorer paralel (GLM-5.3 thinking high), disintesis satu explainer (GLM-5.3 thinking high), lalu direview dan disetujui di thread utama. Temuan mentah: `docs/audit/findings-dbx-plugin-ssh.md` dan `docs/audit/findings-dbx-logviewer.md`. Requirement: `docs/REQUIREMENTS.md` v1.4.

Lokasi clone referensi: `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh` dan `D:\Code\dbx-remote-workspace-refs\repos\dbx-logviewer` (dipindah dari scratch C: pada 2026-11-26). Semua path `repos/...` di dokumen ini merujuk ke folder itu.

Ringkasan bahasa Indonesia: kedua repo menyelesaikan dua sisi kebutuhan kita di skala sangat berbeda. dbx-plugin-ssh (MIT, ~95 ribu baris Rust plus ~75 ribu baris TS/Vue) menyumbang SDK sidecar yang bisa di-vendor, engine SSH/SFTP yang ter-hardening, dan protokol transfer binary yang teruji. dbx-logviewer (Apache-2.0, ~3,4 ribu baris) menyumbang path guard, line filter, dan tail engine yang diekstrak dengan refactor. Dua frontend ditulis ulang untuk Svelte 5. Tiga koreksi besar pada rencana kita: klaim 4 MiB di requirement salah, SDK tidak ada di crates.io sehingga wajib vendor, dan payload log harus pindah ke binary channel.

## Overview

The two reference repos solve two halves of DBX Remote Workspace at very different scales. `repos/dbx-plugin-ssh` is a ~95k-line-Rust plus ~75k-line-TS production plugin (MIT) whose value to us is almost entirely in its Rust backend: a vendored, self-contained implementation of the DBX sidecar protocol (`shared/sdk/rust/dbx-plugin-sdk`), a hardened SSH dial/auth/ProxyJump chain with strict known-hosts verification (`backend/src/host_key.rs`, parts of the 18,457-line `backend/src/ssh.rs`), a complete SFTP engine with byte-faithful filenames, and a battle-tested chunked binary transfer protocol. Its Vue 3 frontend is a rewrite for us, but its framework-agnostic TypeScript libs (drag-and-drop, host-bridge adapters) port directly. `repos/dbx-logviewer` is a ~3.4k-line Apache-2.0 plugin whose backend log modules (path guard, line filter, tail engine, chunked download) are extractable with refactoring, but whose SSH layer, regex engine, and entire vanilla-JS Chinese UI are reference-only or dead.

The most consequential corrections to our plan: the "4 MiB inline limit" in REQUIREMENTS.md is wrong as stated (the real limits are 8 MiB JSON / 64 MiB binary frames in the sidecar protocol, plus plugin-chosen 1 MiB direct-write and 256 KiB default-read caps); `dbx-plugin-sdk` is not on crates.io so we must vendor it and pin with `[patch.crates-io]`; and log streaming must move from logviewer's JSON events to the ssh repo's binary-channel design to survive our own payload-heavy log requirements.

## Key concepts

- **Sidecar protocol v1 (the SDK)**, framed stdio transport between DBX host and plugin backend: each frame is `1-byte kind (0=JSON, 1=BINARY) + u32 BE length`; binary frames carry `u16 BE channel-len + channel name + data`. Limits: JSON 8 MiB, binary 64 MiB (`shared/sdk/rust/dbx-plugin-sdk/src/lib.rs:12-13`). The same crate provides `PluginServer` (worker pool), `PluginEmitter` (events + binary out), `HostClient` (plugin-to-host JSON-RPC, user-input prompts), and `ChannelExecutor` (per-channel FIFO lanes with panic isolation, `lib.rs:651`).
- **Binary channels**, named, ordered lanes (e.g. `sftp/upload/<taskId>`) used by the ssh repo for bulk data both directions; requires the `host.binary` permission (`repos/dbx-plugin-ssh/manifest.json:16-24`). Logviewer does not use them at all.
- **Push upload / pull download**, uploads: UI pushes chunks via `window.dbxPlugin.sendBinary()`, each frame prefixed with an 8-byte big-endian offset; downloads: UI invokes an RPC per chunk, sidecar pushes data back on a binary channel.
- **Lifecycle contract**, DBX host drives `connection/test|connect|disconnect`; secrets are resolved host-side from the DBX Secret Store (manifest fields with `binding:"password"`/`binding:"secret"`) and injected in the connect payload. The webview never sees credentials.
- **Session model (ssh repo)**, one authenticated SSH transport per connection, refcounted via `SharedTransportLease`; sessions (PTY, SFTP, transfers) hang off it; "duplicate session" reuses the transport without re-auth.
- **Tail engine (logviewer)**, a polling offset reader on a `std::thread` per stream: read last 256 KB for initial lines, then poll file length every 500 ms (local) / 2 s (SSH), read `[offset, len)` in up to 1 MB chunks, emit `logs/append` events; rotation = length shrank, reset to 0.
- **Latent limit mismatch**, the ssh repo's frontend gates editor saves at 4 MiB (`MAX_DIRECT_WRITE_BYTES`, `frontend/src/composables/useFilePreview.ts:37`) but its backend rejects direct writes over 1 MiB (`backend/src/ssh.rs:5711-5725`). A 1 to 4 MiB save passes the UI gate and fails server-side. Both numbers exist in the reference; neither is a host limit.

## How it works

### dbx-plugin-ssh (MIT, v0.7.16-beta.1)

Identity and packaging. `manifest.json` declares identity `io.dbx.ssh`, engines `dbx >=0.6.59, host_api >=1.0.0`, permissions `host.events, host.binary, host.filesystem, host.workbench, host.storage, host.clipboard:read, host.ai`, backend entrypoint `transport: "stdio-framed"`, `executable: bin/dbx-plugin-ssh`, and a UI entry `ui/index.html`. `dbx-plugin.toml` declares the Rust backend and packages `["assets", "ui"]`. 18 contributions cover connection providers (SSH, local shell, VNC, RDP, 43 form fields), 5 workbenches, an `sftp:` filesystem-provider, context menus, commands, and MCP toolsets. `frontend/build.mjs` runs Vite with `codeSplitting: false` and then inlines all JS and CSS (with `</script` / `<!--` escaping) into a single self-contained `ui/index.html`.

Boot and connection. The host pushes `connection/connect` with `{connection: {id, host, port, username, external_config, connection_secrets, runtime}}`. `main.rs` dispatches to `StoredConnection::from_lifecycle_params` (`backend/src/model.rs`), which parses jump hosts, proxy, sudo/TOTP flags, and maps `connection_secrets` to password/private key/passphrase. The webview then calls `ssh/session/open` when a terminal or SFTP pane needs a live session; `SshRuntime::open_session` (`backend/src/ssh.rs`) drives `connect_authenticated`: optional SOCKS/HTTP proxy on first dial, then each jump host via `dial_and_authenticate` to `DialTarget::through_jump` (direct-tcpip channel, handles kept alive by refcounted `SharedTransportLease`), then the target dial. `HostKeyVerifier::check` (`backend/src/host_key.rs`) consults an OpenSSH-format known_hosts store under the plugin data dir (`DBX_PLUGIN_DATA_DIR` env, resolved in `main.rs`); an unknown key raises a `HostKeyChallenge` through `PromptBroker` to the SDK's `HostClient` user-input prompt, the `DialDeadline` pauses during the dialog (up to 300 s) so host-key verification never eats the connect timeout. A changed key is rejected outright. Auth runs `authenticate_auto` (password, key, keyboard-interactive up to 4 rounds, agent).

Browse. `invoke("sftp/list", {sessionId, path})` goes to `sftp_list_path`, then russh-sftp `read_dir` (or the hand-rolled raw SFTPv3 client in `backend/src/sftp_raw.rs` when non-UTF-8 (latin-1) filename bytes must be preserved; russh-sftp is lossy there; encoding policy is connection-override > global pref > auto in `sftp_name.rs`). The full sorted entry array returns in one JSON response; there is no backend pagination (virtual scrolling is frontend-only).

Transfer. Upload: `sftp/upload/start` allocates a task, spools into `upload-<taskId>.part` plus sidecar metadata, and returns `{taskId, chunkSize: 262144, resumeOffset}`. The frontend loop (`frontend/src/composables/useTransferQueue.ts:445-465`) reads a 256 KiB chunk, builds `Uint8Array(8 + chunk)` with the 8-byte BE offset at the head, calls `sendBinary("sftp/upload/<taskId>", payload)`, and awaits the `sftp/upload/ack` event (with backoff polling of `sftp/transfer/status` on ack loss). `sftp/upload/finish` deliberately returns before the remote push completes; long-held RPCs get killed by bridge deadlines (their issue #60), so completion is event-driven with a frontend watchdog. The sidecar pushes via SFTP (write pipeline depth 64) and commits atomically: rename `.part` to target with a backup (`commit_remote_file`). Cancel/resume/pause ride `sftp/transfer/cancel|status` and the spool metadata. Transfer caps: 256 KiB chunk, 16 GiB max (`backend/src/model.rs` consts). Download is pull-based: `sftp/download/start`, then per-chunk `sftp/download/next {taskId, offset}`; the sidecar reads and emits `emitter.binary("sftp/download/<taskId>", [offset | data])` and returns `{offset, length, eof}`.

Small reads/writes. `sftp/read {path, offset, maxBytes}` goes to `sftp_read_path` (`backend/src/ssh.rs:5653-5679`): seek + `take(max_bytes+1)` so it can report `truncated`, response carries base64. The host-filesystem variant (`main.rs:2465-2481`) defaults `maxBytes` to 256 KiB. `sftp/write {path, dataBase64, create, overwrite}` goes to `sftp_write_path` (`ssh.rs:5711-5750`): rejects over `1024 * 1024` with "Direct filesystem writes are limited to 1 MiB; use the streaming transfer API", then writes temp + atomic rename with backup. The editor/preview frontend gates at 1 MiB inline preview and 4 MiB editable-save (`useFilePreview.ts:35-37`), which exceeds the backend's 1 MiB write cap, a latent inconsistency we must not inherit.

```mermaid
sequenceDiagram
    participant UI as Vue UI (iframe)
    participant Host as DBX Host
    participant SC as Rust sidecar (SDK, stdio-framed)
    participant R as Remote SSH/SFTP

    Host->>SC: connection/connect {id, host, secrets (host-resolved)}
    Note over SC: StoredConnection::from_lifecycle_params
    UI->>SC: invoke ssh/session/open
    SC->>SC: proxy/jump dial, HostKeyVerifier.check
    alt unknown host key
        SC->>Host: host/requestUserInput (fingerprint)
        Host-->>SC: accept -> TOFU learn; changed key -> reject
    end
    SC->>R: authenticate_auto, open channel
    UI->>SC: invoke sftp/list {path}
    SC-->>UI: JSON entries (russh-sftp or raw latin-1 client)
    Note over UI,SC: Upload = push on binary channel
    UI->>SC: invoke sftp/upload/start -> {taskId, 256KiB, resumeOffset}
    loop per chunk
        UI->>SC: sendBinary "sftp/upload/<taskId>" [8B offset | chunk]
        SC-->>UI: event sftp/upload/ack (+ throttled progress)
    end
    UI->>SC: invoke sftp/upload/finish (returns immediately)
    SC->>R: background push, .part -> atomic rename (+backup)
    SC-->>UI: event terminal progress
    Note over UI,SC: Download = pull per chunk
    UI->>SC: invoke sftp/download/next {taskId, offset}
    SC-->>UI: binary "sftp/download/<taskId>" [offset | data]
```

### dbx-logviewer (Apache-2.0, v0.2.1)

Shape. A minimal plugin: `backend/src/main.rs` holds three mutex maps (`sessions`, `tails`, `ssh_lives`) and routes 9 methods through the SDK's `PluginHandler`. Limits live as constants in `main.rs:40-45`: only `.log`/`.out` extensions, `MAX_RETURN_LINES = 20000` (comment says: to stay under the 8MB JSON cap), page up to 500, 500 ms tail poll. Manifest permissions are only `host.storage` + `host.events` (`manifest.json:14`), no `host.binary`, and `ui/app.js` contains no `sendBinary`/`onBinary` call: all data crosses as JSON strings. The frontend is `ui/index.html` + `app.js` + `style.css` (91/500/277 lines), no framework, no build, no package.json.

Connect. The connection-provider form collects log roots and an optional SSH block (host/user/auth/fingerprint; secrets bind via `binding:"secret"`). `connection/test` then `connection/connect` (`backend/src/lifecycle.rs`) parses roots, and in SSH mode opens one russh 0.63 + SFTP session stored in `ssh_lives[connectionId]` (`backend/src/ssh.rs`, `session.rs`). Host-key policy is fingerprint pinning: empty fingerprint = trust-on-test, filled = strict SHA256 compare with a mismatch error that surfaces the server's fingerprint.

Browse, search, tail, download. `logs/browse` does a one-level listing (local `std::fs` or SFTP twin in `browse.rs`), filtering to log names (including rotated `audit.log.1` via `path.rs::is_log_name`). Selecting a file triggers `logs/search {file, keyword, regex, level, startTime, endTime, page, pageSize, context}`: `search.rs` streams the file line-by-line through `match_line` (keyword/multi-word AND/regex/level/time-range), buffers up to 20,000 hits in memory, slices the requested page, and optionally re-reads the file a second pass for context windows. The level filter is substring containment on the uppercased line (`search.rs:99`), `[INF]` will not match `INFO`. The timestamp parser `parse_time_num` handles loose formats and tz suffixes but converts through a hardwired +28800 offset (`search.rs:194`): a `Z`-suffixed UTC timestamp is silently shifted 8 hours. `logs/tail {file, lastN:200}` spawns a `std::thread` (`tail.rs`): reads the last 256 KB for initial lines, then polls length every 500 ms (local) / 2 s (SSH), reads new bytes in up to 1 MB chunks, emits `logs/append` events `{streamId, lines, reset?}`; rotation = length shrank, offset = 0 (`tail.rs:58-59`); stop via an `AtomicBool` registry. `logs/downloadChunk {offset, length}` returns up to 5000 filtered lines per call where `offset` counts matched lines, each call re-scans and re-filters from byte 0 (`download.rs:49-59`), so large filtered downloads degrade roughly quadratically. The frontend loop re-assembles and saves via `window.dbxPlugin.fileTransfer.beginSave/write/finish` (desktop) or a Blob URL (web) (`ui/app.js:379-396`).

```mermaid
sequenceDiagram
    participant UI as Vanilla JS ui/app.js
    participant Host as DBX Host
    participant SC as Rust sidecar (SDK, JSON only)
    participant FS as Local FS or SFTP (ssh_lives)

    Host->>SC: connection/test, connection/connect
    SC->>FS: (SSH mode) russh 0.63 + SFTP session, fingerprint pin
    SC-->>Host: ok -> Session in sessions[connectionId]
    UI->>SC: invoke logs/browse {dir}
    SC-->>UI: JSON {dirs, entries} (.log/.out only, 1 level)
    UI->>SC: invoke logs/search {file, filters, page}
    Note over SC: stream whole file, match_line, buffer max 20000 hits
    SC-->>UI: JSON {total, lines} (8MB frame cap)
    UI->>SC: invoke logs/tail {file, lastN}
    Note over SC: thread: read last 256KB, poll length 500ms/2s
    loop new bytes
        SC-->>UI: event logs/append {streamId, lines, reset?}
    end
    UI->>SC: invoke logs/downloadChunk {offset(lines), length}
    Note over SC: re-scan + re-filter from byte 0 each call
    SC-->>UI: JSON {lines, nextOffset, eof}
    UI->>UI: reassemble, fileTransfer.beginSave or Blob
```

## Where things live

D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh (start here):

- `shared/sdk/rust/dbx-plugin-sdk/src/lib.rs`, the whole sidecar protocol (frame format, limits, `ChannelExecutor`, `HostClient`, `PluginEmitter`). Vendored crate, Apache-2.0.
- `shared/frontend/`, host-bridge normalizers: `binaryEvent.ts` (`data` vs `dataBase64`), `pluginStorage.ts` (host.storage KV, opaque-origin workaround), `themeSync.ts`, `editorTheme.ts`, `hostThemeRuntime.ts`. Pure TS.
- `backend/src/main.rs`, dispatch (~130 methods), binary channel router, `plugin_data_dir()`.
- `backend/src/ssh.rs`, the 18,457-line monolith: connection, session, auth, SFTP ops, transfer engine.
- `backend/src/host_key.rs`, known-hosts verifier (self-contained, well-tested).
- `backend/src/sftp_raw.rs`, `sftp_name.rs`, `sftp_ext.rs`, latin-1-safe SFTP, name encoding, extended ops.
- `backend/src/transfer_multistream.rs`, `progress_throttle.rs`, `backend/src/model.rs`, transfer tuning and constants.
- `frontend/src/composables/useTransferQueue.ts`, `frontend/src/lib/{dropEntries,hostFileDrop,clipboardFiles,batchUpload,folderUpload}.ts`, port/vendor candidates.
- `frontend/src/composables/useFilePreview.ts`, editor/preview policy reference.
- `frontend/src/mockDbxHost.ts`, in-browser host mock.
- `manifest.json`, `dbx-plugin.toml`, `frontend/build.mjs`, packaging template.
- Skip wholesale: `backend/vendor/*` (ironrdp), `frontend/vendor/*`, terminal/VNC/RDP/docker/MCP modules, `frontend/src/lib/i18n.ts` strings.

D:\Code\dbx-remote-workspace-refs\repos\dbx-logviewer:

- `backend/src/path.rs`, root/safe_join/is_log_name guard (17 tests total across the pure modules).
- `backend/src/search.rs`, `match_line`, pagination, context expansion, `parse_time_num` (UTC+8 hardwire).
- `backend/src/tail.rs`, polling tail engine. `backend/src/download.rs`, chunked download (line-count offsets).
- `backend/src/regex.rs`, `SimpleRegex` (replace with the `regex` crate).
- `backend/src/ssh.rs`, `session.rs`, `lifecycle.rs`, `browse.rs`, reference only.
- `ui/app.js`, patterns to salvage (escape/stash highlight, event-compat shim, download loop), otherwise dead.
- `docs/DEV.md`, the crates.io/build constraint documentation.

## Gotchas

1. The "4 MiB inline limit" is not a host limit. The sidecar protocol caps are 8 MiB JSON / 64 MiB binary (`shared/sdk/rust/dbx-plugin-sdk/src/lib.rs:12-13`); everything smaller (1 MiB direct write at `backend/src/ssh.rs:5720`, 256 KiB default read at `backend/src/main.rs:2471`, 4 MiB raw SFTPv3 packet at `backend/src/sftp_raw.rs:26`, 4 MiB frontend editor-save gate at `useFilePreview.ts:37`) is the reference plugin's own engineering choice. Worse, the reference's own two numbers disagree: a 1 to 4 MiB editor save passes its frontend gate and is rejected by its backend. Our requirements inherited the confusion.
2. The SDK is not on crates.io (`repos/dbx-logviewer/docs/DEV.md:21-23` builds it only via `--config 'patch.crates-io...'` pointing at the DBX CLI's bundled copy). The ssh repo sidesteps this by vendoring the crate and pinning `[patch.crates-io] dbx-plugin-sdk = { path = "../shared/sdk/rust/dbx-plugin-sdk" }` (`backend/Cargo.toml:139-141`). The vendored crate declares `license = "Apache-2.0"` in its `Cargo.toml` but ships no LICENSE file. If we vendor it, we must add the Apache-2.0 text ourselves.
3. Ordering on binary channels is an SDK feature, not the host's. Per-channel FIFO lanes (`ChannelExecutor`, `lib.rs:651`) are what make the offset-prefixed transfer protocol safe; terminal frames carry a sequence number, but ordering is enforced by the lane. Any protocol we design on top must respect one-lane-per-channel.
4. Never hold an RPC open for a long transfer. `sftp/upload/finish` returns before the push because bridge deadlines kill long RPCs (their issue #60); completion arrives via events plus a watchdog polling `sftp/transfer/status` with 1 s to 15 s backoff. Reuse this pattern for our `transfer/start`/`logs/tail` completions.
5. Bridge drift is real and normalized in `shared/frontend`. Binary events arrive as `data: Uint8Array` on new bridges and `dataBase64: string` on Host API 1.0 (`binaryEvent.ts:5-28`); the workbench iframe is opaque-origin so `localStorage` throws (`pluginStorage.ts`); theme arrives via appearance vs a legacy channel. These adapters encode the fragile knowledge, vendor them, do not rewrite them.
6. Logviewer's tail can miss same-size truncation (`tail.rs:58-59` detects only length shrink) and its time filter silently shifts UTC timestamps by +8 h (`search.rs:194`). Both must be fixed during extraction, not inherited.
7. Logviewer's download offsets count matched lines, not bytes (`download.rs:49-59`), and each call re-filters from byte 0, quadratic on large filtered exports.
8. `ui/` must be self-contained. `frontend/build.mjs` inlines everything into one `index.html` with `</script`/`<!--` escaping after a `codeSplitting: false` Vite build. `dbx-plugin.toml` packages `["assets", "ui"]`, so a multi-file `ui/` directory appears permitted, relevant when we decide how Monaco's bulk fits.
9. Host-key UX detail worth copying: the dial deadline suspends during the verification dialog (`DialDeadline` + `PromptBroker`, 300 s), so first-connect verification never times out the connection. Logviewer's alternative (fingerprint field, TOFU-on-test) is a useful cross-check but weaker than our FR-1.5.
10. latin-1 filenames needed a second SFTP client. russh-sftp mangles non-UTF-8 names; the ssh repo wrote a raw SFTPv3 packet client (`sftp_raw.rs`) purely to preserve bytes. If we care about legacy servers, this comes with the extraction.
11. No git provenance. Both clones are squashed to a single commit; neither repo has per-file copyright headers or NOTICE files (verified: no `SPDX-License-Identifier` anywhere in either source tree). Origin and license markers are entirely our job when we copy.
12. russh version split. ssh repo: `russh = "0.62"` (`backend/Cargo.toml:41`); logviewer: `russh = "0.63"` with different features (`backend/Cargo.toml:14`). We take one engine (ssh repo's 0.62); logviewer's log modules must be extracted without its SSH layer.

## Consolidated reuse matrix

| Component | Source repo and path | Verdict | Requirement IDs |
|---|---|---|---|
| Sidecar protocol SDK (framed transport, 8/64 MiB limits, `ChannelExecutor`, `HostClient`, `PluginEmitter`) | ssh: `shared/sdk/rust/dbx-plugin-sdk` | vendor as-is (+ Apache-2.0 license text, `[patch.crates-io]` pin) | section 6 RPC contract, NFR-2.2 (corrected), M1, underpins M2 to M5 |
| Host-bridge frontend adapters (`binaryEvent`, `pluginStorage`, `themeSync`, `editorTheme`, `hostThemeRuntime`) | ssh: `shared/frontend/*.ts` | vendor as-is (pure TS, framework-agnostic) | section 6 `window.dbxPlugin`, NFR-4.1, NFR-4.5, M1 |
| Known-hosts verifier (OpenSSH-format store, TOFU, changed-key rejection) | ssh: `backend/src/host_key.rs` | vendor as-is (wire to our data dir) | FR-1.5, NFR-3, M1 |
| SSH dial + auth + ProxyJump + `DialDeadline`/`PromptBroker` | ssh: `backend/src/ssh.rs` (`connect_authenticated`, `dial_and_authenticate`, `authenticate_*`, `DialTarget`) | extract and refactor into `ssh/{manager,connection,auth,proxy}` (strip terminal/sudo/vault coupling) | FR-1.1, FR-1.6, FR-1.7, M1 |
| Session/transport lifecycle (session table, `SharedTransportLease`, refcount, cleanup) | ssh: `backend/src/ssh.rs` (`SessionEntry`, `open_session`) | extract and refactor into `sessions/` | FR-1.2, FR-1.3, section 6 session model, M1 |
| SFTP ops + latin-1 raw client + name encoding + atomic commit | ssh: `ssh.rs` `sftp_*` fns, `sftp_raw.rs`, `sftp_name.rs`, `sftp_ext.rs` | extract and refactor into `sftp/{client,browser,operations,metadata}` | FR-2.2, FR-2.12, NFR-2.5, M2 |
| Transfer engine subset (spool `.part`, 256 KiB chunks, ack+watchdog, background finish, cancel, throttle, resume) | ssh: `ssh.rs` (start/append/finish/cancel), `progress_throttle.rs`, `model.rs` consts; drop multistream/gzip/lzpack/sudo lanes for MVP | extract and refactor into `sftp/transfer` | FR-2.1, FR-2.6, NFR-2.2 to NFR-2.5, M2 |
| Frontend transfer queue state machine (chunk loop, ack backoff, pause/cancel/resume, speed sampling) | ssh: `frontend/src/composables/useTransferQueue.ts` | port logic to Svelte (state machine as plain TS; reactive shell fresh) | FR-2.6, NFR-2.3, NFR-2.4, M2 |
| Drag-and-drop / clipboard / folder-upload pipeline | ssh: `frontend/src/lib/{dropEntries,hostFileDrop,clipboardFiles,batchUpload,folderUpload}.ts` | vendor as-is (pure TS, documented bridge constraints) | FR-2.1, NFR-1 platform rows, M2 |
| File preview / editor policies (8 KiB sniff, 1 MiB inline, truncated guard, external-editor round trip) | ssh: `useFilePreview.ts`, `TextPreview.vue`, `backend/src/file_watch.rs` | reference only (we build Monaco fresh; do not inherit the 4 MiB/1 MiB mismatch) | FR-3.6, FR-3.10, M3 |
| Mock host + dev harness | ssh: `frontend/src/mockDbxHost.ts`, `mock.html`, smoke scripts | extract and refactor (trim to our method subset) | section 10 test layers, M1 |
| Manifest + packaging shape (connection-provider fields, workbench contribution, toml, single-file UI build) | ssh: `manifest.json`, `dbx-plugin.toml`, `frontend/build.mjs`; logviewer: `manifest.json`, `dbx-plugin.toml` (field patterns) | use as template (our ids/fields; logviewer's form fields incl. `visible_when`/pickers are the simpler example) | section 6 integration, M1, M5 |
| i18n architecture (locale catalog + host-locale bridge) | ssh: `frontend/src/lib/i18n.ts` (strategy), `hostThemeRuntime` locale part | use as template (catalog structure and bridge; all strings die, we write EN/ID) | NFR-4.2, M1 |
| Log path guard (roots, `safe_join`, canonicalize containment, `is_log_name`) | logviewer: `backend/src/path.rs` | extract and refactor into `security/path_validation` (rework multi-root shortnames for SSH-rooted model; kill the `/` whole-filesystem escape hatch) | NFR-3, FR-2.12, M2/M4 |
| Line filter + search orchestration (keyword/level/time/regex, context windows, pagination) | logviewer: `backend/src/search.rs` (`match_line`, 2-pass context) | extract and refactor into `logs/filter` (level must become structured, error strings must become i18n-able) | FR-4.2 to FR-4.6, NFR-2.6, M4 |
| Loose timestamp parser | logviewer: `backend/src/search.rs` (`parse_time_num`) | extract and refactor into `logs/` (remove hardwired +28800; make tz-aware) | FR-4.4, FR-4.8, M4 |
| Tail engine (offset reader, `logs/append` events, stop registry, poll cadence) | logviewer: `backend/src/tail.rs` | extract and refactor into `logs/tail` (share our SSH session, add identity-based rotation per FR-4.12, move payload to binary channel) | FR-4.1, FR-4.12, NFR-2.1, M4 |
| Chunked export/download | logviewer: `backend/src/download.rs` + `ui/app.js` `doDownload` loop | extract and refactor into `logs/` + port logic to Svelte for the save loop (byte offsets, single-pass streaming; keep `fileTransfer`/Blob fallback pattern) | FR-4.10, NFR-2.1, M4 |
| Frontend niceties (escape/stash highlight, event-compat shim, quick-time buttons, level distribution bar, theme variables) | logviewer: `ui/app.js` | port logic to Svelte (as patterns inside our components) | FR-4.7, NFR-4.2, M4 |
| Logviewer SSH/SFTP + fingerprint pinning | logviewer: `backend/src/ssh.rs`, `session.rs` | reference only (cross-check for FR-1.5 UX; never import, one SSH engine per plugin) | FR-1.5, M1 |
| Log-specific browse (one-level, extension-filtered) | logviewer: `backend/src/browse.rs` | reference only (our log file browsing rides the M2 SFTP listing) | M4 |
| `SimpleRegex` backtracking subset | logviewer: `backend/src/regex.rs` | skip (standard `regex` crate; zero-dep was their constraint, not ours) | FR-4.2, M4 |
| Terminal/PTY, telnet/serial/VNC/RDP, port forwards, docker, monitor, MCP, AI bridge, connection importers, xterm stack | ssh: `backend/src/{local_terminal,telnet_*,serial_*,vnc_*,rdp*,forward,docker,monitor,metrics*,mcp*,connection_import,agent_*}.rs`, `frontend/src/rdp` | skip (out of MVP scope; most of the repo's bulk) | none |
| Vault (AES-GCM secret sealing) | ssh: `backend/src/vault.rs` | skip for MVP (DBX Secret Store covers connection creds; revisit only for plugin-owned secrets) | NFR-3 |
| Vendored third-party trees | ssh: `backend/vendor/*` (ironrdp), `frontend/vendor/*` (fig) | skip, never copy, unrelated licenses | none |
| CI/release/store pipelines | logviewer: `.github/`, `scripts/`, `.dbx-store.json`; ssh: `.github/workflows/ci.yml` gates (4-way method-registry check, container smoke) | use as template (ssh's consistency gates as checklist; logviewer's personal NAS pipeline is not reusable) | section 10, M5 |

## Corrections forced on REQUIREMENTS.md

1. NFR-2.2, the "4 MiB" claim is wrong as stated. The DBX sidecar protocol caps JSON frames at 8 MiB and binary frames at 64 MiB (`shared/sdk/rust/dbx-plugin-sdk/src/lib.rs:12-13`); bulk data must use binary channels; the smaller caps in the reference are plugin policy, and our policy should be stated as ours: direct inline write up to 1 MiB (`ssh.rs:5720` rejects larger with "use the streaming transfer API"), default inline read 256 KiB with offset + `truncated` paging (`main.rs:2471`, `sftp_read_path` at `ssh.rs:5653`). The requirement keeps its intent (transfers must be chunked) but must not attribute a 4 MiB host limit that does not exist.
2. FR-3.10, the 5 MB editor default needs a save mechanism note. The reference's editable-save path is inconsistent (frontend gate 4 MiB at `useFilePreview.ts:37` vs backend hard cap 1 MiB at `ssh.rs:5720`), and its `sftp/write` path is whole-file base64. A 5 MB default cannot ride `sftp/write`. Saves above 1 MiB must go through the chunked transfer engine (`.part` + atomic rename), and the editor cap constant must be enforced at the same layer that performs the save.
3. Section 6 (RPC contract), specify the binary channel protocol and the non-blocking completion pattern. Channel names (`sftp/upload/<taskId>`, `sftp/download/<taskId>`, `logs/tail/<streamId>`), 8-byte big-endian offset prefix per frame, push-upload/pull-download asymmetry, per-channel FIFO ordering guaranteed by the SDK's `ChannelExecutor`; finish RPCs return immediately with completion via events + watchdog polling (bridge deadlines kill long RPCs, ssh repo issue #60, `useTransferQueue.ts:467-470`). Log tail payload should ride binary channels (control events for rotation/eof) so FR-4.18's payload-heavy entries never approach the 8 MiB JSON cap; logviewer's JSON-only tail is the cautionary example (`main.rs:42` limits search to 20000 lines specifically for that cap).
4. NFR-2.3, progress interval: add "first and last event always emitted". The reference throttles to about 10/s with mandatory first/last emission (`progress_throttle.rs`); our 250 ms interval is fine but the first/last rule is what makes completion reliable.
5. Section 6/9 (build setup), vendor the SDK. `dbx-plugin-sdk` is not on crates.io (`repos/dbx-logviewer/docs/DEV.md:21-23`); add to the M1 deliverable: vendor the crate (copy from `repos/dbx-plugin-ssh/shared/sdk/rust/dbx-plugin-sdk`), pin via `[patch.crates-io]` (pattern: ssh `backend/Cargo.toml:139-141`), and diff it against the DBX CLI's current copy since the vendored snapshot is the de-facto protocol spec.
6. Section 7 (reuse table), make the license obligations per-component explicit. (a) MIT code from jinpy666/dbx-plugin-ssh: retain the MIT text with "Copyright (c) 2026 jinpy.he" (root `LICENSE`) wherever copied code lives. (b) The vendored SDK crate is Apache-2.0 declared only in its Cargo.toml with no LICENSE file in-repo: we must add the full Apache-2.0 text when vendoring and keep it with the crate. (c) Every extracted logviewer module is Apache-2.0: per section 4 of that license, retain the license text and state changes on modified files. (d) No NOTICE files exist in either repo (nothing to carry, record that in our third-party notices). (e) No per-file headers exist anywhere, so origin markers on copied files are our addition. (f) Never copy `backend/vendor/*` or `frontend/vendor/*`.
7. Section 11 (open item on Sidecar Protocol v1), partially resolved. The vendored SDK plus `repos/dbx-plugin-ssh/docs/PROTOCOL.zh-CN.md` is a working implementation of sidecar protocol v1, framed transport, and secret-bound connection fields; the remaining action is a diff against the DBX CLI's current SDK, not a from-scratch documentation hunt.

Not corrected (confirmed by evidence, no edit): FR-4.12's insistence on identity-based rotation detection is validated, the reference's length-shrink-only detection (`tail.rs:58-59`) is exactly the failure mode the requirement anticipates; section 2's characterization of both plugins (single-pane SFTP; Chinese-only logviewer UI) is accurate.

## Integration plan sketch

M1, Foundation (vendor first, extract second):

1. Vendor `dbx-plugin-sdk` to `third_party/dbx-plugin-sdk` (or `shared/sdk/...`) + Apache-2.0 text + `[patch.crates-io]` pin; build a ping sidecar; diff against DBX CLI's copy.
2. Vendor `shared/frontend/{binaryEvent,pluginStorage,themeSync}.ts` (defer `editorTheme` to M3).
3. Copy manifest/`dbx-plugin.toml` shape; Svelte 5 + Vite build adapted from `frontend/build.mjs` (codeSplitting off + inlining), verify the single-file output loads in the workbench iframe early.
4. Vendor `host_key.rs` into `security/known_hosts` (near-verbatim + data-dir wiring).
5. Extract SSH dial/auth from `ssh.rs` into `ssh/`; scaffold `sessions/` from `SessionEntry`/`SharedTransportLease` semantics.
6. Trim `mockDbxHost.ts` to our method subset as the dev harness.

Deliverable per REQUIREMENTS: connect to an SSH server with strict host-key verification.

M2, SFTP File Manager: extract `sftp_*` + `sftp_raw`/`sftp_name` into `sftp/`; transfer engine subset (spool, 256 KiB, ack, background finish, cancel, throttle) into `sftp/transfer`; port `useTransferQueue`'s state machine to Svelte `services/transfer`; vendor the drag/drop/clipboard libs; adapt logviewer `path.rs` into `security/path_validation` for remote paths.

M3, Remote Editor: fresh Monaco integration; policies from `useFilePreview` (8 KiB sniff, 1 MiB inline, truncated guard) with the 1 MiB/5 MB save split via the transfer engine; conflict detection (FR-3.7) is new work, use `sftp/stat` metadata + hash compare on save, with `commit_remote_file`'s temp+backup rename as the write pattern; `file_watch.rs` only as design reference.

M4, Log Viewer: extract logviewer's pure modules (no russh deps): `search.rs` into `logs/filter`, `path.rs` (already in security/), `tail.rs` into `logs/tail`, `download.rs` into `logs/`. Fix during extraction: tz-aware `parse_time_num`, structured level matching, identity-based rotation (local: inode via `std::fs::Metadata`; SSH: stat size+mtime+file-id where available, plus reopen-on-shrink), byte-offset downloads, binary-channel tail payload. Write fresh (no ancestor in either repo, confirmed: logviewer has zero structured parsing; its `structHtml` is a cosmetic regex tokenizer): auto-detect parser chain, JSON/XML payload extraction and pretty-print, continuation-line grouping, custom regex parser config, virtualized rendering.

M5, Cross-platform and hardening: `BrowserLocalFileSystem`/`DesktopLocalFileSystem` split (logviewer's `fileTransfer`/Blob fallback loop in `ui/app.js:379-396` is the working desktop/web save pattern); permission review; perf/security tests; packaging with `THIRD_PARTY_NOTICES` + per-file origin headers on copied files; release.

Highest-risk steps and mitigations:

1. Extracting from the 18,457-line `ssh.rs` monolith. The dial/auth/session/SFTP/transfer code we need is interwoven with terminal, sudo, vault, and monitor coupling. Mitigation: copy-then-delete extraction in the order host_key, then SFTP ops, then transfer, then session; keep a `SshRuntime`-shaped facade until each piece has its own module; run the repo's 1,292 Rust tests (plus its SSH container smoke suite) against the extracted modules before rewiring.
2. SDK and host-bridge drift. The vendored SDK is a 0.1.0 snapshot; logviewer builds against the CLI's own copy, so the two references already imply drift; bridges differ across host versions (`data` vs `dataBase64`, storage availability, `fileTransfer.onDrop`). Mitigation: M1 diff of vendored SDK vs CLI copy; vendor the `shared/frontend` normalizers instead of rewriting; feature-gate with the SDK's `supports()`; contract tests in CI modeled on the ssh repo's 4-way method-registry check.
3. One SSH engine, two russh versions. ssh repo is russh 0.62, logviewer 0.63; importing both would fork the dependency tree and the session model (logviewer's `SshLive` vs ssh's session table). Mitigation: take only the ssh repo's engine; extract logviewer modules strictly from its russh-free files (`search.rs`, `path.rs`, `download.rs`; `regex.rs` skipped anyway; port the SFTP-twin logic in `tail.rs`/`download.rs` onto our session handle). If we later bump to russh 0.63, budget a compile-fix pass for the jump-chain and write-pipeline surface.

Also watch (not top-3): the single self-contained `ui/index.html` with Monaco inlined could be very large. `build.mjs` sets a 10 MiB assets-inline limit for its Vue build; measure a Svelte+Monaco bundle in the M1 spike, and fall back to multi-file `ui/` assets if the host accepts them, since `dbx-plugin.toml` packages the whole `ui` directory.
