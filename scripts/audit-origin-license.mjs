#!/usr/bin/env node
// Audits copied-code origin headers and license obligations per docs/AUDIT.md
// correction 6. Exit 0 clean, 1 with findings. Deterministic output.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

// Scan roots follow the M5 U6 tree move: ui/src -> frontend/src, and the
// vendored SDK moved under third_party/plugins/sdk/rust.
const SCAN_ROOTS = [
  "backend/src",
  "frontend/src",
  "shared",
  "third_party/plugins/sdk/rust/dbx-plugin-sdk/src",
];
const SKIP_DIRS = new Set(["test", "tests", "fixtures", "__tests__", "node_modules"]);
const HEADER_LINES = 15;

// dbx-plugin-sdk matches last on purpose: ssh/logviewer attribution comments
// legitimately cite the SDK path as part of the upstream file location.
const SOURCES = [
  {
    name: "dbx-plugin-ssh",
    marker: /jinpy666\/dbx-plugin-ssh/i,
    license: [/MIT/, /Copyright \(c\) 2026 jinpy\.he/],
    licenseLabel: "MIT + Copyright (c) 2026 jinpy.he",
  },
  {
    name: "dbx-logviewer",
    marker: /yxlongery\/dbx-logviewer/i,
    license: [/Apache(?:-2\.0| License)/],
    licenseLabel: "Apache-2.0",
  },
  {
    name: "dbx-plugin-sdk",
    marker: /dbx-plugin-sdk/i,
    license: [/Apache(?:-2\.0| License)/],
    licenseLabel: "Apache-2.0",
  },
];

const rel = (p) => relative(ROOT, p).split(sep).join("/");

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name));
    } else if (entry.isFile()) {
      yield join(dir, entry.name);
    }
  }
}

function classify(headText) {
  const matches = SOURCES.filter((s) => s.marker.test(headText));
  const primary = matches.filter((s) => s.name !== "dbx-plugin-sdk");
  if (primary.length > 1) return { source: null, ambiguous: primary };
  if (primary.length === 1) return { source: primary[0], ambiguous: null };
  if (matches.length === 1) return { source: matches[0], ambiguous: null };
  return { source: null, ambiguous: null };
}

const findings = [];
const checks = [];
const counts = new Map(SOURCES.map((s) => [s.name, 0]));
let unmarked = 0;
let scanned = 0;

for (const root of SCAN_ROOTS) {
  const absRoot = join(ROOT, root);
  if (!existsSync(absRoot)) {
    findings.push({ file: root, detail: "scan root missing" });
    continue;
  }
  for (const file of [...walk(absRoot)].sort()) {
    scanned++;
    const content = readFileSync(file, "utf8");
    const head = content.split(/\r?\n/).slice(0, HEADER_LINES).join("\n");
    const { source, ambiguous } = classify(head);
    // License predicates match unwrapped comment text: headers wrap the
    // copyright line across lines ("Copyright\n// (c) 2026 jinpy.he").
    const flat = content.replace(/\r?\n\/\/\s*/g, " ").replace(/\r?\n\s*\*\s?/g, " ");
    if (ambiguous) {
      findings.push({ file: rel(file), detail: `ambiguous origin markers: ${ambiguous.map((s) => s.name).join(" and ")}` });
      continue;
    }
    if (!source) {
      unmarked++;
      continue;
    }
    counts.set(source.name, counts.get(source.name) + 1);
    for (let i = 0; i < source.license.length; i++) {
      if (!source.license[i].test(flat)) {
        findings.push({ file: rel(file), detail: `${source.name} origin but missing ${source.licenseLabel}` });
        break;
      }
    }
  }
}

function check(id, pass, passDetail, failDetail) {
  checks.push({ id, pass, detail: pass ? passDetail : failDetail });
}

const sdkDir = join(ROOT, "third_party/plugins/sdk/rust/dbx-plugin-sdk");
const sdkLicensePath = join(sdkDir, "LICENSE");
if (existsSync(sdkLicensePath)) {
  const body = readFileSync(sdkLicensePath, "utf8").replace(/^\uFEFF/, "").trimStart();
  const isFullApache =
    body.startsWith("Apache License") &&
    body.includes("Version 2.0, January 2004") &&
    body.includes("APPENDIX");
  check("c1", isFullApache, "third_party/dbx-plugin-sdk/LICENSE is the full Apache-2.0 text", "third_party/dbx-plugin-sdk/LICENSE is not the full Apache-2.0 text");
} else {
  check("c1", false, "", "third_party/dbx-plugin-sdk/LICENSE missing");
}

