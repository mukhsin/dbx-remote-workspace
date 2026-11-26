# E2E M2, execution plan

Goal: close acceptance scenarios 4 through 9 of `docs/REQUIREMENTS.md` section 10 (browse remote directories, upload, download, large transfer, cancel, rename/delete) plus negative paths, at the sidecar level. M2 deliverable under test: a "working FileZilla experience" at the transport and file-operation layer.

This document is self-contained. Reading `docs/REQUIREMENTS.md` sections 6 and 10, `docs/AUDIT.md`, `docs/E2E_M1.md` (environment procedure), and this file is enough for execution. Decision context lives in those documents, not in any conversation.

The M2 implementation work plan (code extraction, frontend, commit order) lives separately in `docs/PLAN_M2.md`; this document covers E2E testing only.

## Starting state (2026-11-26)

- M1 green at the sidecar level: 5/5 scenarios, evidence `e2e/evidence/m1-scenarios.log`, commit `13d26aa`; UI fix `1ef7821`. `cargo test` (from `backend/`) green.
- The `e2e/driver.mjs` driver already does handshake, connection lifecycle, ssh connect/status/disconnect, and the host-key dialog with accept/reject policy. M2 extends it, not rewrites it.
- Execution prerequisite: the M2 implementation lands first — the `backend/src/sftp/` modules (client, browser, operations, metadata, transfer), `security/path_validation`, and the RPC dispatch in `backend/src/main.rs`, with green unit/integration tests. E2E does not rewrite the implementation; bugs found are findings, fixed via separate commits with recorded reasons.
- The manifest already declares `host.binary` (required for the binary channel).

## Out of scope

- Drag-and-drop gestures in the UI and the visual dual-pane: tested manually/in-host, not via the driver. The sidecar validates its upload/download transport paths (acceptance 5).
- `logs/*` methods: M4. Advanced ProxyJump: not M2. Tests inside the DBX host (install `.dbxp`): M5.

## Environment, M1 procedure with recorded learnings

- Podman machine WSL2, container `docker.io/linuxserver/openssh-server` (now **Alpine-based**, no apt), publish **`127.0.0.1:2222 -> 2222` only** (netstat verification: `127.0.0.1:2222 LISTENING`). Throwaway credentials in a temp dir (random password + ed25519 keypair), never in git or logs.
- sshd uses the built-in SFTP subsystem (`/usr/lib/ssh/sftp-server`, already configured by the image init) — no extra setup for M2.
- Windows ssh-keyscan 9.5 does NOT work against OpenSSH 10.3 in the image (KEX `sntrup761`); verify keyscan/password-auth via a client inside the container. Key auth from Windows still works.
- Host key regeneration (if an S3b-like scenario is needed): `rm -rf /config/ssh_host_keys /etc/ssh/ssh_host_* && ssh-keygen -A` then restart the container — init copies fresh keys when the directory is gone.
- `cargo` always runs with cwd `backend/` (the `backend/.cargo/config.toml` config sets `AWS_LC_SYS_PREBUILT_NASM=1`; from the root the config does not apply and the build fails at NASM).
- Remote test work dir: `/tmp/e2e-m2/` (world-writable), cleaned via `sftp/delete` at the end of the scenario.

## Wire contract under test (source of truth: `third_party/dbx-plugin-sdk/src/lib.rs`, reference `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh` `backend/src/main.rs`, `backend/src/ssh.rs`, `backend/src/model.rs`, plus `docs/PROTOCOL.zh-CN.md` in the reference repo)

