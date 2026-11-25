# Explorer findings: dbx-logviewer

Repo: `D:\Code\dbx-remote-workspace-refs\repos\dbx-logviewer` (yxlongery/dbx-logviewer v0.2.1, Apache-2.0, ~3.4k LOC, single squashed commit `28350ac` in this clone). A DBX plugin: Rust sidecar backend + buildless single-file vanilla-JS frontend, for browsing/searching/tailing `.log`/`.out` files either locally (DBX container filesystem) or over SSH/SFTP.

## Components Found

| Name | Path | Description |
|---|---|---|
| `Plugin` (state + dispatcher) | `backend/src/main.rs` | Holds `sessions`/`tails`/`ssh_lives` mutex maps; routes 9 methods (`connection/test|connect|disconnect`, `logs/browse|search|tail|stop|downloadChunk`, ping) via `PluginHandler::handle`; defines limits (20000 max hits, 500 max page, 500ms tail poll, `.log`/`.out` only). |
| `Session` / `SshConf` / `SshLive` | `backend/src/session.rs` | Session types (log roots + optional SSH config), global Tokio runtime (`OnceLock`, 2 workers), form/secret field extraction with multi-holder fallbacks, SSH config parsing, russh `check_server_key` handler. |
| Lifecycle | `backend/src/lifecycle.rs` | `test`/`connect`/`disconnect`: validates roots, registers sessions, reuses one SFTP session per connection, stops tail threads by connectionId prefix on disconnect. |
| Path guard | `backend/src/path.rs` | `parse_roots` (comma-separated multi-root), `safe_join` (root-shortname mapping + canonicalize containment, blocks `..`/`\`/absolute), `is_log_name` (incl. rotated `audit.log.1`), `root_name`. |
| Browse | `backend/src/browse.rs` | One-level directory listing (local std::fs and SFTP variants); empty dir lists root shortnames; skips hidden files, non-log files; tolerates broken symlinks. |
| Search | `backend/src/search.rs` | Streaming line reader + `match_line` filter (keyword/multi-word AND/regex/level/time-range) + in-memory pagination + 2-pass context expansion; `parse_time_num` loose timestamp parser with tz-suffix conversion (hardwired +8); SFTP twin `search_ssh`. |
| `SimpleRegex` | `backend/src/regex.rs` | Hand-written backtracking regex subset (literals, `. * + ? | ( ) [ ] ^ $`, `\d \w \s` classes, `{m,n}`), zero-dependency, compile-time validation. |
| Tail engine | `backend/src/tail.rs` | `logs/tail` spawns a `std::thread` per stream: reads last 256KB for initial N lines, then polls file length (500ms local / 2s SSH), reads `[offset, len)` in up to 1MB chunks, emits `logs/append` events; rotation = length shrinks, reset offset 0; partial trailing line backtracked; stop via `AtomicBool` registry. |
| Download | `backend/src/download.rs` | `logs/downloadChunk`: returns up to 5000 filtered lines per call with `nextOffset` counted in matched lines; frontend re-assembles and saves. |
| SSH/SFTP layer | `backend/src/ssh.rs` | russh 0.63 + russh-sftp 3: 15s-timeout connect, fingerprint pinning (empty = trust-on-test, filled = strict SHA256 compare with mismatch error that surfaces the server fingerprint), password/key+passphrase auth, `remote_resolve` (SFTP canonicalize containment), `remote_len`. |
| Frontend | `ui/index.html`, `ui/app.js`, `ui/style.css` | 91/500/277 lines, no framework, no build, no package.json. Browse UI (breadcrumb/filter/sort/hide), search form, pager, live-tail view, chunked download, 8 themes, Ctrl+K command palette, keyboard shortcuts. |
| Packaging/CI | `manifest.json`, `dbx-plugin.toml`, `.github/workflows/plugin-release.yml`, `.dbx-store.json` | Manifest v1 (connection-provider + workbench contributions, `host.storage`+`host.events` permissions, zh-CN localization), Rust backend declaration, release via `t8y2/dbx` reusable workflow. |

## Flow

1. Install/register. Host reads `manifest.json`: plugin `io.github.yxlonger.logviewer`, `engines.dbx >=0.5.68`, `host_api 1`; `dbx-plugin.toml` points the backend binary at `bin/dbx-plugin-dbx-logviewer`, ui root at `ui/`.
2. Connect. User fills the connection-provider form (log roots, optional SSH host/user/auth/fingerprint; secrets bind via `binding:"secret"`). Host calls `connection/test` then `connection/connect` (`lifecycle.rs`): roots parsed/validated, SSH mode opens one russh+SFTP session stored in `ssh_lives[connectionId]`, `Session` stored in `sessions[connectionId]`.
3. Browse. UI `loadBrowse()` (`ui/app.js`) invokes `logs/browse {connectionId, dir}`, one-level listing (`dirs` + `entries` with name/size/modified_at/target); user drills down; selecting a file triggers `doSearch()`.
4. Search. `doSearch()` sends `{file, keyword, regex, level, startTime, endTime, page, pageSize, sort, context}`, `search()` opens the file with `BufReader`, filters each line via `match_line`, collects up to 20000 hits in memory, reverses for desc, slices the page, optionally re-reads the file for context windows, returns `{total, page, pageSize, truncated, lines:[{no,text,match}]}`, `render()` builds innerHTML (escaped + highlighted).
5. Tail. `toggleTail()` invokes `logs/tail {file, keyword, level, lastN:200}`, backend thread pushes `logs/append` events `{streamId, file, lines, reset?}` through `PluginEmitter`, UI `onEvent` handler appends lines via `insertAdjacentHTML`, autoscrolls, counts lines/sec. `logs/stop` sets the `AtomicBool`.
6. Download. `doDownload()` loops `logs/downloadChunk {offset, length:2000}` (each call re-scans and re-filters the file, skipping `offset` matched lines) until `eof`, joins text, saves via `window.dbxPlugin.fileTransfer.beginSave/write/finish` (desktop) or Blob URL (web host).
7. Persistence. UI state (theme, effects, collapsed cards, hidden files, search conditions) stored per-connection via `window.dbxPlugin.storage.get/set`.

## Files Read

`README.md`, `manifest.json`, `dbx-plugin.toml`, `AGENTS.md`, `docs/DEV.md`, `.dbx-store.json`, `LICENSE` (head), `backend/Cargo.toml`, `backend/src/{main,session,lifecycle,path,browse,search,regex,tail,download,ssh}.rs` (all in full or near-full), `ui/index.html`, `ui/app.js` (full), `ui/style.css` (head + theme sections), `.github/workflows/plugin-release.yml`, `scripts/make-test-pkg.sh` (head), `.gitignore`; plus `REQUIREMENTS.md` sections 7 to 10 (workspace root) for reuse rules. Skimmed: `learnings/` item list (names only), `.opencode/skills/` listing.

## Boundaries

- Host API (frontend): `window.dbxPlugin.invoke(method, params, {timeoutMs})`, `.ready`, `.context.connectionId`, `.capabilities.storage`, `.storage.get/set`, `.onEvent(cb)` (guarded try/catch for old hosts), `.fileTransfer.beginSave/write/finish`. No `sendBinary`/`onBinary`, everything is JSON strings.
- Host API (backend): `dbx-plugin-sdk` 0.1.0: `PluginServer::new(PluginMetadata, handler).serve()`, `PluginHandler::handle(RequestContext, method, params, emitter)`, `PluginEmitter.event(name, json)`, `PluginError`. Secrets arrive host-filled in `connection.connection_secrets` (with legacy fallbacks to `secret`/`external_config`/`config`/top-level, `session.rs::secret_field`).
- Manifest permissions: `host.storage`, `host.events` only. 8MB single-JSON-message cap drives all chunking limits.
- In/out of the plugin: inputs = connection form fields + RPC params; outputs = JSON responses + `logs/append` events. No filesystem writes at all (hide is UI-only).

## Non-Obvious Things

- `dbx-plugin-sdk` is not on crates.io. Building requires `cargo build --config 'patch.crates-io.dbx-plugin-sdk.path="<DBX CLI>/plugins/sdk/rust/dbx-plugin-sdk"'` (`docs/DEV.md`, `AGENTS.md`). Any vendored copy inherits this constraint. (Note from the other explorer: the ssh repo vendors its own SDK copy under `shared/sdk/rust/dbx-plugin-sdk`, which sidesteps the CLI path requirement.)
- Time filtering is hardwired to UTC+8. `parse_time_num`/`num_from_epoch` (`search.rs`) convert tz-suffixed timestamps to a fake numeric epoch with a fixed +28800 offset. For an EN/ID product this silently mis-timezones `Z`/offset timestamps, must be parameterized or rewritten.
- Search is not offset/streaming. Each query scans the whole file and buffers up to 20000 matched lines in memory before pagination; "pagination" pages the hit array, not the file. Context expansion re-reads the file a second time.
- `downloadChunk` offset counts matched lines and each call re-scans and re-filters from byte 0; large filtered downloads degrade roughly quadratically.
- Rotation detection is length-shrink only. Truncate-and-rewrite at same size is not detected (no new bytes, silently missed). Also no inotify, tail is pure polling (500ms/2s).
- `/` root degrades the path guard to extension-only filtering (`path.rs::remote_join_ok`, `safe_join` special case), the sandbox becomes the whole filesystem.
- Level filter is substring containment on the uppercased line; `.log`-style abbreviations (`[INF]`) do not match `INFO` (README FAQ acknowledges).
- Secrets never persist: only used transiently during `connect`; `Session` stores only non-sensitive config.
- i18n state: zero i18n abstraction. Strings are hardcoded Chinese in `ui/index.html`, `ui/app.js` (statuses, errors, empty states), and in backend error messages (`"无法打开文件"`, `"目录可读，共 N 个日志文件"`) which the UI passes through verbatim. `manifest.json` localizations has zh-CN only. English/Indonesian support touches both layers.
- No virtualized rendering: full `innerHTML` re-render per page (bounded by 500 lines/page); tail uses `insertAdjacentHTML`. Fine at this scale; insufficient for our FR (M4 requires virtualization).
- No structured parsing at all: plain text lines only; no JSON/XML awareness (our FR-4 pretty-print has no ancestor here beyond the `structHtml` cosmetic regex tokenizer in `app.js`).
- Frontend niceties worth stealing as patterns: HTML-escape + NUL-placeholder stash so keyword highlighting cannot corrupt structured tokens (`lineHtml`/`structHtml`), fuzzy subsequence matcher, event-payload compat shim (`{method,params}` vs flat), quick-time-range buttons, per-level distribution bar.
- 17 unit tests in `path`/`search`/`session`/`browse`/`regex` (pure functions + temp-dir cases); `tail`, `download`, `ssh`, `main` have zero tests.
- Git history is squashed to 1 commit in this clone; upstream history/license provenance lives on GitHub only.

## Open Questions

- Current `dbx-plugin-sdk` API/semantics (the SDK source is not in this repo), and whether `engines.dbx >=0.5.68, host_api 1` is current; needs checking against the DBX CLI repo.
- Whether current DBX hosts offer a binary channel (`sendBinary`/`onBinary`) that would replace the JSON-lines transport for tail/download, likely answered by the other reference repo (dbx-plugin-ssh) audit: yes, it uses binary channels via its vendored SDK.
- Reliability of `onEvent` on the Web/Docker host (code defends with try/catch; README implies it works, but untested here).
- Whether upstream has a NOTICE file in full history (not in this clone; no copyright headers exist anywhere in source).

## Reuse Verdict

| Component | Path | Verdict | Reason |
|---|---|---|---|
| Path guard (roots, safe_join, is_log_name) | `backend/src/path.rs` | Reuse after refactor | Well-tested, containment-checked; needs rewrite of multi-root shortname scheme for our SSH-rooted model, and re-evaluation of the `/` whole-disk escape hatch. |
| Line filter (`match_line`, keyword/level/time) | `backend/src/search.rs` | Reuse after refactor | Solid and unit-tested, but level=substring, time parser is UTC+8-hardwired, and error strings are Chinese; extract to a locale-agnostic, i18n-able module. |
| Timestamp parser (`parse_time_num`) | `backend/src/search.rs` | Refactor (carefully) | Good loose parsing incl. tz suffixes, but fixed +8 local conversion must become timezone-aware before EN/ID use. |
| `SimpleRegex` | `backend/src/regex.rs` | Rewrite (replace with `regex` crate) | Zero-dep was this repo's rule, not ours; the standard `regex` crate is safer and complete. Keep this file only if we forbid new deps. |
| Tail engine (offset reader, rotation, events) | `backend/src/tail.rs` | Reuse after refactor | Exactly the live-tail mechanism M4 needs (offset-based incremental read, `logs/append` events, stop-flag registry); refactor to share our SSH session (not its own `SshLive`), parametrize poll interval, and fix same-size truncate detection. |
| Chunked download | `backend/src/download.rs` | Refactor | Matched-line-count offsets cause O(n*k) re-scans; redesign to byte offsets or single streaming pass. The frontend `fileTransfer`/Blob loop in `ui/app.js::doDownload` is a good pattern to port. |
| Search orchestration (paging, context) | `backend/src/search.rs` | Reuse after refactor | Two-pass context-window trick is neat and tested; in-memory 20k-hit collection should become cursor/offset-based for huge logs. |
| SSH/SFTP + fingerprint pinning | `backend/src/ssh.rs`, `session.rs` | Reference only (likely take from dbx-plugin-ssh instead) | Working russh 0.63 code (TOFU-then-pin flow, passphrase keys, session reuse) is a valuable cross-check, but REQUIREMENTS section 7 assigns the SSH/SFTP engine to the MIT repo; avoid two competing SSH layers. |
| Browse (one-level listing) | `backend/src/browse.rs` | Reference only | Log-specific (extension filtering, single level); our dual-pane SFTP manager (M2) needs full listing/ops from the SSH engine. |
| Frontend (all) | `ui/` | Rewrite | No framework (we need Svelte per M1), no i18n (we need EN+ID switchable), no virtualization (M4), no JSON/XML parsing (FR-4), all-Chinese strings incl. backend messages. Salvage patterns: escape/stash highlight, fuzzy palette, theme CSS-variable fallbacks, event-compat shim, download loop. |
| Manifest / plugin contract | `manifest.json`, `dbx-plugin.toml` | Reuse as template | Best available working example of connection-provider fields (`binding:"secret"`, `visible_when`, picker), workbench contribution, permissions, and packaging toml, adapt ids/fields for our plugin. |
| CI / release / store scripts | `.github/`, `scripts/`, `.dbx-store.json` | Not reusable | Tied to author's NAS/docker personal pipeline and `t8y2/dbx-store` automation; use only as a checklist for our own release flow. |
| Docs / learnings / AGENTS.md | `docs/`, `learnings/`, `AGENTS.md` | Not reusable | Author workflow knowledge; `docs/DEV.md` is useful reading for build constraints only. |

## License compliance state

Apache-2.0 full text at `LICENSE`; `license = "Apache-2.0"` in `backend/Cargo.toml` and `.dbx-store.json`; no copyright/SPDX headers in any source file, no NOTICE file. For reuse: keep the LICENSE text in our third-party notices, attribute `yxlongery/dbx-logviewer`, and add origin+license header comments to any copied file, noting modifications (Apache-2.0 section 4). Per REQUIREMENTS section 7, do not vendor the whole repo; the table above selects the specific modules to extract.
