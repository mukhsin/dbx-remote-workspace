# PLAN M5, work plan

Work plan for M5 Cross-platform and hardening. Deliverable `docs/REQUIREMENTS.md` section 9: "Installable DBX plugin"; acceptance 17–22 plus security testing and packaging. Test plan: `docs/E2E_M5.md`. Audit context: `docs/AUDIT.md`.

This document is self-contained. Anchors were explorer-verified on 2026-11-26 against A = `dbx-plugin-ssh`, B = `dbx-logviewer` (in `dbx-remote-workspace-refs\repos\`); line numbers refer to each repo respectively.

## Key facts from the audit anchor

1. **Official packaging**: CLI `@dbx-app/plugin-cli@0.1.3`, command **`dbx-plugin package .`** (A `ci.yml:388–414`) produces `dist/*.dbxp` + `*.artifact.json`. The `.dbxp` format = a zip containing `ui/`, `bin/<target>/<binary>`, `manifest.json`, `checksums.json` (`{"algorithm":"sha256","files":{...}}` — pattern `B/scripts/make-test-pkg.sh:32–44`).
2. **Reference CI gates used as template**: 4-way method-registry check (backend dispatch table ↔ mock host methods ↔ frontend `invoke("...")` literals ↔ docs, the last report-only — `scripts/mock_host_registry_check.mjs`), container smoke job with a sha-pinned image (`ci.yml:250–252`) + env `DBX_PLUGIN_SIDECAR`/`DBX_SMOKE_PASSWORD`, static-link check + run smoke `debian:11`/`alpine:3` for Linux binaries (L416–448), 5-target completeness check (L469).
3. **Desktop vs Web/Docker detection = feature detection, not versions**: sidecar RPC `local/capabilities` → `{canSaveLocal, downloadsDir}` (A `useSftpDownload.ts:82–92`); `fileTransfer` bridge optional-chained; `saveFile` Host API 1.1+ fallback; `capabilities` object (env.d.ts L75+). No version parsing.
4. **Saving files without a `local` sink**: `fileTransfer` bridge `beginSave({name}) → write(handleId, offset, 256 KiB slice) → finish` (B `app.js:386–393`; A consumes `{nextOffset}` from `write` and has `cancel`); web fallback = Blob URL (B L394–398) and `saveFile` with a 512 MiB cap + a warning above it (A `useSftpDownload.ts:47, 386–407`).
5. `dbx-plugin.toml` in both references is structurally identical: `schema_version=1`, `[backend] language/directory/binary`, `[package] include ["assets","ui"]`.
6. Manifest patterns relevant to the permission review: bindings `name/host/port/username/password/secret`, `visible_when` single + `all_of`/`any_of`, `required_when`, `picker {kind:"file", content_field}` (A manifest L48–348; B L34–116).

## Borrowed contract decisions

1. **LocalFileSystem abstraction** (NFR-1): interface `list|read|write|createDirectory|delete|rename`; implementations `DesktopLocalFileSystem` (via the new sidecar RPC `local/capabilities` + fs operations under the plugin data dir + user-allowed paths) and `BrowserLocalFileSystem` (picker + File System Access API when available, picker/download fallback). Web-mode limits documented as platform limits (FR-2.9 full path input only on Desktop) — not a UI bug.
2. **Download/save without a local sink**: the same ladder as the reference — sidecar staging (desktop) → `fileTransfer` bridge → `saveFile` (1.1+) → Blob; warning + 512 MiB cap on the memory path. Ported from anchor 4.
3. **Our minimal CI**: three jobs (validate `cargo fmt/clippy/test` from `backend/`; frontend `typecheck`+`build`; ssh-smoke container) — the 5-target matrix and release deferred to the first release; our smoke script = the `e2e/driver.mjs` driver (not a python port), with a digest-pinned image and env separate from code.
4. **Registry check adapted to 3 sources** (we have no separate protocol docs yet): backend dispatch ↔ `ui/src/mocks/mockDbxHost.ts` ↔ `invoke("...")` literals in `ui/src/**`; docs become report-only if added later.
5. **Security testing** (NFR-3) automated at the sidecar level + one manual review pass: changed host key (already S3b M1), symlink not followed, path traversal, credential redaction in logs/status, frame caps (8/64 MiB) rejected cleanly, auth failure → failed state. Manifest permission review: minimal permission list (`host.events, host.binary, host.storage, host.workbench` — no `host.filesystem` unless U1 truly uses it).
6. **Automated origin/license audit**: a small script checks every copied file carries its provenance header + license (MIT/Apache-2.0 per source) and that `THIRD_PARTY_NOTICES` is complete (SDK Apache-2.0, A MIT, B Apache-2.0, no NOTICE — AUDIT correction 6f).

## Units of work (poteto: one unit = one green commit)

### U1 — LocalFileSystem abstraction
Interface + two implementations (decision 1); sidecar RPC `local/capabilities` (+ fs operations scoped to allowed directories; gate in the style of `local_downloads::can_save_local` A `file_watch.rs:287–296`). Green: interface unit tests + Desktop integration (correct capabilities), and web mode via a mock (canSaveLocal=false).

### U2 — Download/save fallback ladder
Port the decision-2 ladder to `ui/src/services/` (sink selection + caps + cancel path; `write` consumes `{nextOffset}` like A, not B's version that ignores it).
Green: sink decision unit tests + smoke of all three lanes via the mock host.

### U3 — Security suite (automated)
Rust tests + driver scenarios for the decision-5 list; traversal (`..`, backslash, encoded) run through `sftp/*` and `logs/*`; symlink: list/delete/rename on a symlink dir/file; redaction: sidecar log snapshot grepped for credentials; caps: >8 MiB JSON frame rejected cleanly.
Green: full suite green, evidence in `e2e/evidence/`.

### U4 — Permission & license audit
Manifest review (decision 5) + the origin/license audit script (decision 6) land in the repo (`scripts/`).
Green: script runs clean on the tree; a short report recorded.

### U5 — CI workflow
`.github/workflows/ci.yml` three jobs (decision 3) + the registry check script (decision 4). The smoke job uses an openssh container + `node e2e/driver.mjs s1..s4` as the minimal smoke (image pinned).
Green: workflow green on CI (or run locally equivalently if CI is not yet available).

### U6 — Packaging
Verify `dbx-plugin.toml`; build the UI (single file) + `dbx-plugin package .` targeting windows-x64 first; verify `checksums.json` + `.dbxp` structure (small script); record the artifact size.
Green: `.dbxp` produced and structure-verified.

### U7 — Perf pass
100 MB transfer (both directions), open a 4.3 MB log (time to first page), sidecar memory during transfer + tail (Task Manager / `podman stats` does not apply — use the OS process); figures recorded without arbitrary gates; clear regressions followed up.
Green: figures recorded in `e2e/evidence/perf-m5.log`.

### U8 — In-host runbook (needs the user)
Execute `docs/E2E_M5.md` S29–S32: install the `.dbxp` in DBX Desktop, the connect/browse/upload/download drag-and-drop flow, Web/Docker mode, and the UI acceptance pass 17/18/21/22 (theme, workspace restore, language, font). The user runs it; I record evidence/findings.

## Risks & mitigations

1. **The DBX host is an external party** — the M5 runbook needs DBX Desktop installed and a Web/Docker environment (Docker unavailable on this machine; the Web/Docker env must be prepared by the user). Everything automatable is finished first in S28–S29.
2. **`.dbxp` tooling version** — pin the CLI version (the reference pins 0.1.3); if the format changes, the checksums.json anchor allows manual verification.
3. **Windows static-link** is not as relevant as musl Linux; what is recorded: the Windows binary must not need runtimes beyond what DBX installs (test on a clean machine via the runbook).

## M5 definition of done

Security suite green + verified `.dbxp` packaging + CI green + the in-host runbook fully executed by the user with recorded results + perf recorded + docs consistent; acceptance 17–22 closed in the runbook.