- Frames same as M1: `1 byte kind (0=JSON, 1=BINARY) + u32 BE length`. Binary frame payload: `u16 BE channel-len + channel name + data`. Per-channel FIFO is guaranteed by the SDK (`ChannelExecutor`).
- Protocol caps: 8 MiB JSON frame, 64 MiB binary frame. Plugin policy: 256 KiB transfer chunks, inline write (`sftp/write`) max 1 MiB, inline read (`sftp/read`) default 256 KiB with offset + `truncated` flag.
- Upload (push): the task allocation RPC returns `{taskId, chunkSize, resumeOffset}`; the driver sends `[offset 8B BE | chunk]` frames on the `sftp/upload/<taskId>` channel; the sidecar answers with an `sftp/upload/ack` event per chunk (fallback: backoff polling `sftp/transfer/status`). The finish RPC **returns immediately before the remote push completes**; completion arrives via events plus a status polling watchdog.
- Download (pull): per-chunk RPC `sftp/download/next {taskId, offset}`; the sidecar emits binary `sftp/download/<taskId>` containing `[offset | data]` and the RPC returns `{offset, length, eof}`.
- Atomic remote commit: write to `upload-<taskId>.part` then atomic rename; after completion the remote listing must not leave a `.part` (NFR-2.5).
- Progress: 250 ms interval, **first and last events always delivered** (NFR-2.3).
- connection/ssh lifecycle exactly as M1 (numeric id handshake, string id callback, host-key prompt).
- The transfer task method naming decision (`transfer/start` in section 6 vs the reference's `sftp/upload/start`) is recorded at implementation time; default follows the reference (`sftp/upload/start|finish`, `sftp/download/start|next`, `sftp/transfer/cancel|status`). The driver follows the final decision in the `backend/src/main.rs` dispatch.

## Step 1, driver extension (`e2e/driver.mjs`)

- Send/receive binary kind-1 frames with the channel prefix; upload push loop (read local file → 256 KiB chunks → `[offset|chunk]` frames), `ack` event listener + backoff poll fallback.
- Download pull loop until `eof`, offset continuity validation, bytes collected into a buffer.
- Local `sha256` vs the downloaded result (`node:crypto`) as byte-faithful evidence; file size via `sftp/stat`.
- Completion watchdog: after finish, poll status with 1–15 s backoff until terminal; record the duration.
- New flags: `--upload-file`, `--download-to`, `--remote-path`, `--bytes` (generate a random fixture), `--chunk-size`. Credential redaction stays; hash + size evidence, not claims.

## Step 2, scenarios

Every scenario: one command, one expected outcome, output evidence recorded. Fresh `DBX_PLUGIN_DATA_DIR` per scenario (host-key prompt auto-accepted once on the first connect, same pattern as M1).

| ID | Acceptance | Setup | Action | Expected |
| --- | --- | --- | --- | --- |
| S5 | 4 browse | container up, fresh data dir, `mkdir` + `sftp/write` 2 small files + 1 folder in `/tmp/e2e-m2` | `sftp/list` `/` then `/tmp/e2e-m2`, `sftp/stat` one file | sorted entry listing with metadata (name, size, mtime, dir/file); inner path navigation; stat matches |
| S6 | 5 upload + 6 download | random 1 MiB fixture in local temp | chunked upload via the binary channel + finish + watchdog, then download back | ack per chunk; first/last progress; `stat` size matches; downloaded sha256 = local sha256; no leftover `.part` |
| S7 | 7 large transfer | random 16 MiB fixture | large upload → completion event + watchdog; download back | purely chunked (no frame exceeds the cap); non-blocking finish proven (RPC returns < completion); same sha256 |
| S8 | 8 cancel | 16 MiB upload in flight | `sftp/transfer/cancel` mid-run | status `cancelled`; remote `.part` cleaned; sidecar still alive (`ping`) |
| S9 | 9 rename and delete | two fixtures + one folder | `mkdir`, `rename` a file, `delete` a file, then negatives: delete/rename a missing path | operations succeed and the listing redraws; negatives yield clean errors (no crash), `ping` alive |
| S10 | NFR-2.2 inline policy | random 2 MiB fixture | inline `sftp/write` of 2 MiB | rejected with a message pointing to the streaming transfer API; sidecar alive |
| S11 | non-UTF-8 name edge (byte-faithful, `sftp_raw` scope decision M2) | file with a non-UTF-8 byte name created via `podman exec touch` | `sftp/list` + `rename` that file | name displayed without the U+FFFD replacement and targetable by operations |

Optional independent evidence: `podman exec <container> sha256sum <remote file>` as a comparison outside the sidecar (S6/S7).

## Done criteria

- Seven scenarios green with per-scenario output evidence (driver logs + hashes, not claims), stored in `e2e/evidence/`.
- `cargo test` green from `backend/`; the test count may grow from new M2 tests, no old test broken.
- Driver extended without changing the SDK contract; `e2e/README.md` updated by one paragraph.
- Container and temp dir cleaned; remote work dir `/tmp/e2e-m2` cleaned via SFTP before the container is destroyed.
- Failing scenarios reported as-is with verified reasons, not forced green.

## Session conventions

- Work in `D:\Code\dbx-remote-workspace` (T3 project). References in `D:\Code\dbx-remote-workspace-refs\`.
- If spawning workers, use `pi / zai/glm-5.3-flash` (recorded in `~/.agents/pstack-models.md`).
- Working principle: poteto-mode. Verify with evidence on the real surface, commit per green unit.
