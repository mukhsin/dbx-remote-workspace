# PLAN M3, work plan

Work plan for M3 Remote Editor. Deliverable `docs/REQUIREMENTS.md` section 9: "Edit remote config files and source"; acceptance 10–11. Test plan: `docs/E2E_M3.md`. Audit context: `docs/AUDIT.md`.

This document is self-contained. Anchors were explorer-verified on 2026-11-26 against A = `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh`; line numbers refer to that repo.

## Key facts from the audit anchor

1. **The reference uses CodeMirror 6, not Monaco** — `A/frontend/package.json` has zero monaco dependencies; its stack is `@codemirror/*` + `@lezer/highlight`. `shared/frontend/editorTheme.ts` is a CodeMirror API (`HighlightStyle`/`tags`, L144–149) and can be vendored as-is. Owner decision 2026-11-26: we follow CM6 (REQUIREMENTS v1.6) — comparison figures in decision 1.
2. **Conflict detection is entirely absent in the reference** (confirmed: no hash/etag/mtime compare before `sftp/write`; only a permission gate + 4 MiB cap). FR-3.7 is new work.
3. **Reference save = whole-file base64** via `sftp/write` (useFilePreview.ts:287–299) with a 4 MiB frontend gate (L37, L282–285); no transfer lane for large saves, no chunking. Our FR-3.10 (≤1 MiB inline, >1 MiB through the transfer engine) is new work on top of M2.
4. **Encoding/line-ending: none.** Load `TextDecoder(utf-8, fatal:false)` (L134), save `TextEncoder` UTF-8 (L281) — no BOM, no CRLF. FR-3.8/3.9 are new work.
5. **Two-layer binary sniff** can be ported: extension (31-ext set, L33) + content (`textSniff.ts`: NUL byte, or U+FFFD+control ratio ≥ 0.1), 8 KiB sniff (L35), failed sniff does not block (L192–194).
6. External editor round trip (`file_watch.rs` + `useExternalEdits.ts`) = a desktop-only feature outside FR-3; **out of M3 scope** (post-MVP candidate). The only thing taken from `file_watch.rs` is the fingerprint design: `FileFingerprint {len, modified_ms, sha256}` (L88–93) and `classify_change → Same|ContentChanged|Undeterminable` (L164–186), SHA-256 instead of mtime noise (L40–52), 64 MiB max hash (L52).

## Borrowed contract decisions

1. **Editor = CodeMirror 6** (owner decision 2026-11-26, revising REQUIREMENTS v1.5 which pinned Monaco; REQUIREMENTS v1.6 already updated). Evidence-based reasons: (a) Monaco requires a worker (`editor.worker` 0.28 MB min + per-language workers; AMD deprecated since 0.53, so ESM + bundler worker is mandatory) and risks failing to run in an opaque-origin iframe via Blob URL — our host invariant; (b) `editor.main` + worker = 3.75 MB min / ~1 MB gzip vs full CM6 set ~185 KB gzip, and our single-file build parses all of it every time a workbench opens; (c) reference A demonstrably runs CM6 6 on the DBX host with the same build pattern, `editorTheme.ts` vendored whole. Font stays Google Sans Code (FR-3.11, unchanged).
2. **Save split per FR-3.10**: ≤1 MiB inline `sftp/write`; 1 MiB < size ≤ 5 MB (default, configurable) through the M2 chunked transfer engine (`.part` spool + atomic rename — exactly the upload pattern, no new backend code); >5 MB rejected for edit, pointing to raw download. The editor cap constant is enforced at the layer performing the save (one place, AUDIT correction #2).
3. **Conflict detection FR-3.7**: `{size, mtime}` baseline from `sftp/stat` when the file opens; at save, re-stat: differs → conflict (dialog: overwrite/compare/cancel); for files ≤256 KiB optionally hash the content via `sftp/read` for a more precise conflict; stat fails → `Undeterminable` → ask, don't assume (`classify_change` semantics from file_watch.rs lifted to remote).
4. **Encoding FR-3.8**: BOM detection at open (UTF-8 BOM, UTF-16LE/BE) + explicit user choice; Latin-1 via byte-per-byte decode; save encodes per the choice; no choice = rewrite bytes exactly as they came (default round-trip, E2E S15 pins this).
5. **Line ending FR-3.9**: preserve as-is (mixed CRLF/LF stays mixed); explicit LF↔CRLF conversion toggle in the UI.
6. **Dirty/reload/conflict state per tab** (FR-3.2/3.5/3.6): one tab = one baseline + one draft; reload re-baselines with confirmation when dirty.

## Units of work (poteto: one unit = one green commit)

### U1 — vendor theme + host theme runtime
`shared/frontend/hostThemeRuntime.ts` (L90–114 subscribes env/locale/theme) and `shared/frontend/editorTheme.ts` whole (CM6 `HighlightStyle`, L144–173, cached per scheme) vendored as-is (pure TS) with an MIT provenance header. Green: build + dark/light theme smoke on the dev server.

### U2 — `ui/src/services/editor` (open file)
Sniff (port `textSniff.ts` + extension set), inline read ≤1 MiB with a `truncated` guard, BOM/encoding detection, decode per decision 4; >5 MB / binary files rejected with the right messages (S16). Constants in one place: `SNIFF_BYTES=8*1024`, `INLINE_MAX=1MiB`, `EDIT_MAX=5MiB`.
Green: sniff/decode/guard unit tests (vitest).

### U3 — save pipeline
Inline ≤1 MiB via `sftp/write`; chunked via the M2 transfer for ≤5 MB (encode → 256 KiB chunks → upload channel → finish; no new backend); write bytes per the chosen encoding + line ending (decisions 4–5). Cap enforced in one place.
Green: split decision + encode unit tests; integration round-trip to the container.

### U4 — conflict detection
Baseline capture at open + re-stat at save (decision 3); per-tab state: clean/dirty/stale; conflict dialog (overwrite/compare/cancel); reload re-baselines.
Green: `classify` port unit tests; integration: change the remote via podman exec → save detects the conflict (S14).

### U5 — CodeMirror 6 integration
Dependencies recorded in `ui/package.json`: `codemirror`, `@codemirror/state|view|commands|language|search`, plus target languages of remote files (xml, json, sql, yaml, properties/ini, shell, java, python — via `@codemirror/language-data` or explicit picks). No worker. Theme from U1, multiple tabs (FR-3.2), dirty indicator (FR-3.5), find/replace (FR-3.3), Google Sans Code default font (FR-3.11). Record the bundle size after build as evidence (expect hundreds of KB, not MB).
Green: typecheck 0, single-file build, render smoke on the dev server.

### U6 — editor UI settings
Encoding + line ending choice in the save dialog and settings defaults (FR-3.8/3.9/3.11 persisted via `host.storage`).
Green: typecheck + persist smoke.

### U7 — E2E (execute `docs/E2E_M3.md`)
Green: 6/6 scenarios (S12–S17) with hash evidence.

## Order & commit flow

U1 → U2 → U3 → U4 → U5 → U6 → U7. The Monaco-vs-single-file risk is gone after the CM6 decision (decision 1); bundle size is still recorded in U5 as evidence.

## M3 definition of done

All units green + E2E_M3 6/6 (S12–S17) with evidence + `cargo test` green from `backend/` + single-file build with recorded size + docs consistent.
