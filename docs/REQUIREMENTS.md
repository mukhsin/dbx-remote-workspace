# DBX Remote Workspace, requirements document

Source: [ChatGPT conversation](https://chatgpt.com/share/6b06aeb2-6afc-83ec-94cf-ba4fdc73ef93), restructured into a requirements document.

Status: draft v1.6.

Revision history:
- v1.1–v1.4 (owner):
  - Files, Logs, Editor tab order
  - bilingual UI
  - default editor font Google Sans Code
  - FileZilla-style local path input
  - auto-detect parser with JSON and XML
  - custom regex parser
  - JSON/XML payload rendered neatly formatted
- v1.5 (factual corrections from the technical spike audit):
  - full results in AUDIT.md
- v1.6 (owner, 2026-11-26): remote editor CodeMirror 6 replaces Monaco; evidence-based reasons in PLAN_M3 decision 1:
  - the Monaco worker is risky in an opaque-origin iframe
  - size: 3.75 MB min vs ~185 KB gzip CM6 on a single-file build that always parses
  - the reference demonstrably uses CM6

## 1. Summary

DBX Remote Workspace is one plugin for DBX (database client, dbxio.com). The plugin manages remote servers over SSH/SFTP, edits remote files, and analyzes logs, all without switching applications. The aimed-for experience: FileZilla for file transfer, a VS Code-like remote editor, and a log explorer, inside one DBX workbench.

The plugin is built new, not a fork of the two reference plugins. Code from the references is taken partially after audit.

## 2. Problem being solved

The two existing DBX plugins do not meet the need:

- `dbx-plugin-ssh` has remote browse, but only upload and download. No side-by-side local and remote view like FileZilla.
- `dbx-logviewer` works fine functionally, but its UI is in Chinese and its styling is poor.

One new plugin combines both, adds the remote editor, and fixes the UI.

## 3. Decisions already agreed

| Decision | Choice |
| --- | --- |
| Target platform | DBX Desktop and DBX Web/Docker, both |
| Plugin structure | One plugin, one workbench, three tabs: Files, Logs, Editor |
| UI language | English and Indonesian, switchable in settings |
| Theme | Native DBX theme tokens, light and dark |
| Frontend | Svelte 5 + TypeScript + Vite |
| Styling | Tailwind CSS + shadcn-svelte, Lucide icons |
| Code editor | CodeMirror 6 |
| Editor font | Google Sans Code as default, switchable in settings |
| Backend | Rust + Tokio, native sidecar |
| SSH/SFTP | russh, reuse the reference implementation after audit |
| Transfer | Chunked binary transport, not Base64 in JSON-RPC |
| Release | Independent `.dbxp` plugin file |
| Log parser | Auto-detect. Built-in parsers: Log4j pattern, plain text, JSON, XML, common timestamps. User custom regex parsers join the auto-detect chain |

## 4. Functional requirements

### FR-1 SSH connection management

- FR-1.1 Authentication with password, private key, and SSH agent.
- FR-1.2 One SSH connection shared by the Files, Logs, and Editor tabs. Switching tabs does not reconnect.
- FR-1.3 Multiple SSH connections active at once.
- FR-1.4 Connections stored as connection profiles: name, host, port, username, auth method, default remote path, strictHostKeyChecking.
- FR-1.5 Strict known_hosts verification. The first connection asks the user to verify the fingerprint. Later connections reject when the key changed. No accept-all host keys option.
- FR-1.6 ProxyJump support follows the SSH reference plugin's capability.
- FR-1.7 Connection lifecycle follows the DBX contract: connection/test, connection/connect, connection/disconnect.

### FR-2 Files tab, dual-pane file manager

Four-area layout: toolbar, local browser on the left, remote browser on the right, transfer queue. The concept is FileZilla.

- FR-2.1 Drag local files to the remote pane to upload. Drag remote files to the local pane to download.
- FR-2.2 Double-click a folder to navigate. Double-click a file to open it in the Editor tab.
- FR-2.3 Context menu: rename, delete, copy path, properties.
- FR-2.4 Multi-select with Ctrl and Shift, for files and folders alike.
- FR-2.5 Toolbar: refresh, new folder, upload, download, delete.
- FR-2.6 Transfer queue with per-file progress, status, and cancellation.
- FR-2.7 Bookmark remote directories.
- FR-2.8 Breadcrumb navigation.
- FR-2.9 Editable path input above the local pane and the remote pane. Typing a path then Enter moves the view to that path, like FileZilla.
- FR-2.10 Sorting by name, size, modified date.
- FR-2.11 Search or filter file names.
- FR-2.12 File operations: create directory, rename, delete.
- FR-2.13 Keyboard shortcuts: F2 rename, Delete remove, Ctrl+C copy, Ctrl+V paste or upload, F5 refresh, Enter open, Backspace up to the parent directory.

### FR-3 Editor tab, remote file editor

- FR-3.1 Remote editor CodeMirror 6 with syntax highlighting.
- FR-3.2 Multiple editor tabs.
- FR-3.3 Line numbers and find/replace.
- FR-3.4 Save and Save As straight to the remote.
- FR-3.5 Per-tab dirty-state indicator.
- FR-3.6 Reload the file from the remote.
- FR-3.7 Conflict detection before overwrite. At save, the plugin compares the file's hash or metadata with the state at open. If the file changed on the remote, show conflict resolution; never overwrite silently.
- FR-3.8 Encoding choice: UTF-8, UTF-16, Latin-1.
- FR-3.9 Line ending choice: LF and CRLF.
- FR-3.10 Editor file size limit 5 MB, configurable. Larger files are pointed to the Log Viewer or raw download. Saves above 1 MiB must go through the chunked transfer engine with atomic rename, not inline write, because the inline lane is capped at 1 MiB. The editor limit constant is enforced at the layer performing the save, not at two different layers.
- FR-3.11 Default editor font Google Sans Code. Font and display options switchable in settings.

### FR-4 Logs tab, log explorer

- FR-4.1 Live tail following log file growth, with pause and resume.
- FR-4.2 Full-text search and regex search.
- FR-4.3 Log level filter: TRACE, DEBUG, INFO, WARN, ERROR, FATAL.
- FR-4.4 Timestamp range filter, from and to.
- FR-4.5 Keyword filter.
- FR-4.6 Multi-condition filter with AND and OR, built through a custom filter builder. Example condition: `level = ERROR AND timestamp >= 2026-11-25 14:00 AND message CONTAINS "ORA-"`.
- FR-4.7 Highlight matching lines.
- FR-4.8 JSON lines parser showing structured fields. Mostly-text lines with embedded JSON still parse; the JSON is extracted into fields. Timestamp, level, and message fields are recognized by common names, such as timestamp, time, @timestamp, ts, date, level, severity, lvl, message, and msg. Nested fields are flattened with dot notation so they can be filtered.
- FR-4.9 Java stack trace grouping as one multiline event. (Listed in the target feature set, deferred to post-MVP per the priority table. The FR-4.15 continuation rule already groups stack traces into an entry, so this feature is only the presentation layer.)
- FR-4.10 Export filtered results to a downloadable file.
- FR-4.11 Virtualized rendering for the log line list.
- FR-4.12 Log rotation detection. The tail detects inode or file-identity change, reopens the file, and resumes the stream. Detection must not rely on file size alone.
- FR-4.13 Parser auto-detect. When a file opens, the reader samples the first lines, tries the built-in parsers in order, and picks the parser with the highest parse-success ratio. If no parser clears the threshold, the file falls back to plain text. A parser can be forced manually per file from the UI, because auto-detect can be wrong on mixed files.
- FR-4.14 Lines that fail to parse still render as raw text, never disappearing from view. Inconsistent logs stay readable even unstructured.
- FR-4.15 Continuation line rule. Lines not starting with a timestamp are continuations of the previous entry, not new entries. This rule groups stack traces, multiline XML payloads, and other multiline payloads into their originating entry. Continuation lines are never lost and never counted as separate entries in level filters.
- FR-4.16 XML payload parser. XML appears inside the message in two shapes: compact single-line after `request =` or `response =`, and pretty-printed multiline. XML is extracted from the message and stored as structured payload. Office logs do not use pure XML files, so a full-file XML parser is out of scope.
- FR-4.17 Custom parser as a regex configuration with named capture groups in settings, for formats the built-in parsers do not recognize. The configured parser joins the FR-4.13 auto-detect chain.
- FR-4.18 Formatted payload view. JSON and XML payloads render neatly when an entry opens or expands. Compact single-line and messy multiline shapes are both reformatted from the parsed structure, with consistent indentation. The formatter does not care whether the incoming payload was already neat, because output is built from the structure, not the original text. The stream stays one line per entry, so live tail stays fast and the view does not explode on large payloads.

### Real log formats targeted

Two samples from the office server calibrate the parsers. Figures were measured from the samples with grep and wc. Raw samples live in `D:\Code\dbx-remote-workspace-refs\log-sample\` (hostlogic.log, sibs-profiler.log), outside the repo because they contain production logs; do not commit them.

| File | Lines | Entries | Continuation lines | Levels |
| --- | --- | --- | --- | --- |
| hostlogic.log, 4.3 MB | 35,503 | 7,513 | 27,990, 79 percent | 6,995 ERROR, 486 DEBUG, 32 INFO |
| sibs-profiler.log, 251 KB | 1,109 | 592 | 517, 47 percent | 565 DEBUG, 27 ERROR |

Both use the same Log4j pattern, `yyyy-MM-dd HH:mm:ss,SSS LEVEL logger (location) - message`, and most of the file content is actually continuation lines: stack traces and multiline payloads. JSON appears as a one-line nested payload inside the message, for example `Request Message={"applicationId":...,"custInfo":{"name":...}}`. XML appears as SOAP payload, compact single-line and pretty-printed multiline.

## 5. Non-functional requirements

### NFR-1 Platform

The plugin runs on DBX Desktop and DBX Web/Docker. Platform differences are handled through an abstraction layer, not two separate UIs.

Per-platform capability:

| Capability | Desktop | Web/Docker |
| --- | --- | --- |
| Remote SFTP | Native sidecar | Native sidecar |
| Remote browse, upload, download | Yes | Yes |
| Local browse | Native filesystem, with permission | Browser filesystem |
| Drag local to remote | Yes | Browser-supported files |
| Drag remote to local | Yes | Browser download |
| Remote editor | Yes | Yes |
| Live log streaming | Yes | Yes |
| Arbitrary local path | Yes, permission-controlled | No free access |

The frontend touches the filesystem only through the `LocalFileSystem` interface (list, read, write, createDirectory, delete, rename). Two implementations: `DesktopLocalFileSystem` uses the sidecar filesystem API with path validation, `BrowserLocalFileSystem` uses the file picker and the File System Access API when available, with picker or download fallback.

Known limitation: Web mode cannot guarantee as smooth a filesystem browse experience as Desktop. This is a platform limit, not a UI problem. The local path input (FR-2.9) works fully on Desktop. In Web mode, typing an arbitrary path works only for directories the browser allows, e.g. via the File System Access API or a folder chosen through the picker.

### NFR-2 Performance

- NFR-2.1 Large files must never be read whole into memory. Log reading is offset-based, incremental.
- NFR-2.2 File transfer uses chunked binary transport. Audit-verified sidecar protocol caps: 8 MiB JSON frame, 64 MiB binary frame. Large transfers must chunk over the binary channel. Inline writes are capped at 1 MiB per call, inline reads default 256 KiB with offset and a truncated flag. These small figures are plugin policy, not host limits, and our policy is stated here.
- NFR-2.3 Transfer defaults: 256 KiB chunks, 3 concurrent transfers, max 3 retries, 250 ms progress interval, configurable timeout, bounded buffers. The first and last progress events are always delivered even while throttling is active.
- NFR-2.4 Every transfer runs async and is cancellable, with task ID, direction, source, destination, total and transferred bytes, and status: queued, running, paused, completed, failed, cancelled.
- NFR-2.5 Uploads write to a `.part` file then atomic rename when the remote filesystem supports it. Downloads write to a local temporary file then rename after completion.
- NFR-2.6 Advanced filters on large files are processed in the backend. Simple filters may run in the frontend.
- NFR-2.7 The sidecar limits resource usage, including a bounded log cache.

### NFR-3 Security

| Area | Requirement |
| --- | --- |
| SSH host key | Strict known_hosts verification, see FR-1.5 |
| Credentials | Stored in the DBX Secret Store, not plain config JSON |
| Private key | Never logged or exposed |
| Remote path | Validated and normalized |
| Symlink | Not followed recursively by default |
| Upload | Temporary file plus atomic replacement |
| Recursive delete | Confirmation required |
| Editor save | Conflict detection, see FR-3.7 |
| Logs | Credential and token redaction |
| RPC | Every request validated |
| Sidecar | Resource usage limited |
| AI/MCP | Explicit approval for write operations |

Security note from the conversation: the sidecar runs with the privileges of the user running DBX, so the sidecar is not a security sandbox for the local filesystem.

### NFR-4 UI and UX

- NFR-4.1 The UI is consistent with the DBX theme, uses native theme tokens, supports light and dark modes.
- NFR-4.2 The UI supports two languages, English and Indonesian. Default language English, switchable in settings.
- NFR-4.3 Clear error handling on every operation.
- NFR-4.4 Responsive layout.
- NFR-4.5 Workspace state restored when the plugin reopens: active tab, last local and remote paths, sorting preferences, editor and logs preferences.

## 6. Architecture

Layers top to bottom:

1. Svelte 5 plugin UI: dual-pane Files, Logs explorer, CodeMirror 6 Editor.
2. Platform abstraction: LocalFilesystem, RemoteFilesystem, Transfer, Editor, LogStream.
3. DBX Plugin Host API, JSON-RPC, binary transport.
4. Rust native sidecar: SSH manager, SFTP engine, log engine, session manager.
5. Remote server: SSH, SFTP, filesystem, log files.

### Session model

One connection owns one SSH session holding the SFTP session, file operations, log readers, and transfer tasks. Each session stores connection_id, workbench_id, session_id, connection state, active operations, and last activity. For multi-workbench, sessions are shared with reference counting so closing one tab does not kill a session still used by another tab.

### RPC contract

JSON-RPC methods: ssh/connect, ssh/disconnect, ssh/status, sftp/list, sftp/stat, sftp/mkdir, sftp/rename, sftp/delete, sftp/read, sftp/write, transfer/start, transfer/cancel, transfer/status, logs/open, logs/read, logs/tail/start, logs/tail/stop, logs/search.

Transfers use binary channels, not Base64 in JSON-RPC. Channel names: `sftp/upload/<taskId>`, `sftp/download/<taskId>`, and `logs/tail/<streamId>`. Every binary frame starts with an 8-byte big-endian offset. Upload pushes from UI to sidecar, download pulls per chunk with binary payload from the sidecar. Per-channel ordering is guaranteed FIFO by the SDK. The transfer finish RPC must not hold the connection until completion, because the bridge deadline kills long RPCs. The correct pattern from the reference: finish returns immediately, completion arrives via events plus a status polling watchdog. Log tail payload flows over the binary channel; JSON events are control-only, such as rotation and EOF, so large-payload entries do not approach the 8 MiB JSON frame cap. The log reader uses offset requests with responses carrying data, nextOffset, fileSize, and truncated.

DBX integration: manifest.json for identity, permissions, entrypoints, and workbench contribution. `window.dbxPlugin` for UI-to-host communication, `invoke()` for RPC to the sidecar, `sendBinary()` and `onBinary()` for binary transfer, `host.storage` for UI preferences, `DBX_PLUGIN_DATA_DIR` for backend data. The sidecar SDK `dbx-plugin-sdk` is not on crates.io, so it is vendored from the reference and pinned via `[patch.crates-io]`. That crate is Apache-2.0 licensed without a LICENSE file in its origin repo, so we include the license text ourselves.

### Rust backend structure

Modules: rpc (handlers, requests, events), ssh (manager, connection, authentication, known_hosts, proxy), sftp (client, browser, operations, transfer, metadata), logs (reader, tail, parser, filter, query), sessions (manager, lifecycle), security (credentials, path_validation, redaction).

### Svelte frontend structure

Folders: components (connection, file-browser, editor, log-viewer, transfer-queue), features (files, editor, logs), services (rpc, connection, filesystem, transfer, events), adapters (local desktop and browser, remote sftp), stores (connections, workspace, editor, transfers), lib (types, utils).

### Data storage

| Data | Storage |
| --- | --- |
| Connection configuration | DBX connection config |
| Passwords and passphrases | DBX Secret Store |
| Known hosts | Persistent backend data |
| Workspace preferences | DBX Host Storage |
| Recent files | DBX Host Storage |
| Active transfers | Runtime memory |
| Log cache | Backend cache, bounded |
| Unsaved editor buffers | UI memory or recovery storage |

Remote log content is not persisted by default.

## 7. Reuse from the reference repositories

| Source | License | What is taken |
| --- | --- | --- |
| jinpy666/dbx-plugin-ssh | MIT | SSH connection, authentication, SFTP operations, transfer engine |
| yxlongery/dbx-logviewer | Apache-2.0 | Log reader, filtering, pagination, live tail, chunked download |

Reuse terms per component, audit results: MIT code from jinpy666/dbx-plugin-ssh carries the MIT text with Copyright (c) 2026 jinpy.he wherever that code lives. The vendored `dbx-plugin-sdk` crate is Apache-2.0 and has no LICENSE file in its origin repo, so we include the full Apache-2.0 text when vendoring. Every module extracted from dbx-logviewer stays Apache-2.0, its license text preserved and changes stated in the modified files. Neither repo has a NOTICE file. Neither repo has per-file copyright headers, so provenance markers on copied files are our addition. Never copy any third-party vendor directory. The final per-component reuse matrix is in AUDIT.md.

## 8. MVP scope

In the first release: SSH password and private key, known hosts, dual-pane browser, drag-and-drop, transfer queue, remote editor, basic log search, regex filter, live tail, JSON parsing, XML payload parser, parser auto-detect, continuation line grouping, custom regex parser.

Deferred to post-MVP: stack trace grouping, multi-server comparison, log visualization or charts, SFTP sync/diff, MCP integration.

## 9. Milestones

| Milestone | Contents | Deliverable |
| --- | --- | --- |
| M1 Foundation | Vendor the sidecar SDK and host-bridge helpers, set up the Svelte and Rust plugin, manifest and workbench registration, RPC integration, SSH connection manager, authentication and known_hosts, basic connection UI | Able to connect to an SSH server |
| M2 SFTP File Manager | Local and remote filesystem abstraction, dual-pane browser, drag-and-drop, upload and download queue, progress and cancellation, file operations | A working FileZilla experience |
| M3 Remote Editor | CodeMirror 6, multiple tabs, syntax highlighting, save and reload, conflict detection, encoding | Edit remote config files and source |
| M4 Log Viewer | Incremental reader, live tail, search and regex, advanced filters, JSON parser, stack trace grouping, virtualized rendering | Production-ready log explorer MVP |
| M5 Cross-platform and hardening | Desktop and Web/Docker integration, permission review, performance tests, security testing, packaging | Installable DBX plugin |

Estimate from the conversation: about 7 sprints, one full-time developer, no major changes to the DBX host API. This is a planning estimate, not a commitment.

The technical spike has run. Both repositories were cloned, audited by two parallel explorers, synthesized into one explainer; the result is AUDIT.md with the final reuse matrix and integration plan. The spike proved the SFTP backend and the log viewer can combine as long as there is one SSH engine and the logviewer modules are taken from russh-free files.

## 10. Acceptance criteria

Minimum scenarios from the conversation, tested on Desktop and Web/Docker with a Docker test environment containing an OpenSSH server:

1. Connect with a password.
2. Connect with a private key.
3. Reject an unknown or changed host key.
4. Browse remote directories.
5. Upload files with drag-and-drop.
6. Download files.
7. Large file transfer.
8. Cancel a transfer.
9. Rename and delete.
10. Edit and save a remote file.
11. Remote file conflict detection.
12. Read large logs.
13. Live tail.
14. Regex filter.
15. JSON log parsing.
16. Handle log rotation.
17. Switch light and dark themes.
18. Restore workspace state.
19. Run on Desktop.
20. Run on Web/Docker.
21. Switch the UI language between English and Indonesian.
22. Change the editor font in settings, then the choice persists after restart.
23. Auto-detect picks the Log4j pattern parser for hostlogic.log and sibs-profiler.log, and continuation lines count into the previous entry.
24. Lines that fail to parse still render as raw text.
25. A custom regex parser from settings maps timestamp, level, and message on a log with its own format.
26. XML and JSON payloads inside the message open as formatted blocks with consistent indentation, for both single-line and messy multiline shapes.

Test layers: Rust unit tests (parser, auto-detect, filter, path validation), Rust integration tests (SSH/SFTP), RPC tests (request/response, cancellation), frontend unit tests (file browser, filter, editor state), E2E (upload, download, edit, log tail), platform tests, security tests (host key, symlink, path traversal).

## 11. Open items

- Desktop local browse permission configuration: which paths may be accessed and how the user grants permission. The conversation says "permission-controlled" without detail. The FR-2.9 local path input enlarges this need, especially in Web mode.
- Sidecar Protocol v1 confirmation is partially answered by the audit: the SDK vendored in the SSH repo plus `docs/PROTOCOL.zh-CN.md` is a working implementation of protocol v1, framed transport, and secret-bound connection fields. The remaining action is diffing the vendored SDK against the latest DBX CLI copy, not searching for documentation from scratch.
