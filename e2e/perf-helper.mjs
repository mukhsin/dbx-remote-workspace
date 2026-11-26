// perf-helper.mjs — S33 (docs/E2E_M5.md) measurement aids; no scenario logic.
//
//   ts:      stdin line timestamper; prefix each line with epoch ms and
//            elapsed ms so phase windows can be cut from a driver run:
//              node e2e/driver.mjs s6 ... | node e2e/perf-helper.mjs ts > run.log
//   logopen: minimal logs lane composition against a live sidecar + SSH
//            container. Times logs/open, the first bounded logs/read page
//            (256 KiB, NFR-2.2 inline read default), and the first UI-shaped
//            logs/search page (pageSize 100, LOG_SETTINGS_DEFAULTS). RPC
//            round trips only; the UI is not driven. Prints base64 body
//            shapes, never sample bytes.
//
// Usage:
//   node e2e/perf-helper.mjs ts
//   node e2e/perf-helper.mjs logopen --data-dir DIR --password-file FILE
//        [--username e2e] [--file /tmp/e2e-m4/hostlogic.log]
//        [--request-timeout-ms 90000] [--page-size 100]

import { createInterface } from "node:readline";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarDriver, connectSftp, logsOpen, redact } from "./driver.mjs";

const DEFAULT_SIDECAR = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "backend", "target", "debug", "dbx-plugin-dbx-remote-workspace.exe",
);

function ts() {
  const startedAt = Date.now();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    process.stdout.write(`${Date.now()} +${Date.now() - startedAt}ms ${line}\n`);
  });
  rl.on("close", () => process.exit(0));
}

function parseFlags(argv) {
  const options = {
    file: "/tmp/e2e-m4/hostlogic.log",
    requestTimeoutMs: 90_000,
    pageSize: 100,
    username: "e2e",
    dataDir: null,
    passwordFile: null,
  };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    switch (flag) {
      case "--data-dir": options.dataDir = value; break;
      case "--password-file": options.passwordFile = value; break;
      case "--username": options.username = value; break;
      case "--file": options.file = value; break;
      case "--request-timeout-ms": options.requestTimeoutMs = Number(value); break;
      case "--page-size": options.pageSize = Number(value); break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  return options;
}

/** The logger surface SidecarDriver needs; dump redacts like Logger.dump. */
function makeLogger(scenario) {
  return {
    log: (message) => console.log(`[${scenario}] ${message}`),
    step: (message, startedAt) =>
      console.log(`[${scenario}] ${message}${startedAt === undefined ? "" : ` (${Date.now() - startedAt}ms)`}`),
    dump: (payload) => {
      const text = JSON.stringify(redact(payload));
      return text.length > 2000 ? `${text.slice(0, 2000)} ...<truncated, ${text.length} chars>` : text;
    },
  };
}

async function logopen(argv) {
  const options = parseFlags(argv);
  if (!options.dataDir) throw new Error("--data-dir is required");
  if (!options.passwordFile) throw new Error("--password-file is required");
  if (!existsSync(options.passwordFile)) throw new Error(`--password-file not found: ${options.passwordFile}`);
  const password = readFileSync(options.passwordFile, "utf8").replace(/\r?\n$/, "");
  const scenario = "logopen";
  const log = makeLogger(scenario);
  const driver = new SidecarDriver({
    sidecarPath: process.env.E2E_SIDECAR ?? DEFAULT_SIDECAR,
    dataDir: options.dataDir,
    promptPolicy: "accept",
    requestTimeoutMs: options.requestTimeoutMs,
    logger: log,
  });
  let verdict = 1;
  try {
    await driver.initialize();
    const driverOptions = {
      scenario,
      connectionId: `e2e-${scenario}`,
      host: "127.0.0.1",
      port: 2222,
      username: options.username,
      auth: "password",
      password,
    };
    await connectSftp(driver, driverOptions, log);

    const openStartedAt = Date.now();
    const open = await logsOpen(driver, driverOptions.connectionId, options.file);
    const openMs = Date.now() - openStartedAt;

    const readStartedAt = Date.now();
    const page = await driver.request("logs/read", { connectionId: driverOptions.connectionId, file: options.file, offset: 0, maxBytes: 256 * 1024 });
    const readMs = Date.now() - readStartedAt;
    const pageBytes = page?.dataBase64 ? Buffer.from(page.dataBase64, "base64").length : 0;

    const searchStartedAt = Date.now();
    const search = await driver.request("logs/search", {
      connectionId: driverOptions.connectionId, file: options.file,
      page: 1, pageSize: options.pageSize, sort: "asc",
    });
    const searchMs = Date.now() - searchStartedAt;

    log.log(`   evidence: file=${options.file}`);
    log.log(`   evidence: open round trip ${openMs}ms parser=${open?.parser} entries=${open?.entries} continuationLines=${open?.continuationLines} fileSize=${open?.fileSize}`);
    log.log(`   evidence: first logs/read page (maxBytes=262144) ${readMs}ms bytes=${pageBytes} nextOffset=${page?.nextOffset} truncated=${page?.truncated} fileSize=${page?.fileSize}`);
    log.log(`   evidence: first logs/search page (pageSize=${options.pageSize}, UI default shape) ${searchMs}ms total=${search?.total} parser=${search?.parser} entries=${search?.entries?.length}`);
    log.log(`RESULT ${scenario} PASS — open ${openMs}ms, first read ${readMs}ms, first search ${searchMs}ms`);
    verdict = 0;
  } catch (error) {
    log.log(`RESULT ${scenario} FAIL — ${error.message}`);
  } finally {
    await driver.close();
  }
  process.exit(verdict);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "ts") ts();
else if (mode === "logopen") await logopen(rest);
else {
  console.error("usage: node e2e/perf-helper.mjs ts | logopen --data-dir DIR --password-file FILE [--file F] [--username U] [--request-timeout-ms N] [--page-size N]");
  process.exit(2);
}