const sdkCargoPath = join(sdkDir, "Cargo.toml");
check(
  "c2",
  existsSync(sdkCargoPath) && /^license\s*=\s*"Apache-2\.0"\s*$/m.test(readFileSync(sdkCargoPath, "utf8")),
  'third_party/dbx-plugin-sdk/Cargo.toml declares license = "Apache-2.0"',
  'third_party/dbx-plugin-sdk/Cargo.toml does not declare license = "Apache-2.0"',
);

const noticesPath = join(ROOT, "THIRD_PARTY_NOTICES");
if (existsSync(noticesPath)) {
  const notices = readFileSync(noticesPath, "utf8");
  const covered =
    notices.includes("dbx-plugin-sdk") &&
    /Apache-2\.0/.test(notices) &&
    notices.includes("dbx-plugin-ssh") &&
    /MIT/.test(notices) &&
    /Copyright \(c\) 2026 jinpy\.he/.test(notices) &&
    notices.includes("dbx-logviewer");
  check("d1", covered, "THIRD_PARTY_NOTICES covers all three upstream sources", "THIRD_PARTY_NOTICES does not cover dbx-plugin-sdk (Apache-2.0), dbx-plugin-ssh (MIT, Copyright (c) 2026 jinpy.he), and dbx-logviewer (Apache-2.0)");
  const hasNoNoticeStatement = notices
    .split(/\r?\n/)
    .some((line) => /NOTICE/.test(line) && /neither|does not ship|no upstream/i.test(line));
  check("d2", hasNoNoticeStatement, "THIRD_PARTY_NOTICES records that neither upstream repo ships a NOTICE file", "THIRD_PARTY_NOTICES lacks a statement that neither upstream repo ships a NOTICE file");
} else {
  check("d1", false, "", "THIRD_PARTY_NOTICES missing at repo root");
  check("d2", false, "", "THIRD_PARTY_NOTICES missing at repo root");
}

let publisher = null;
try {
  publisher = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8")).publisher;
} catch {}
const licensePath = join(ROOT, "LICENSE");
let licenseOk = false;
let licenseFailDetail = "LICENSE missing at repo root";
if (publisher == null) {
  licenseFailDetail = "manifest.json publisher unreadable";
} else if (existsSync(licensePath)) {
  const text = readFileSync(licensePath, "utf8");
  licenseOk =
    text.trimStart().startsWith("MIT License") &&
    text.includes("Permission is hereby granted, free of charge") &&
    text.includes(`Copyright (c) 2026 ${publisher}`);
  if (!licenseOk) licenseFailDetail = `LICENSE is not the MIT template with "Copyright (c) 2026 ${publisher}"`;
}
check("e1", licenseOk, `LICENSE is the MIT template for publisher ${publisher}`, licenseFailDetail);

const vendorPaths = [
  "backend/vendor",
  "frontend/vendor",
  "third_party/plugins/sdk/rust/dbx-plugin-sdk/vendor",
];
check("f1", vendorPaths.every((p) => !existsSync(join(ROOT, p))), "no upstream vendor/ trees were copied", `vendor/ tree present: ${vendorPaths.filter((p) => existsSync(join(ROOT, p))).join(", ")}`);

check("a", findings.length === 0, `per-file origin headers match license obligations`, "per-file origin/license mismatches (see above)");

const sourceSummary = SOURCES.map((s) => `${s.name} (${s.licenseLabel}): ${counts.get(s.name)} files`).join(", ");
const lines = [
  "origin/license audit",
  `scanned roots: ${SCAN_ROOTS.join(", ")} (${scanned} files)`,
  `header-bearing files: ${sourceSummary}`,
  `unmarked files (original code): ${unmarked}`,
  "",
];
for (const { id, pass, detail } of checks) lines.push(`${pass ? "PASS" : "FAIL"} ${id} ${detail}`);
for (const { file, detail } of findings) lines.push(`FAIL a ${file}: ${detail}`);
lines.push("");
lines.push(findings.length === 0 && checks.every((c) => c.pass) ? "clean: 0 findings" : `failed: ${findings.length} findings, ${checks.filter((c) => !c.pass).length} failed checks`);
console.log(lines.join("\n"));
process.exitCode = findings.length === 0 && checks.every((c) => c.pass) ? 0 : 1;
