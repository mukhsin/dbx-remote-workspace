# E2E M5, execution plan

Goal: close acceptance 17–22 (theme, workspace restore, Desktop, Web/Docker, language, font) plus security testing and packaging, per the M5 deliverable: "Installable DBX plugin".

This document is self-contained. Reading `docs/REQUIREMENTS.md` sections 5 (NFR) and 10, `docs/PLAN_M5.md` (decisions), `docs/E2E_M1.md` (container procedure), and this file is enough.

## Two tracks

1. **Automated (sidecar + shell, no user)** — S28, S29, S33. Runs on this machine.
2. **In-host runbook (needs the user + DBX installed)** — S30, S31, S32. The user runs the steps; I record evidence/findings per step.

## Environment

- SSH test container: `docs/E2E_M1.md` procedure (loopback 2222, temp credentials).
- For S31 (Web/Docker): needs a DBX Web/Docker environment prepared by the user — Docker is not available on this machine (podman exists, but the DBX host image itself decides). Recorded as a user prerequisite, not part of the automated track.
- Fixtures: a random 100 MB file for perf; sample logs for the UI smoke.

## Automated scenarios

| ID | Scope | Setup | Action | Expected |
| --- | --- | --- | --- | --- |
| S28 | Security suite (NFR-3) | container up, test credentials | one driver run executes: (a) changed host key → reject without a prompt; (b) `sftp/list|delete|rename` on a symlink dir/file → symlink not followed; (c) `..` and backslash traversal on `sftp/*` and `logs/*` → rejected/normalized; (d) sidecar stderr/log snapshot grepped for password/passphrase/key → zero leaks; (e) JSON frame >8 MiB → rejected cleanly (no crash); (f) wrong password → `failed` state (M1 regression) | all sub-checks green with log evidence; suite result recorded to `e2e/evidence/m5-security.log` |
| S29 | Packaging | clean tree, UI build green | `dbx-plugin package .` → verify `.dbxp` structure (ui/, bin/, manifest.json, checksums.json) + recomputed sha256 match + 3-source registry check (dispatch ↔ mock ↔ invoke literals) + origin/license audit script | valid `.dbxp`; all scripts green; artifact size recorded |
| S33 | Perf (NFR-2) | 100 MB fixture; hostlogic.log | transfer 100 MB both ways via the driver; open a 4.3 MB log up to the first page | completes without error; time figures + sidecar memory (OS process) recorded in `e2e/evidence/perf-m5.log` without arbitrary gates |

## In-host runbook (user-driven)

| ID | Acceptance | User steps | Expected |
| --- | --- | --- | --- |
| S30 | 19 Desktop | install the `.dbxp` in DBX Desktop (double-click / DBX installer) → open the plugin → connect to the test container (password and key) → browse `/tmp/e2e-m5` → drag-and-drop upload from Explorer → download via the toolbar → edit+save a small file | plugin registered and workbench shown; whole flow works; every step recorded (screenshot/text) — acceptance 4,5,6,10 verified on the real host |
| S31 | 20 Web/Docker | user's DBX Web/Docker environment; open the plugin from the browser → connect → browse → download (bridge fallback) → upload (picker, browser-supported files) | core flow works on Web; documented platform limits occur as designed (local browse limited to the picker, download via fileTransfer/Blob); failures beyond the documented limits = findings |
| S32 | 17/18/21/22 UI | switch light↔dark theme; switch language EN↔ID; change the editor font in settings; restart DBX | theme follows host tokens; language switches fully both ways; font choice persists after restart; workspace state (active tab, last path, sorting) restored (FR/NFR-4.5) |

Every runbook step: one recorded result (pass / fail + evidence), not a pass claim.

## M5 done criteria (milestone)

- S28, S29, S33 green with evidence in `e2e/evidence/`.
- Runbook S30–S32 fully executed by the user; every step has a recorded result; findings documented (not forced green).
- Acceptance 1–22 now fully closed: 1–3 (M1), 4–9 (M2), 10–11 (M3), 12–16 + 23–26 (M4), 17–22 (M5 runbook) — plus in-host verification of 4–6/10 from S29.
- `cargo test` + `typecheck` + build green; CI workflow green; `.dbxp` ready to install; docs consistent.
- Cleanup: container, temp dir, large fixtures deleted.

## Session conventions

Work in `D:\Code\dbx-remote-workspace`; references in `dbx-remote-workspace-refs`; poteto-mode; worker `pi / zai/glm-5.3-flash`.
