# E2E M1, execution plan

Goal: close acceptance scenarios 1 through 3 of `docs/REQUIREMENTS.md` section 10, plus negative paths, at the sidecar level. M1 deliverable under test: "able to connect to an SSH server with strict host-key verification".

This document is self-contained. Reading `docs/REQUIREMENTS.md` sections 6 and 10, `docs/AUDIT.md`, and this file is enough for execution. Decision context lives in those documents, not in any conversation.

## Verified environment

- Windows, rustc/cargo 1.97.1, node 26, pnpm, bun available.
- Docker is NOT available.
- Podman 6.1.4 available and the podman machine (WSL2) is Running.
- WSL Ubuntu-26.04 exists (fallback if podman misbehaves).
- Plugin repo: `D:\Code\dbx-remote-workspace` (registered T3 project, two scripts: backend tests, UI build).
- Reference repos: `D:\Code\dbx-remote-workspace-refs\repos\`.
- M1 already green: `cargo test` 66 passed, single-file UI build. This E2E does not change backend code; if a code change turns out to be needed, that is a finding — report it, don't change silently without a recorded reason.

## Out of scope

- Tests inside the DBX host (install `.dbxp`, click connect): scenarios 19-20, in M5, need a user.
- Validation against the office production server: optional, not part of this. Credentials only through a secret card, never through chat.

## Step 1, SSH test server in a container

Run one OpenSSH container at `127.0.0.1:2222`:

1. Generate throwaway credentials in a temp dir: one random password, one `ssh-keygen` keypair (ed25519, no passphrase).
2. Image: `docker.io/linuxserver/openssh-server` (env `USER_NAME`, `PASSWORD_ACCESS`, `PUBLIC_KEY_FILE`; `DOCKER_MODS` not needed) or a small own Dockerfile based on alpine plus openssh. What matters: password auth enabled, the test public key installed in `authorized_keys`, and a way to regenerate the server host key for scenario S3b.
3. Port mapping `127.0.0.1:2222 -> 2222`. The container is exposed on loopback only.
4. Verify the server is alive before touching the sidecar: `ssh -p 2222 user@127.0.0.1` with the key and with the password from the Windows machine, plus `ssh-keyscan -p 2222 127.0.0.1` to confirm the host key reads. If the Windows ssh client is missing, verify through a separate container or `podman run --rm alpine ssh ...`.

Test credentials live in a temp dir outside the repo, never enter git, never get logged.

## Step 2, protocol driver

One script (Node or Python, pick the one with the fewest dependencies) that spawns `backend/target/debug/dbx-plugin-dbx-remote-workspace.exe` and speaks sidecar protocol v1 over stdio framed. Source of truth for the wire contract: `third_party/dbx-plugin-sdk/src/lib.rs` (frame format, `plugin/initialize`, `HostClient` request) and the reference `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh\docs\PROTOCOL.zh-CN.md`.

Audit-verified wire summary:

- Frame: `1 byte kind (0=JSON, 1=BINARY) + u32 big-endian length`, then the JSON-RPC payload.
- Handshake: `plugin/initialize` from the host, the plugin replies with its identity.
- Plugin→host request (e.g. the host-key prompt `host/requestUserInput`): JSON-RPC request with an id in the same direction; the driver must answer with the response for the same id. The driver captures the prompt, prints the fingerprint offered by the server, and can be set to accept or reject via a flag.
- Methods driven: `connection/test`, `connection/connect` (lifecycle payload, profile + `connection_secrets`), `ssh/connect {connectionId}`, `ssh/status {connectionId}`, `ssh/disconnect {connectionId}`, `connection/disconnect`. Payload shapes exactly as dispatched in `backend/src/main.rs` and parsed by `backend/src/model.rs::from_lifecycle_params`.

The driver sets `DBX_PLUGIN_DATA_DIR` temporarily per scenario so known_hosts state can be reset between scenarios. The driver is a long-lived lever: M2 and M4 will reuse it, so write it as `e2e/driver.mjs` (or equivalent) in the repo, not a throwaway script.

## Step 3, five scenarios

Every scenario: one command, one expected outcome, output evidence recorded.

| ID | Setup | Action | Expected |
| --- | --- | --- | --- |
| S1 | Container up, fresh `DBX_PLUGIN_DATA_DIR`, password auth | connection/test, then connection/connect + ssh/connect | test succeeds; status `connected` |
| S2 | Fresh data dir, private key auth (keypair from step 1) | same as S1 | status `connected` |
| S3a | Fresh data dir (empty known_hosts) | ssh/connect with the prompt auto-accepted | prompt fingerprint appears once, then `connected`; second ssh/connect WITHOUT a new prompt (TOFU learned) |
| S3b | Server host key regenerated, data dir reused from S3a | ssh/connect | rejected because the key changed, WITHOUT a prompt |
| S4 | Password auth, wrong password | ssh/connect | status `failed` with an auth message, no crash |

Full expectations per scenario are in `docs/REQUIREMENTS.md` section 10 rows 1-3 and FR-1.5.

## Done criteria

- Five scenarios green with per-scenario output evidence (driver log excerpts, not claims).
- `cargo test` still 66 passed, no unexplained backend code changes.
- The driver lands in the repo (`e2e/`), with one-paragraph usage in `e2e/README.md`.
- Container and temp dir cleaned up afterwards.
- Failing scenarios reported as-is with verified reasons, not forced green.

## Session conventions

- Work in `D:\Code\dbx-remote-workspace` (T3 project). References in `D:\Code\dbx-remote-workspace-refs\`.
- If spawning workers, use `pi / zai/glm-5.3-flash` (recorded in `~/.agents/pstack-models.md`).
- Working principle: poteto-mode. Verify with evidence on the real surface, commit per green unit.
