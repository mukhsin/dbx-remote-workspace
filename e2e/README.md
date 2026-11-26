# E2E driver

`driver.mjs` acts as a fake DBX host: it spawns the compiled sidecar
(`backend/target/debug/dbx-plugin-dbx-remote-workspace.exe`), speaks
sidecar protocol v1 over stdio framed (`kind:u8 + len:u32 BE + JSON-RPC payload`,
contract in `third_party/dbx-plugin-sdk/src/lib.rs`), sends the
`plugin/initialize` handshake, answers the `host/requestUserInput` dialog per
policy (`--prompt accept|reject`, the server fingerprint is always printed), and
drives the `connection/test|connect|disconnect` plus
`ssh/connect|status|disconnect` lifecycle. Full plan and scenarios:
`docs/E2E_M1.md`; this driver is reused in M2 (SFTP) and M4 (logs). Example of
one scenario (SSH test server at `127.0.0.1:2222`, fresh data dir per scenario
so `known_hosts` can reset; credentials are read from files and never printed):

```
node e2e/driver.mjs s1 --data-dir %TEMP%\e2e-m1\data\s1 --password-file %TEMP%\e2e-m1\creds\password.txt
```

Scenarios: `s1` (password), `s2` (`--key-file`), `s3a` (TOFU: prompt once, then
the second connect without a prompt), `s3b` (server host key regenerated, the
`s3a` data dir reused, must be rejected without a prompt), `s4` (wrong password,
`failed` status, sidecar stays alive). Exit code `0` = PASS; evidence is the
per-step log, with `password`/`passphrase`/`key_content` fields always
redacted.

M2 adds the SFTP transfer lanes (`s5`–`s10`, plan `docs/E2E_M2.md`): the driver
now parses kind-1 binary frames (`u16 BE channel-len + channel + data`), sends
upload chunks `[offset u64 BE | chunk]` on `sftp/upload/<taskId>` waiting for
one ack per chunk (fallback polling `sftp/transfer/status`), collects download
chunks from the binary `sftp/download/<taskId>` events with offset continuity
validation, runs a completion watchdog (terminal event first, backoff polling
250 ms → 15 s), and compares sha256 (`node:crypto`) of the local fixture vs the
downloaded bytes. New flags: `--upload-file FILE` or `--bytes N` (random fixture
in local temp), `--remote-path` (default `/tmp/e2e-m2/<scenario>/fixture.bin`),
`--download-to FILE` (downloaded bytes persisted + re-hashed from disk),
`--chunk-size N` (send clamp; the negotiated cap always wins). Scenarios:
`s5` browse (dirs-first sorted list, stat), `s6` 1 MiB round-trip, `s7` 16 MiB
(with non-blocking finish evidence from timestamps), `s8` cancel mid-push
(`.part` cleaned), `s9` rename/delete + negatives, `s10` the 1 MiB inline write
policy, `s11` the latin-1 non-UTF-8 byte lane (the scenario itself pins
`external_config.sftp_name_encoding=latin1` on the connection profile: a file
with byte 0xE4 in its name is created via `podman exec` — busybox `printf`
octal escape + `xargs touch`, requires the `openssh-e2e` container, override
with `--container` — then `sftp/list` shows the deterministic escaped form
`na%E4ve.txt` with `lossy: true` without U+FFFD, and
`stat`/`read`/`rename`/`delete` target the escaped form; the renamed name still
round-trips). Every scenario cleans its remote subtree via `sftp/delete` and its
local fixtures; evidence: `e2e/evidence/m2-scenarios.log`.

