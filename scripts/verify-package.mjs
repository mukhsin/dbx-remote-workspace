#!/usr/bin/env node
// Verifies a .dbxp candidate from dist/: structure, manifest integrity,
// sha256 checksums, and single-file UI contract. Dependency-free (Node >= 20,
// ESM); zip parsing is local-file-header + central-directory only, with
// inflateRawSync for deflate entries. Exit 0 valid, 1 invalid.
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(repoRoot, "dist");

function pickArtifact() {
  const argPath = process.argv[2];
  if (argPath) return resolve(argPath);
  const candidates = readdirSync(distDir)
    .filter((name) => name.endsWith(".dbxp"))
    .map((name) => {
      const full = join(distDir, name);
      return { full, mtime: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  if (candidates.length === 0) {
    fail(`no .dbxp found in ${distDir}; run dbx-plugin package . first`);
  }
  return candidates[0].full;
}

const findings = [];
function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function check(ok, passMessage, failMessage) {
  if (ok) {
    console.log(`ok: ${passMessage}`);
  } else {
    findings.push(failMessage);
    console.log(`FAIL: ${failMessage}`);
  }
}

// --- minimal zip reader -----------------------------------------------------

function findEocd(buf) {
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) fail("not a zip archive (no end-of-central-directory record)");
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    fail("zip64 archives are not supported by this verifier");
  }
  const entries = [];
  let pos = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) fail(`corrupt central directory at offset ${pos}`);
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLength = buf.readUInt16LE(pos + 28);
    const extraLength = buf.readUInt16LE(pos + 30);
    const commentLength = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLength).toString("utf8");
    entries.push({ name, method, compressedSize, localOffset });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function entryBytes(buf, entry) {
  const local = entry.localOffset;
  if (buf.readUInt32LE(local) !== 0x04034b50) fail(`bad local header for ${entry.name}`);
  const nameLength = buf.readUInt16LE(local + 26);
  const extraLength = buf.readUInt16LE(local + 28);
  const start = local + 30 + nameLength + extraLength;
  const compressed = buf.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return inflateRawSync(compressed);
  fail(`unsupported compression method ${entry.method} for ${entry.name}`);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// --- verification ------------------------------------------------------------

const artifactPath = pickArtifact();
const buf = readFileSync(artifactPath);
const stat = statSync(artifactPath);
const sizeBytes = stat.size;
console.log(`artifact: ${artifactPath}`);
console.log(`size: ${sizeBytes} bytes (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB)`);

const entries = readEntries(buf);
const byName = new Map(entries.map((entry) => [entry.name, entry]));
console.log(`entries (${entries.length}):`);
for (const entry of entries) console.log(`  ${entry.name} (${entry.method === 0 ? "stored" : "deflate"}, ${entry.compressedSize} compressed)`);

// (a) required structure: manifest, checksums, ui/, and the target binary
check(byName.has("manifest.json"), "manifest.json present", "manifest.json missing from package");
check(byName.has("checksums.json"), "checksums.json present", "checksums.json missing from package");

const toml = readFileSync(join(repoRoot, "dbx-plugin.toml"), "utf8");
const binaryName = (toml.match(/^binary\s*=\s*"([^"]+)"/m) ?? [])[1];
if (!binaryName) fail("could not read [backend] binary from dbx-plugin.toml");
const binEntries = entries.filter((entry) => /^bin\/[^/]+\/[^/]+$/.test(entry.name));
check(binEntries.length === 1, "exactly one packaged backend binary", `expected 1 bin/<target>/<binary>, found ${binEntries.length}: ${binEntries.map((e) => e.name).join(", ")}`);
if (binEntries.length === 1) {
  const expectedExe = `${binaryName}.exe`;
  const actualName = binEntries[0].name.split("/").pop();
  check(actualName === expectedExe, `backend binary is ${binEntries[0].name}`, `backend binary is ${actualName}, expected ${expectedExe}`);
}

const uiEntries = entries.filter((entry) => entry.name.startsWith("ui/"));

// (d) packaged UI is the single-file build
check(uiEntries.length === 1 && uiEntries[0].name === "ui/index.html", "ui/ contains only index.html (single-file build)", `ui/ contents: ${uiEntries.map((e) => e.name).join(", ")}; expected only ui/index.html`);
if (byName.has("ui/index.html")) {
  const html = entryBytes(buf, byName.get("ui/index.html")).toString("utf8");
  const externalRefs = [];
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/gi) ?? []) {
    const ref = tag.match(/\b(?:src|href)\s*=\s*"([^"]+)"/i)?.[1];
    if (ref && !ref.startsWith("data:")) externalRefs.push(ref);
  }
  check(externalRefs.length === 0, "ui/index.html references no external scripts or styles", `ui/index.html has external references: ${externalRefs.join("; ")}`);
  const diskHtml = readFileSync(join(repoRoot, "ui", "index.html"));
  check(sha256(diskHtml) === sha256(entryBytes(buf, byName.get("ui/index.html"))), "packaged ui/index.html is byte-identical to the local build", "packaged ui/index.html differs from the local ui/index.html build output");
}

