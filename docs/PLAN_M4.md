# PLAN M4, work plan

Work plan for M4 Log Viewer. Deliverable `docs/REQUIREMENTS.md` section 9: "Production-ready log explorer MVP"; acceptance 12–16 and 23–26. Test plan: `docs/E2E_M4.md`. Audit context: `docs/AUDIT.md`.

This document is self-contained. Anchors were explorer-verified on 2026-11-26 against B = `D:\Code\dbx-remote-workspace-refs\repos\dbx-logviewer`; line numbers refer to that repo as-is.

## Key facts from the audit anchor

1. **The logviewer pipeline has zero structured parsing** — confirmed: no serde-parse/JSON anywhere in the backend log path nor the UI. All of FR-4.8/4.13/4.15/4.16/4.17/4.18 is **new work**, not extraction.
2. What is valuable in B is purely reading mechanics: scan/pagination/context (`search.rs`), tail polling (`tail.rs`), export chunk (`download.rs`), `is_log_name` (`path.rs` L16–23, including the rotation numeric suffix `audit.log.1`).
3. Calibration samples empirically verified (folder `refs\log-sample\`, **not committed**): hostlogic.log 4,371,096 bytes / 35,503 lines / 7,513 entries (timestamp-prefixed lines) / 6,995 lines containing the substring "ERROR"; sibs-profiler.log 251,234 bytes / 1,109 / 592 / 34. Continuation lines = total − entries (27,990 and 517), matching the REQUIREMENTS section 4 table.

## Borrowed contract decisions (divergences from the reference recorded explicitly)

1. **`file` = absolute remote path** (validated through M2 `security/path_validation`), not B's root-relative shortname model (`safe_join` path.rs L70–92). The M2 Files tab is already absolute-path based; there is no log-roots concept in our plugin.
2. **Pipeline order: parse → entries → filter.** The reference filters raw lines (`match_line` search.rs L81); FR-4.15 requires continuation lines to follow their entry, so the filter works at the entry level. Recorded consequence: lines without a timestamp are never dropped by the time filter (B's L107 behavior is exactly what we avoid).
3. **Structured level, not substring.** B matches levels with a case-insensitive substring (search.rs L99) — "ERR" touches "ERROR". AUDIT extraction fix: delimiter tokens, TRACE..FATAL mapping.
4. **Time parsing tz-aware.** Port the lenient scanner `parse_time_num` (search.rs L214–271, including the stop heuristic `k > j + 30` L261 and `days_from_civil` L178) but **drop the hardwired `+28800` at L194**; offset from the suffix (`Z`, `±hh[:mm]`); naive timestamps compared as-is (naive-vs-naive), a suffix converts to epoch.
5. **Regex via the `regex` crate** behind the same seam (`Option<&Regex>`), replacing `SimpleRegex` (B `regex.rs`, zero-dep subset, confirmed skippable). The substring fallback for lines >100 KB (search.rs L84–87) is kept. New dependency recorded: `regex = "1"`.
6. **Tail payload over the binary channel** `logs/tail/<streamId>` (REQUIREMENTS correction via AUDIT correction #3): binary frames carry complete UTF-8 lines; control (reset/rotation/EOF) via JSON events. B sends everything as JSON events — not carried over.
7. **Identity-based rotation** (FR-4.12): size + mtime required, inode best-effort via extended stat when the server supports it; reopen on shrink **and** on same-size change (B's mode failure: length-shrink only, tail.rs L58–59).
8. **Export single-pass byte-offset** (fix B's quadratic `download.rs` L49–59 which re-scans from 0 on every call); still report `nextLine`/`eof`; chunk cap: 5,000 lines or 1 MiB, whichever first.
9. **Caps borrowed from B**: `MAX_RETURN_LINES = 20000` (main.rs L43, the 8 MiB JSON cap reason still holds), `MAX_PAGE_SIZE = 500` (L45), `lastN` tail default 200 min 1000 (tail.rs L32), context max 20 (search.rs L31). Remote tail poll **2 s** (tail.rs L99; we have no local mode).
10. **streamId** format `{connectionId}:{file}:{millis}` with the `"{id}:"` prefix cascade stop (tail.rs L42, lifecycle.rs L94–102) — pattern borrowed; M2 lifecycle disconnect also stops streams.

## Units of work (poteto: one unit = one green commit)

### U1 — `backend/src/logs/path` (small extraction)
`is_log_name` + `ALLOWED_EXTS = ["log","out"]` (B path.rs L16–23, main.rs L41) with its rotation tests (path.rs L150–158). Apache-2.0 recorded in the header.

### U2 — `backend/src/logs/filter`
`match_line` entry version: multi-word AND case-sensitive keyword (search.rs L92–97), structured level (decision 3), regex crate seam (decision 5), time ranges via the new parser (decision 4). Pagination + context window: port the `expand_context` mechanics (search.rs L113–140, context cap 20, second-pass) but run it over parsed entries, not a byte 0 re-scan per call, when the parser keeps an entry index (entry offsets stored at parse time — context becomes O(window), not O(file)).
Green: unit tests for all filter combos + pin cases from B (L309–311 for time behavior, replaced by entry behavior).

### U3 — `backend/src/logs/parser` (FRESH — no ancestor in either reference)
- Line model: entries (timestamp-prefixed lines) + continuation lines (FR-4.15) — stack trace/multiline payload groups attach to their originating entry; continuation lines are never lost and never counted as entries (FR-4.14 still holds: unparseable lines render raw).
- Log4j parser `yyyy-MM-dd HH:mm:ss,SSS LEVEL logger (location) - msg`; plain-text fallback.
- JSON lines parser (FR-4.8): recognize common field names (timestamp/time/@timestamp/ts/date, level/severity/lvl, message/msg), nested flattened to dot notation.
- JSON payload extraction inside the message (`Request Message={...}` one line) and XML (FR-4.16: compact one-line after `request =`/`response =`, and pretty multiline) → structured payload.
- Neat payload formatter (FR-4.18): output built from the parsed structure, consistent indentation, compact and messy inputs converge.
- Auto-detect (FR-4.13): sample the first lines, try parsers in order, pick the highest success ratio, miss threshold → plain text; a parser can be forced manually per file.
- Custom regex parser (FR-4.17): named capture group config (timestamp/level/message) from settings, joins the auto-detect chain.
Green: unit tests with mini synthetic fixtures in the repo (same shapes as the real samples) + pinned figures: fixture 5 entries/7 lines etc. Full-sample calibration deferred to E2E (samples stay out of the repo).

### U4 — `backend/src/logs/{reader,tail}`
- Incremental byte-offset reader (NFR-2.1): bounded reads, `nextOffset`, `truncated`; no whole-file load.
- Tail on top of the M2 transport (one session per connection): initial last-N (256 KB probe, discard half-cut lines — port tail.rs L203–212), 2 s poll (decision 9), 1 MB read chunks with half-cut line backtrack (tail.rs L238–261), identity-based rotation (decision 7), prefix stop registry (decision 10), binary channel payload + control events (decision 6).
Green: probe/backtrack/rotation-state unit tests; integration tail against the container: append → frames received; same-size truncate → reset detected.

### U5 — `backend/src/logs/search` (orchestration)
Search = parse (bounded per-file cache, NFR-2.7) → entry filter → sort asc/desc → page slice → context window → `{total, page, pageSize, truncated, entries}`. Chunked single-pass byte-offset export (decision 8). Multi-condition filter (FR-4.6) accepted by the backend as a list of structured conditions with AND/OR joins.
Green: pagination/context/AND-OR unit tests; integration search against the container with an independent baseline.

### U6 — Dispatch `logs/browse|read|search|tail/start|tail/stop|export` + manifest consistency
Final method names follow REQUIREMENTS section 6 (`logs/open, logs/read, logs/tail/start, logs/tail/stop, logs/search`; export = new `logs/export`, recorded). Unknown → method_not_found M1 pattern.
Green: `cargo test` green from `backend/`; dispatch tests M1 pattern.

### U7 — Log explorer frontend (fresh, Svelte)
Virtualized rendering (FR-4.11 — required, 20,000-entry buffer), AND/OR filter builder (FR-4.6), quick-time buttons + distbar + pagination (salvage patterns from B `ui/app.js`: escape/stash highlight L14–41, event shim L402–413, quick-time L146–152, distbar L49–63 — logic patterns ported, prose translated EN/ID), export save loop. Tail rendering consumes the binary channel via the bridge `onBinary`.
Green: typecheck 0 + single-file build + state unit tests (filter builder, pagination).

### U8 — E2E (execute `docs/E2E_M4.md`)
Green: all E2E_M4 scenarios green with evidence + independent baseline.

## Order & commit flow

U1 → U2 → U3 → U4 → U5 → U6 → **E2E (U8 can start partially after U6)** → U7 → close full E2E. New dependency recorded in U2: `regex = "1"`. Log samples never committed; they enter the container via `podman cp` during E2E and are removed cleanly.

## Risks & mitigations

1. **The parser is the largest new work** — small synthetic fixtures in unit tests first, full samples only in E2E; baseline figures computed independently (awk/grep in the container), not claimed.
2. **The per-file parser cache can eat memory** (NFR-2.7): bounded cache (small LRU, e.g. 4 files) + light entry index (byte offset + level), line content still read on-demand.
3. **Tail same-size truncation** — S25 (E2E_M4) pins this case because length-shrink-only detection proved fragile (AUDIT gotcha #6).
4. **Virtualization + large payloads** — never render the formatted payload inline in the list; only when an entry opens (FR-4.18: the stream stays one line per entry).

## M4 definition of done

All units green + E2E `docs/E2E_M4.md` complete with independent baseline + `cargo test` green from `backend/` + UI smoke (typecheck 0, single-file build, sample render via dev server) + docs consistent.

## Post-M3 environment status (handover, 2026-11-26)

State at M3 close, re-verified before M4 started.

- M3 landed on `main` at `93c6130`, clean tree, zero backend changes, 132 UI tests green, `cargo test` 151 passed. The `e2e/driver.mjs` driver already handles binary frames, sidecar spawning, and `podman exec` as ground truth; M4 only adds the `logs/*` methods, consumption of the `logs/tail/<streamId>` channel, and baseline helpers.
- The `openssh-e2e` container was removed per the M3 cleanup criteria. Reprovision with the right env: `PASSWORD_ACCESS=true` plus `USER_PASSWORD=<pw>` (not `PASSWORD_ACCESS=<pw>`; that mistake makes the image init disable password auth and forced M3 to fix sshd in place, recorded in the `e2e/evidence/m3-scenarios.log` header), `USER_NAME=e2e`, `PUBLIC_KEY=<id_ed25519.pub contents>`, port `127.0.0.1:2222:2222`.
- Temp credentials already deleted (M1 pattern: `$LOCALAPPDATA/Temp/e2e-m1/creds`, random password + ed25519 keypair, regenerate).
- Calibration samples verified on disk 2026-11-26: `hostlogic.log` 4,371,096 bytes, `sibs-profiler.log` 251,234 bytes, figures exactly per fact 3.
- New dependency `regex = "1"` (decision 5) not yet in `backend/Cargo.toml`; M4's first `cargo build` needs network to fetch.
- git-bash gotcha: `podman exec openssh-e2e ls /tmp/...` from an interactive shell hits MSYS path rewriting to Windows paths. Wrap in `sh -c` or don't run it from the Node driver (the driver is unaffected).
- Session worker: `pi / zai/glm-5.3-flash` per the E2E_M3 convention; the M3 pattern (one unit one green commit, delegate implementation, lead review and verification per unit) proved out and can be repeated.
