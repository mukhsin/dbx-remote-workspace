#!/usr/bin/env node
// 3-source method-registry check (PLAN_M5.md decision 4; adapted from the
// reference dbx-plugin-ssh 4-way check — its docs source is report-only and
// we have no protocol docs yet, so it drops out).
//   backend dispatch table (backend/src/main.rs `match` arms) is the source
//   of truth; three verdicts:
//   gap     backend method with no mock implementation and not allowlisted
//           -> exit 1 (the mock host would silently throw at runtime)
//   ghost   frontend .invoke("...") literal the backend never dispatches
//           -> exit 1 (runtime would answer "Method not found" silently)
//   ghost   allowlist entry that names nothing real in any source -> exit 1
//           (typo guard)
// Backend methods no frontend literal calls are informational only (the l1
// driver and transfer channels build some method strings dynamically).
// Exit 0 clean, 1 with findings. Deterministic output.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const backendMain = readFileSync(join(root, "backend/src/main.rs"), "utf8");
const MOCK_FILES = ["mockDbxHost.ts", "mockSftp.ts", "mockLocalFs.ts", "mockLogs.ts"];

// Method name segments carry hyphens ("sftp/upload/start") and camelCase
// ("local/saveFile"); the charset must include `-` and A-Z or these names
// silently fall out of every set. Slash-shaped means at least one `/`: bare
// words ("home") would flood the sets with junk.
const SEGMENT = "[a-zA-Z][a-zA-Z0-9_-]*";
const METHOD = `${SEGMENT}(?:/${SEGMENT})+`;
// Dispatch arms may be single-segment ("ping"); the `"x" =>` line shape keeps
// that unambiguous, unlike free-floating literals.
const ARM_METHOD = `${SEGMENT}(?:/${SEGMENT})*`;

const backendMethods = new Set();
// Alias arms `"a" | "b" =>` are real dispatch entries per name; a single-name
// scan would drop the whole line.
for (const arm of backendMain.matchAll(
  new RegExp(`^\\s*"(${ARM_METHOD})"(?:\\s*\\|\\s*"(${ARM_METHOD})")*\\s*=>`, "gm"),
)) {
  for (const name of arm[0].matchAll(new RegExp(`"(${ARM_METHOD})"`, "g"))) {
    backendMethods.add(name[1]);
  }
}

// Every method-shaped literal in the four mock files counts as implemented:
// mockDbxHost.ts routes by prefix (method.startsWith("sftp/")) and delegates
// to the lane files, which compare full names — so implementation and event
// emission are indistinguishable by name shape alone; events are allowlisted
// below, not filtered by heuristic.
const mockMethods = new Set();
for (const name of MOCK_FILES) {
  const source = readFileSync(join(root, "frontend/src/mocks", name), "utf8");
  for (const m of source.matchAll(new RegExp(`"(${METHOD})"`, "g"))) {
    mockMethods.add(m[1]);
  }
  // Single-segment dispatch methods (ping) never match the slash-shaped scan.
  for (const m of source.matchAll(new RegExp(`method === "(${ARM_METHOD})"`, "g"))) {
    mockMethods.add(m[1]);
  }
}

// Frontend invoke literals: strip the generics first — `invoke<{...}>` spans
// lines and carries braces/semicolons, so a naive `[^;()]*` misses it and the
// literal falls out of the set. One nesting level covers the repo's shapes.
function collectSources(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectSources(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".spec.ts")) {
      out.push(readFileSync(full, "utf8"));
    }
  }
  return out;
}
const frontendMethods = new Set();
for (const source of collectSources(join(root, "frontend/src"))) {
  const stripped = source.replace(/invoke<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, "invoke");
  // `invoke(` without a leading dot on purpose: services call the rpc.ts
  // wrapper as a bare function; components call api.invoke directly. Both
  // reach the same backend dispatch.
  for (const m of stripped.matchAll(new RegExp(`\\binvoke\\(\\s*"(${ARM_METHOD})"`, "g"))) {
    frontendMethods.add(m[1]);
  }
}

// Raw backend literals back the allowlist ghost check: emitted event names
// are real backend strings that never appear as dispatch arms.
const backendLiterals = new Set();
function collectRust(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      collectRust(full);
    } else if (name.endsWith(".rs")) {
      for (const m of readFileSync(full, "utf8").matchAll(new RegExp(`"(${METHOD})"`, "g"))) {
        backendLiterals.add(m[1]);
      }
    }
  }
}
collectRust(join(root, "backend/src"));

// One comment per entry, each naming a real string in a source and why it is
// exempt. No `domain/*` prefixes: entries must be exact.
const ALLOWLIST = new Set([
  // backend dispatch arm (main.rs) the UI never invokes: it reads logs via
  // logs/open + logs/search + logs/tail/*; no mock lane, the e2e driver
  // exercises this method directly (s18)
  "logs/read",
  // backend-emitted control event (logs/tail.rs), not dispatchable; the mock
  // emits the same event to simulate sidecar tail frames
  "logs/tail/event",
  // backend-emitted upload event (main.rs); the mock emits it
  "sftp/upload/error",
  // backend-emitted transfer event (sftp/transfer/registry.rs); the mock emits it
  "sftp/transfer/progress",
  // backend-emitted upload event (sftp/transfer/upload.rs); the mock emits it
  "sftp/upload/ack",
]);

const gaps = [...backendMethods]
  .filter((method) => !mockMethods.has(method) && !ALLOWLIST.has(method))
  .sort();
const frontendGhosts = [...frontendMethods]
  .filter((method) => !backendMethods.has(method))
  .sort();
const allowlistGhosts = [...ALLOWLIST]
  .filter((method) => !backendMethods.has(method) && !backendLiterals.has(method) && !mockMethods.has(method))
  .sort();
const backendOnly = [...backendMethods]
  .filter((method) => !frontendMethods.has(method))
  .sort();

let failed = false;
if (gaps.length) {
  failed = true;
  console.error(`backend methods with no mock implementation (${gaps.length}):`);
  for (const method of gaps) console.error(`  - ${method}`);
  console.error("fix: add a mock lane handler, or an ALLOWLIST entry with a reason");
}
if (frontendGhosts.length) {
  failed = true;
  console.error(`frontend invokes a method the backend never dispatches (${frontendGhosts.length}):`);
  for (const method of frontendGhosts) console.error(`  - ${method}`);
  console.error("fix: add the backend dispatch arm, or correct the frontend method name");
}
if (allowlistGhosts.length) {
  failed = true;
  console.error(`allowlist entries that name nothing real (${allowlistGhosts.length}):`);
  for (const method of allowlistGhosts) console.error(`  - ${method}`);
}
if (backendOnly.length) {
  console.warn(`[info] backend methods with no frontend invoke literal (${backendOnly.length}):`);
  for (const method of backendOnly) console.warn(`  - ${method}`);
}
if (failed) process.exit(1);
console.log(
  `registry check PASS: backend ${backendMethods.size} methods, mock ${mockMethods.size} implemented, ` +
    `frontend-invoke ${frontendMethods.size} verified, allowlist ${ALLOWLIST.size}, ` +
    `backend-only ${backendOnly.length} (informational)`,
);