// (c) checksums: algorithm sha256, every listed file recomputed and equal
if (!byName.has("checksums.json")) fail("cannot verify checksums without checksums.json");
let checksums;
try {
  checksums = JSON.parse(entryBytes(buf, byName.get("checksums.json")).toString("utf8"));
} catch {
  fail("checksums.json is not valid JSON");
}
check(checksums.algorithm === "sha256", "checksum algorithm is sha256", `checksum algorithm is ${checksums.algorithm}, expected sha256`);
const listed = Object.keys(checksums.files ?? {});
const excluded = listed.filter((name) => name === "checksums.json");
check(excluded.length === 0, "checksums.json excludes itself", "checksums.json lists itself, which the format forbids");
let mismatches = [];
let readErrors = [];
for (const [name, expected] of Object.entries(checksums.files ?? {})) {
  const entry = byName.get(name);
  if (!entry) {
    readErrors.push(`${name} listed in checksums.json but absent from the archive`);
    continue;
  }
  let actual;
  try {
    actual = sha256(entryBytes(buf, entry));
  } catch {
    readErrors.push(`${name} failed to inflate`);
    continue;
  }
  if (actual !== expected) mismatches.push(`${name} expected ${expected}, got ${actual}`);
}
check(readErrors.length === 0, "every checksummed entry is readable", `unreadable entries: ${readErrors.join("; ")}`);
check(mismatches.length === 0, `all ${listed.length} sha256 checksums match recomputed bytes`, `checksum mismatches: ${mismatches.join("; ")}`);
const unchecksummed = entries.map((e) => e.name).filter((name) => name !== "checksums.json" && !listed.includes(name));
check(unchecksummed.length === 0, "every non-checksums entry is covered by checksums.json", `entries missing from checksums.json: ${unchecksummed.join(", ")}`);

// (b) packaged manifest matches the repo manifest, modulo the target rewrite
if (byName.has("manifest.json")) {
  let pkgManifest;
  try {
    pkgManifest = JSON.parse(entryBytes(buf, byName.get("manifest.json")).toString("utf8"));
  } catch {
    fail("packaged manifest.json is not valid JSON");
  }
  const repoManifest = JSON.parse(readFileSync(join(repoRoot, "manifest.json"), "utf8"));
  const repoExeBase = (repoManifest.entrypoints?.backend?.executable ?? "").split("/").pop() ?? "";
  delete pkgManifest.entrypoints?.backend?.executable;
  delete repoManifest.entrypoints?.backend?.executable;
  const restEqual = JSON.stringify(pkgManifest) === JSON.stringify(repoManifest);
  check(restEqual, "manifest matches the repo manifest outside the backend executable", "packaged manifest differs from the repo manifest beyond the backend executable rewrite");
  const stagedBinaryBase = binEntries[0].name.split("/").pop().replace(/\.exe$/, "");
  check(stagedBinaryBase === repoExeBase, `packaged executable points at the staged binary (bin/${repoExeBase})`, `packaged executable rewrite (${repoExeBase}) does not match the staged binary (${stagedBinaryBase})`);
}

if (findings.length > 0) {
  console.error(`\nverdict: INVALID (${findings.length} finding${findings.length === 1 ? "" : "s"})`);
  process.exit(1);
}
console.log("\nverdict: VALID");