M3 adds the remote editor scenarios (`s12`–`s17`, plan `docs/E2E_M3.md`) with no
protocol changes: everything composes existing M2 RPCs
(`sftp/stat|read|write`, the chunked transfer lane, `ping`). Remote work dir
`/tmp/e2e-m3/<id>`; `s13` needs `--bytes 2097152` and `s16` needs
`--bytes 6291456` (same upload lane, no new flags). Scenarios: `s12` 64 KiB
inline edit+save (two read windows at open: 8 KiB sniff then a full ≤1 MiB read
with `truncated=false`, the edited draft back byte-identical, sha256 proven via
`podman exec sha256sum`), `s13` 2 MiB chunked save to the same path (first
progress `transferred=0`, atomic commit without `.part`), `s14` conflict
(external mutation via `podman exec`; the save predicate `classifyRemoteChange`
mirrors `ui/src/services/editor/conflict.ts` porting
`file_watch.rs classify_change`; refusal proven by the remote sha256
before/after the decision point, then an explicit overwrite writes; plus two
mtime-noise branches: 512 KiB above the 256 KiB re-read limit →
`content-changed`, 64 KiB touch → `same` via re-read, same-size dd swap →
`content-changed`), `s15` encoding round-trip (UTF-16LE+BOM, Latin-1 that is
not valid UTF-8, UTF-8 with mixed CRLF/LF; `xxd`/`od` evidence from the
container, an explicit LF→CRLF conversion lands precisely), `s16` guards (6 MiB
> the 5 MB edit cap → REJECT decision with a raw-download pointer that still
works via the chunked `downloadFile` lane; a NUL-bearing binary probe passes
stat/read but the sniff rejects it), `s17` negatives (write to a root-owned 555
dir, read a missing path, a 2 MiB payload rejected by the 1 MiB cap with the
"streaming transfer" message; `ping` alive after each negative; the root-owned
dir can only be cleaned via `podman exec rm -rf`).
Evidence: `e2e/evidence/m3-scenarios.log`.

M4 adds the log explorer scenarios (`s18`–`s27`, plan `docs/E2E_M4.md`) on top
of the new `logs/*` methods: `logs/open` (parser auto-detect + entry/continuation
line counts), `logs/read` (bounded byte-offset paging, responses carry
`nextOffset`/`fileSize`/`truncated`), `logs/search` (entry filter + pagination +
sort), `logs/tail/start` / `logs/tail/stop` (streamId
`{connectionId}:{file}:{millis}`), and `logs/export` (single-pass chunks with an
echoed `{line, offset}` cursor). Tail line payload rides the binary channel
`logs/tail/<streamId>` with frames `[offset u64 BE | UTF-8 line | \n]` (one
frame per line; the driver parses via `takeTailLine`); control events
(`reset`/`rotated`/`eof`/`error`, always carrying `streamId`) arrive as JSON
events on `logs/tail/event` (`takeTailEvent`, `tailEventsAfter` for
post-stop quiescence evidence). Calibration samples are NOT committed:
`podman cp`'d from `dbx-remote-workspace-refs\log-sample\` to `/tmp/e2e-m4/`
before the run and removed cleanly afterwards; synthetic fixtures are generated
by the driver via `sftp/write` into `/tmp/e2e-m4/<id>/`. The independent
baseline is computed inside the container (`containerFileFacts` wc/sha256sum,
`containerAwkCount`/`containerAwkPipe` with the entry-block awk program in
`awkBlockCounter`/`awkBlockLines` — an entry block = a line prefixed with
`yyyy-MM-dd HH:mm:ss,SSS` plus its continuation lines, `\r` stripped to mirror
`decode_line`), the comparison figures never come from the sidecar under test.
Scenarios: `s18` large read (byte union sha256 = container stat), `s19`
Log4j auto-detect + pin entries 7513/592, continuations 27990/517, `s20`
level/keyword/regex/time/AND/OR filters all = awk baseline (structured level
tokens: `ERR` rejected at boundaries), `s21` JSON lines dot-notation flatten +
formatted payload re-parse, `s22` XML compact + pretty converge to the canonical
formatter output, `s23` named-group custom parser + the auto-detect chain,
`s24` live tail append via `podman exec` (order, continuous offsets, silent
stop), `s25` same-size truncate + `mv` rotation (`rotated` event, stream
resumes from offset 0, no duplicates), `s26` export chunk union sha256 =
baseline + minimum RPC count, `s27` negatives (missing file, invalid regex,
missing tail file, `ERR`, custom parser without a pattern; `ping` alive per
case).
Evidence: `e2e/evidence/m4-scenarios.log` + per-scenario stdout in
`e2e/evidence/m4/<id>.log`. Defect note s26 (closed): the first run was red
because the export resume offset was computed from decoded line length (\r of
CRLF dropped) and the 5000 cap split entries so continuation fragments lost
their entry identity and were filtered out; the backend fix commit 5d7c8cb
(resume from raw bytes + stop at entry boundaries), rerun green with the merged
sha256 = container baseline, evidence in `e2e/evidence/m4/s26-post-fix.log`
(the first failing run is kept in `s26-first-run-fail.log`, analysis in the
`m4-scenarios.log` appendix). The driver does not loosen the union sha256;
assertion packing was fixed to follow the contract (cap = maximum, not quota).
The driver can also be imported as a module (the `main` guard) to test the
baseline generators:
`import { awkBlockCounter, awkBlockLines } from './driver.mjs'`.

