# PLAN M2, work plan

Work plan for M2 SFTP File Manager: from code extraction to UI, closed out with E2E testing. Deliverable `docs/REQUIREMENTS.md` section 9: "A working FileZilla experience"; acceptance 4–9. Its test plan lives separately: `docs/E2E_M2.md`. Audit context and reuse decisions: `docs/AUDIT.md`.

This document is self-contained. The anchors below were explorer-verified on 2026-11-26 against the references in `D:\Code\dbx-remote-workspace-refs\repos\` (A = `dbx-plugin-ssh`, B = `dbx-logviewer`); line numbers refer to the reference repos as-is.

## License rules (mandatory, from AUDIT correction 6)

- Code from A = MIT: keep the MIT text "Copyright (c) 2026 jinpy.he" at the root `LICENSE`; every copied file gets a provenance comment + modification notes (the pattern already used by M1 in `backend/src/model.rs` and others).
- Modules from B = Apache-2.0: keep the license and state changes in the modified files.
- Neither repo has a NOTICE; the provenance markers are our addition. Never copy A's `backend/vendor/*` or `frontend/vendor/*` directories.

## Borrowed contract decisions (anchored in evidence, diverging from the reference where noted)

1. **Session key**: M2 methods use `connectionId` (consistent with our M1 dispatch), not the reference's `sessionId`. FR-1.2 = one SSH session per connection, so the M1 registry (`SessionManager`, keyed by connection id) suffices; `sessionId` appears only if multi-session FR is truly needed.
2. **Transfer method naming**: REQUIREMENTS section 6 writes `transfer/start`, but the reference evidence (A `main.rs:2113–2262`) shows an irreconcilable split: `sftp/upload/start|finish`, `sftp/download/start|next|finish`, `sftp/transfer/cancel|status`. The channel names `sftp/upload/<taskId>` / `sftp/download/<taskId>` are identical between REQUIREMENTS and the reference. Decided: **follow the reference**.
3. **mkdir**: REQUIREMENTS writes `sftp/mkdir`; the reference uses `sftp/createDirectory` (A `main.rs:1180`). Decided: **`sftp/mkdir`** (follow REQUIREMENTS, our contract).
4. **Progress interval**: reference 100 ms (A `progress_throttle.rs:18`); our policy **250 ms** (NFR-2.3). The first/last event mechanism ports as-is (`should_emit(final_frame)` L29: final frame always emits + advances the window; first frame always emits).
5. **Inline write cap 1 MiB** (not 4 MiB `sftp_ext.rs:29`): follows `sftp_write_path` (A `ssh.rs:5711`) and AUDIT gotcha #1 correction; E2E S10 already pins this behavior.
6. **Transfer constants**: `TRANSFER_CHUNK_SIZE = 256 * 1024`, `MAX_TRANSFER_SIZE = 16 GiB` (A `model.rs:5–6`) taken as-is.
7. **Frontend timings** ported as-is: ack-loss ladder `[3000, 8000, 15000, 30000]` ms with no retry limit (`useTransferQueue.ts:487`), completion watchdog `[1000, 2000, 4000, 8000]` ms cap 15 s (`:76–77`), terminal task retention 30 s ring 200 (`:156–157`).

## M2 RPC surface (subset of the reference; responses follow the anchor shapes)

| Method | Params | Response | Mechanic anchor in the reference |
| --- | --- | --- | --- |
| `sftp/home` | `connectionId` | `{path}` | `sftp_home` ssh.rs:4534 |
| `sftp/list` | `connectionId`, `path` | `{entries}` sorted dirs-first | `sftp_list_path` ssh.rs:5450 |
| `sftp/stat` | `connectionId`, `path` | metadata passthrough | `sftp_ext::stat` |
| `sftp/mkdir` | `connectionId`, `path` | `{success}` | `sftp_create_directory` ssh.rs:5681 |
| `sftp/rename` | `connectionId`, `sourcePath`, `targetPath` | `{success}` | `sftp_rename` ssh.rs:5755 |
| `sftp/delete` | `connectionId`, `path`, `recursive?` | `{success}`; reject `/`; symlink not followed | `sftp_delete` ssh.rs:5792 |
| `sftp/read` | `connectionId`, `path`, `offset?`, `maxBytes?` (default 256 KiB) | `{dataBase64, truncated}` (`take(max+1)` + truncate) | `sftp_read_path` ssh.rs:5653 |
| `sftp/write` | `connectionId`, `path`, `dataBase64` | `{success}`; 1 MiB cap; temp + commit | `sftp_write_path` ssh.rs:5711, `commit_remote_file` ssh.rs:13264 |
| `sftp/upload/start` | `connectionId`, `remotePath`, `size`, `resumeTaskId?` | `{taskId, chunkSize, resumeOffset}` | `start_upload` ssh.rs:6563, resume `open_resume_spool` 6844 |
| binary `sftp/upload/<taskId>` | frame `[offset 8B BE \| chunk]` | `sftp/upload/ack {taskId, offset, length, nextOffset}` event without throttling; offset mismatch = error | `append_upload` ssh.rs:6896 (validation 6921–6927) |
| `sftp/upload/finish` | `taskId` | returns immediately; background push; atomic commit | `finish_upload` ssh.rs:6974, push loop 7474–7548 |
| `sftp/download/start` | `connectionId`, `remotePath`, `offset?` | task payload | `start_download` ssh.rs:8565 |
| `sftp/download/next` | `taskId`, `offset` | `{taskId, offset, length, eof, fileName}` + binary `sftp/download/<taskId>` carrying `[offset \| data]` | `download_chunk` ssh.rs:10185, emit 9270–9275 |
| `sftp/download/finish` | `taskId` | task payload; incomplete = error | `complete_download` ssh.rs:10701 |
| `sftp/transfer/cancel` | `taskId`, `reason?` | `{success}`; clean spool/assets | `cancel_transfer` ssh.rs:10554 |
| `sftp/transfer/status` | `taskId` | task payload | `transfer_status` ssh.rs:11076 |

Progress event: `sftp/transfer/progress` `{taskId, direction, transferred, size, phase, status}` (A ssh.rs:1784–1810; upload phases `staging|uploading`). Copy the `SFTP_WRITE_PIPELINE_DEPTH = 64` (ssh.rs:13883) and `SFTP_REQUEST_TIMEOUT_SECS = 60` (13876) pipes.

**Deliberately NOT taken from the reference**: sudo lanes, gzip/lzpack compression (`decide_transfer_compression`), multistream window, tree download (`start_tree_download` 9316), archive/extract, symlink ops, bookmarks, chmod, diskUsage, rename-unique, touch, upload-local, transfer history/resumable UI, `sftp/archive|extract|upload-local` (A `main.rs:1319–1382`). All can land later; none block acceptance.

## Units of work (poteto: one unit = one green commit)

### U1 — `backend/src/security/path_validation.rs`
Source: B `backend/src/path.rs` (170 lines). Take the pure parts: `remote_join_ok` (L7), normalization + traversal guards (`..`, backslash, empty); reshape the logviewer multi-root model into single remote path normalization (absolute SFTP paths are legal; the `..` guard stays). `is_log_name` does **not** come along (M4). B's `safe_join` is bound to `Session` + local canonicalize — don't carry it; rewrite thin on top of `remote_join_ok`.
Green: ported/adapted unit tests (B has 5 tests, L100–164) + additional traversal cases. Apache-2.0 recorded in the header.

### U2 — `backend/src/sftp/{client,browser,operations,metadata}`
Source: A `ssh.rs` handler table above + `sftp_with_compat` (4488). Copy-then-delete: functions moved whole first, then tail-and-shift (terminal/sudo/vault references dropped). `sftp/list` response dirs-first sort (5491–5543). Every method takes `connectionId` → `SessionManager` lookup (M1).
Test strategy: pure tests for normalization/sort/parsing; `#[ignore]` integration tests against the SSH test container (127.0.0.1:2222, `E2E_M2.md` environment step) run manually while the container is up.
Green: `cargo test` green + integration suite green against the container.

### U3 — `backend/src/sftp/transfer`
Source: A `start_upload` 6563, `append_upload` 6896, `finish_upload` 6974, push loop 7474–7548, `start_download` 8565, `download_chunk` 10185, `complete_download` 10701, `cancel_transfer` 10554, `commit_remote_file` 13264, `remote_transfer_paths` 13144 (staging `.dbx-upload-{taskId}.part` + backup), spool `<transfer_dir>/upload-{taskId}.part` + meta json (12978–13014). Port `progress_throttle.rs` whole (114 lines, MIT) then set the interval to 250 ms (decision #4).
Our simplification: no sudo/lzpack/gzip/multistream/tree lanes; `resumeTaskId` resume taken (cheap, already part of `open_resume_spool`); spool retention sweep included.
Green: unit tests for offset validation, ack payload, watchdog state, cancel cleanup (spool+meta+staging gone), commit plan; integration upload/download round-trip against the container with sha256 hashes.

### U4 — Dispatch + binary router (`backend/src/main.rs`)
Add the RPC table arms above; binary router: prefix `"sftp/upload/"` → append (A `main.rs:2701–2718`; unknown channel = `-32601`). Register the task engine in `Plugin` (upload/finishing/download registry). Manifest consistency: `host.binary` permission already present; make sure dispatch methods == the ones the UI uses (the reference CI method-registry check pattern, as a review checklist).
Green: `cargo test` green (M1-pattern dispatch tests: unknown method, missing params, valid payload).

### U5 — Sidecar E2E (execute `docs/E2E_M2.md`)
Extend `e2e/driver.mjs` per the E2E plan (binary channel, upload/download loops, watchdog, sha256). Run S5–S10 (+S11 once U6 sftp_raw lands), store evidence in `e2e/evidence/`.
Green: 7/7 scenarios per the E2E_M2.md done criteria.

### U6 — `backend/src/sftp/{sftp_raw,sftp_name}` (latin-1 lane, may follow after U5 is green)
Source: A `sftp_raw.rs` (RawSftp API L397+), `sftp_name.rs` (NameEncoding, wire escape `%XX`, `has_wire_lane` L137). Simplification: encoding policy comes only from `external_config.sftp_name_encoding` (`auto|latin1`, default auto) — the reference's `preferences.rs` infra is not carried. Latin-1 only on the `sftp/list|read|mkdir|rename|delete` lanes; fall back to the client crate when raw fails to establish (pattern A ssh.rs:5690–5693).
Green: non-UTF-8 name integration test (S11) + escape/unescape unit tests.

### U7 — Frontend `ui/src/services/transfer` (state machine port)
Source: A `useTransferQueue.ts` (loop L438–463, ack ladder L487–533, watchdog L246–254, settle L204–212, cancel L558–586) + `lib/transferQueue.ts` (statuses L12, L95). Port as a plain TS store-agnostic module + a thin Svelte store (pattern `stores/connection.svelte.ts`). Timing table per decision #7.
Green: state machine unit tests (vitest/node) — queued→running→terminal, ack-loss ladder, cancel path.

### U8 — Vendor drag-drop libs + dual-pane UI
Vendor pure TS from A `frontend/src/lib/`: `dropEntries.ts`, `hostFileDrop.ts`, `clipboardFiles.ts`, `batchUpload.ts`, `folderUpload.ts` (all framework-free, explorer-verified) with MIT headers. Then fresh Svelte UI: dual-pane file browser (local via the DesktopLocalFileSystem abstraction, remote via `sftp/*`), transfer queue component, FR-2.5 toolbar, FR-2.3 context menu, FR-2.8 breadcrumb, FR-2.9 path input. UI slicing: remote pane first (driven via driver/manual through the mock), local pane + drag-drop later.
Green: `pnpm typecheck` 0 errors + single-file build green + manual smoke via the dev server `?mock=1` (mock extended to proxy to the real sidecar if needed).

## Order & commit flow

U1 → U2 → U3 → U4 → **U5 (green E2E = the M2 backbone proven)** → U6 → S11 → U7 → U8. Commit per green unit; findings during extraction recorded in commit messages. `cargo test` runs from `backend/` at every unit (NASM config). Worker when needed: `pi / zai/glm-5.3-flash`.

## Risks & mitigations

1. **Extraction from the ssh.rs monolith** — the line-number anchors above bound the reading area; copy-then-delete, don't refactor while copying.
2. **Non-blocking finish** — a mandatory pattern from the reference (the bridge kills long RPCs, AUDIT gotcha #4): finish returns first, completion via event + watchdog. E2E S7 proves this.
3. **Binary ordering** — one lane per channel is guaranteed by the SDK; never create a channel per chunk.
4. **Work size** — U2/U3 are the largest chunks; if they balloon, cut first to the RPC subset without latin-1 (defer U6) so E2E S5–S10 can still run.

## M2 definition of done

All units green + E2E `docs/E2E_M2.md` 7/7 with evidence + `cargo test` green from `backend/` + manual UI smoke (typecheck 0, single-file build, render + operations via the mock) + docs consistent (REQUIREMENTS unchanged unless there is an M1-style factual correction, recorded).