M5 adds the security scenario `s28` (docs/E2E_M5.md S28, PLAN_M5 decision 5,
NFR-3): one run, six sub-checks against the sshd container at 127.0.0.1:2222,
one PASS evidence line per sub-check in the log. (a) changed host key rejected
without a prompt: TOFU learns on a fresh data dir, the container host key is
regenerated (`podman exec rm /config/ssh_host_keys/*` + `podman restart`, the
sshd banner awaited), reconnect with the `reject` policy must fail mentioning
the key change + MITM, `ssh/status` `failed`, prompts=0. (b) symlink not
followed: `ln -s` via `podman exec`, `sftp/list` reports kind `symlink`,
delete/rename touch the link only, a recursive delete of a dir containing a
symlink child leaves the target subtree intact (container sha256 ground truth).
(c) traversal: the `..`, backslash, and `%2e2e` spellings driven through
`sftp/list|read|mkdir|delete` and `logs/open|read`; the first two spellings
rejected by the -32602 guard (`normalize_remote_path`), the percent spelling
passes the guard BY DESIGN and lands as a literal name on the server (ENOENT,
the `auto` lane never unescapes); ping alive after each probe; the victim
canary outside the work dir stays byte-identical. (d) credential redaction: one
full sidecar session (password + a passphrase-protected ed25519 key) with raw
stderr teed to a temp file; grep for password/passphrase/key body lines/PEM
markers = zero hits, file deleted. (e) frame caps: declared 8 MiB+1 JSON and
64 MiB+1024+1 binary frames rejected cleanly — the SDK exits the process with
the `plugin frame is too large` message (exit 1, no hang, no panic); a fresh
instance answers `ping`. (f) wrong password -> `ssh/status` `failed` with an
auth message, sidecar alive (M1 S4 regression).
New flag: `--passphrase-file`. Work dir `/tmp/e2e-m5/s28` cleaned; the tee'd
stderr file lives in the OS temp and is deleted after the grep.
Evidence: `e2e/evidence/m5-security.log` + the `cargo test` summary in
`e2e/evidence/m5-security-rust.log`.

CI (`.github/workflows/ci.yml`, M5 U5) runs the `ssh-smoke` job with the same
recipe locally: the `linuxserver/openssh-server` image is digest-pinned
(`sha256:c8431b8982e7eb3935ebf9c46607d19c6417e39c12ce884cc66945df2e9334e8`),
all container operations go through `podman` (the driver spawns `podman`
directly), random credentials are generated per-run into files (no workflow
secrets), then the driver runs `s1..s4` — before `s3b`, both host key trees are
cleaned (`/config/ssh_host_keys` + `/etc/ssh/ssh_host_*`) before restart so the
image init regenerates keys and old keys do not rise (the U3/s28 failure mode);
`s3b` deliberately reuses the `s3a` data dir. Local preparation evidence
(s1..s4 PASS against the live container, plus the backend lane):
`e2e/evidence/m5-ci-prep.log`; the 3-source registry check:
`e2e/evidence/m5-registry.log`.
