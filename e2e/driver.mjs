#!/usr/bin/env node
// Sidecar protocol v1 driver for E2E scenarios (docs/E2E_M1.md). Speaks the
// framed stdio protocol straight to the compiled sidecar, playing the DBX
// host role: plugin/initialize handshake, host->plugin JSON-RPC requests, and
// host/requestUserInput answers with a configurable policy.
//
// Wire contract (third_party/dbx-plugin-sdk/src/lib.rs):
//   frame    = kind:u8 (0=JSON, 1=BINARY) + length:u32 BE + payload
//   request  = {jsonrpc:"2.0", id:<number>, method, params}   (host -> plugin)
//   response = {jsonrpc:"2.0", id:<number>, result | error}   (plugin -> host)
//   callback = {jsonrpc:"2.0", id:"plugin-N", method, params} (plugin -> host;
//              the host must answer with the same string id)
//
// Usage (one scenario is one command):
//   node e2e/driver.mjs s1  --data-dir <dir> --password-file <file> [options]
//   node e2e/driver.mjs s2  --data-dir <dir> --key-file <file> [options]
//   node e2e/driver.mjs s3a --data-dir <dir> --password-file <file>
//   node e2e/driver.mjs s3b --data-dir <dir> --password-file <file>
//   node e2e/driver.mjs s4  --data-dir <dir> --password-file <file>
//
// Shared options: --host (default 127.0.0.1), --port (default 2222),
// --username (default tester), --connection-id (default e2e-<scenario>),
// --sidecar (default backend/target/debug/dbx-plugin-dbx-remote-workspace.exe),
// --prompt accept|reject (host-key dialog policy, default accept),
// --request-timeout-ms (default 90000).
//
// Secrets (password file, key file) are read from disk, pushed into the
// lifecycle payload, and never printed: every logged payload passes through
// redact(). Exit code 0 = scenario passed, 1 = failed.

import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SIDECAR = path.join(
  REPO_ROOT,
  "backend",
  "target",
  "debug",
  "dbx-plugin-dbx-remote-workspace.exe",
);

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------

const SECRET_KEYS = /password|passphrase|key_content/i;

/** Deep-copies a value replacing every credential field with "<redacted>". */
function redact(value, key = "") {
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [name, item] of Object.entries(value)) {
      out[name] = SECRET_KEYS.test(name) && typeof item !== "object" ? "<redacted>" : redact(item, name);
    }
    return out;
  }
  return value;
}

class Logger {
  constructor(scenario) {
    this.scenario = scenario;
    this.lines = [];
  }

  log(message) {
    const line = `[${this.scenario}] ${message}`;
    this.lines.push(line);
    console.log(line);
  }

  /** One evidence line per step, prefixed with the elapsed ms. */
  step(message, startedAt) {
    const elapsed = startedAt === undefined ? "" : ` (${Date.now() - startedAt}ms)`;
    this.log(`${message}${elapsed}`);
  }

  dump(payload) {
    return JSON.stringify(redact(payload));
  }
}

// ---------------------------------------------------------------------------
// sidecar driver
// ---------------------------------------------------------------------------

class SidecarDriver {
  /**
   * @param {object} options
   * @param {string} options.sidecarPath executable to spawn
   * @param {string} options.dataDir value for DBX_PLUGIN_DATA_DIR
   * @param {"accept" | "reject"} options.promptPolicy host-key dialog policy
   * @param {number} options.requestTimeoutMs per-request timeout
   * @param {Logger} options.logger
   */
  constructor({ sidecarPath, dataDir, promptPolicy, requestTimeoutMs, logger }) {
    this.logger = logger;
    this.requestTimeoutMs = requestTimeoutMs;
    this.promptPolicy = promptPolicy;
    // Every host/requestUserInput the plugin raised, in order, with the
    // SHA-256 fingerprint extracted from the prompt text when present.
    this.prompts = [];
    this.events = [];
    this.nextRequestId = 1;
    this.pending = new Map(); // numeric id -> {resolve, reject, method}
    this.callbacks = new Map(); // string id -> answer ("accept" handled inline)
    this.buffer = Buffer.alloc(0);
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });

    this.child = spawn(sidecarPath, [], {
      env: { ...process.env, DBX_PLUGIN_DATA_DIR: dataDir },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
        this.logger.log(`sidecar stderr: ${line}`);
      }
    });
    this.child.on("exit", (code, signal) => {
      this.resolveExit({ code, signal });
      for (const [id, entry] of this.pending) {
        entry.reject(new Error(`sidecar exited (code=${code} signal=${signal}) while '${entry.method}' was in flight`));
        this.pending.delete(id);
      }
    });
  }

  /** Writes one JSON frame; kind 0 per the framed transport. */
  send(value) {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const header = Buffer.alloc(5);
    header.writeUInt8(0, 0);
    header.writeUInt32BE(payload.length, 1);
    return new Promise((resolve, reject) => {
      this.child.stdin.write(Buffer.concat([header, payload]), (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 5) return;
      const kind = this.buffer.readUInt8(0);
      const length = this.buffer.readUInt32BE(1);
      if (this.buffer.length < 5 + length) return;
      const payload = this.buffer.subarray(5, 5 + length);
      this.buffer = this.buffer.subarray(5 + length);
      if (kind !== 0) {
        this.logger.log(`<- binary frame kind=${kind} length=${length} (not expected in M1)`);
        continue;
      }
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch (error) {
        this.logger.log(`<- undecodable JSON frame: ${error.message}`);
        continue;
      }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    // Plugin -> host callback (string id): must be answered with that id.
    if (typeof message.id === "string" && message.method) {
      this.answerCallback(message);
      return;
    }
    // Response to one of our numeric-id requests.
    if (typeof message.id === "number" && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        entry.reject(Object.assign(new Error(message.error.message ?? JSON.stringify(message.error)), {
          code: message.error.code,
          rpcError: message.error,
        }));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    // Event (no id): recorded as evidence; M1 expects none.
    if (message.method && message.id === undefined) {
      this.events.push(message);
      this.logger.log(`<- event ${message.method} ${this.logger.dump(message.params ?? {})}`);
      return;
    }
    this.logger.log(`<- unrouteable message ${this.logger.dump(message)}`);
  }

  /** Answers host/requestUserInput per the configured policy. */
  answerCallback(message) {
    if (message.method !== "host/requestUserInput") {
      this.logger.log(`<- callback ${message.method}: replying method-not-found`);
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      }).catch(() => {});
      return;
    }
    const params = message.params ?? {};
    const fingerprint = /SHA-256 fingerprint: (\S+)/.exec(params.prompt ?? "")?.[1] ?? null;
    const record = { title: params.title ?? null, fingerprint, prompt: params.prompt ?? "" };
    this.prompts.push(record);
    this.logger.step(
      `prompt host/requestUserInput title="${record.title}" fingerprint=${record.fingerprint ?? "<none>"}`,
    );
    const accept = this.promptPolicy === "accept";
    const result = accept
      ? { action: "submit", value: "trust" }
      : { action: "cancel" };
    this.logger.log(`   answer: ${JSON.stringify(result)} (policy ${this.promptPolicy})`);
    this.send({ jsonrpc: "2.0", id: message.id, result }).catch(() => {});
  }

  /** Sends one host->plugin request and awaits the matching response. */
  request(method, params = {}) {
    const id = this.nextRequestId++;
    const startedAt = Date.now();
    this.logger.log(`-> ${id} ${method} ${this.logger.dump(params)}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`timeout after ${this.requestTimeoutMs}ms waiting for '${method}'`);
        this.logger.step(`<- ${id} ${method} TIMEOUT ${error.message}`, startedAt);
        reject(error);
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        method,
        resolve: (result) => {
          clearTimeout(timer);
          this.logger.step(`<- ${id} ${method} ok ${this.logger.dump(result)}`, startedAt);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.logger.step(`<- ${id} ${method} ERROR ${error.message}`, startedAt);
          reject(error);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        this.pending.delete(id);
        clearTimeout(timer);
        this.logger.step(`<- ${id} ${method} SEND-ERROR ${error.message}`, startedAt);
        reject(error);
      });
    });
  }

  /** Handshake: the driver advertises Host API 1.1 with the user-input dialog. */
  async initialize() {
    const result = await this.request("plugin/initialize", {
      host: {
        protocolVersions: [1],
        hostApiVersion: "1.1.0",
        features: ["host.requestUserInput"],
      },
    });
    this.logger.log(`   plugin identity: ${result?.plugin?.id} v${result?.plugin?.version}, protocol ${result?.protocolVersion}`);
    return result;
  }

  async close() {
    if (this.child.exitCode !== null) return this.exitPromise;
    this.child.stdin.end();
    const exited = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await exited;
    return this.exitPromise;
  }
}

// ---------------------------------------------------------------------------
// lifecycle payload builders
// ---------------------------------------------------------------------------

function lifecycleParams(options, secrets) {
  return {
    connection: {
      id: options.connectionId,
      name: `e2e ${options.scenario}`,
      host: options.host,
      port: options.port,
      username: options.username,
      external_config: {
        auth_method: options.auth,
        strict_host_key_checking: true,
        connect_timeout_secs: 15,
      },
      connection_secrets: secrets,
    },
  };
}

function assert(condition, message, evidence = "") {
  if (!condition) {
    throw new Error(`assert failed: ${message}${evidence ? ` — ${evidence}` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

const scenarios = {
  /** S1: password auth end to end. */
  async s1(driver, options, log) {
    const params = lifecycleParams(options, { password: options.password });
    const test = await driver.request("connection/test", params);
    assert(test?.success === true, "connection/test must succeed", log.dump(test));
    const connect = await driver.request("connection/connect", params);
    assert(connect?.success === true, "connection/connect must succeed", log.dump(connect));
    const row = await driver.request("ssh/connect", { connectionId: options.connectionId });
    assert(row?.state === "connected", "ssh/connect must report connected", log.dump(row));
    const status = await driver.request("ssh/status", { connectionId: options.connectionId });
    assert(
      status?.sessions?.[0]?.state === "connected",
      "ssh/status must report connected",
      log.dump(status),
    );
    return "test sukses; status connected";
  },

  /** S2: private-key auth end to end. */
  async s2(driver, options, log) {
    const params = lifecycleParams(options, {
      key_content: options.keyContent,
      passphrase: "",
    });
    const test = await driver.request("connection/test", params);
    assert(test?.success === true, "connection/test must succeed", log.dump(test));
    const connect = await driver.request("connection/connect", params);
    assert(connect?.success === true, "connection/connect must succeed", log.dump(connect));
    const row = await driver.request("ssh/connect", { connectionId: options.connectionId });
    assert(row?.state === "connected", "ssh/connect must report connected", log.dump(row));
    const status = await driver.request("ssh/status", { connectionId: options.connectionId });
    assert(
      status?.sessions?.[0]?.state === "connected",
      "ssh/status must report connected",
      log.dump(status),
    );
    return "test sukses; status connected (private key)";
  },

  /** S3a: unknown host key prompts exactly once, then TOFU learns it. */
  async s3a(driver, options, log) {
    const params = lifecycleParams(options, { password: options.password });
    const connect = await driver.request("connection/connect", params);
    assert(connect?.success === true, "connection/connect must succeed", log.dump(connect));

    const first = await driver.request("ssh/connect", { connectionId: options.connectionId });
    assert(first?.state === "connected", "first ssh/connect must report connected", log.dump(first));
    assert(driver.prompts.length === 1, `exactly one host-key prompt expected, saw ${driver.prompts.length}`);
    const prompt = driver.prompts[0];
    assert(prompt.fingerprint, "the prompt must carry the server fingerprint", prompt.prompt);
    log.log(`   evidence: fingerprint offered once: ${prompt.fingerprint}`);

    await driver.request("ssh/disconnect", { connectionId: options.connectionId });

    const second = await driver.request("ssh/connect", { connectionId: options.connectionId });
    assert(second?.state === "connected", "second ssh/connect must report connected", log.dump(second));
    assert(
      driver.prompts.length === 1,
      `TOFU learned the key: no second prompt expected, saw ${driver.prompts.length}`,
    );
    const knownHosts = path.join(options.dataDir, "known_hosts");
    assert(existsSync(knownHosts), "known_hosts must exist after acceptance", knownHosts);
    return "prompt fingerprint muncul sekali, lalu connected; koneksi kedua tanpa prompt (TOFU)";
  },

  /** S3b: regenerated server key against the S3a data dir must be rejected, no prompt. */
  async s3b(driver, options, log) {
    const params = lifecycleParams(options, { password: options.password });
    const connect = await driver.request("connection/connect", params);
    assert(connect?.success === true, "connection/connect must succeed", log.dump(connect));

    let dialError = null;
    try {
      await driver.request("ssh/connect", { connectionId: options.connectionId });
    } catch (error) {
      dialError = error;
    }
    assert(dialError, "ssh/connect must be rejected after the server key changed");
    const message = dialError.message;
    assert(
      /changed/i.test(message),
      "the rejection must name the changed key",
      message,
    );
    assert(
      /man-in-the-middle/i.test(message),
      "the MITM warning must reach the caller",
      message,
    );
    assert(
      driver.prompts.length === 0,
      `a changed key is never promptable: saw ${driver.prompts.length} prompt(s)`,
    );
    const status = await driver.request("ssh/status", { connectionId: options.connectionId });
    const row = status?.sessions?.[0];
    assert(row?.state === "failed", "ssh/status must report failed", log.dump(status));
    assert(
      typeof row?.error === "string" && row.error.length > 0,
      "the failed row must carry its reason",
      log.dump(row),
    );
    return `ditolak tanpa prompt: ${row.error}`;
  },

  /** S4: wrong password must fail with an auth message, not a crash. */
  async s4(driver, options, log) {
    const params = lifecycleParams(options, { password: options.wrongPassword });
    const connect = await driver.request("connection/connect", params);
    assert(connect?.success === true, "connection/connect must store the profile", log.dump(connect));

    let dialError = null;
    try {
      await driver.request("ssh/connect", { connectionId: options.connectionId });
    } catch (error) {
      dialError = error;
    }
    assert(dialError, "ssh/connect must fail with a wrong password");
    assert(
      /reject/i.test(dialError.message),
      "the failure must be an auth rejection",
      dialError.message,
    );
    const status = await driver.request("ssh/status", { connectionId: options.connectionId });
    const row = status?.sessions?.[0];
    assert(row?.state === "failed", "ssh/status must report failed", log.dump(status));
    // The sidecar must still be alive and answering.
    const ping = await driver.request("ping", { probe: "alive" });
    assert(ping?.echo?.probe === "alive", "sidecar must survive a failed auth", log.dump(ping));
    return `failed dengan pesan auth: ${row.error}`;
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    scenario: argv[0],
    host: "127.0.0.1",
    port: 2222,
    username: "tester",
    auth: "password",
    connectionId: `e2e-${argv[0]}`,
    sidecarPath: process.env.E2E_SIDECAR ?? DEFAULT_SIDECAR,
    promptPolicy: "accept",
    requestTimeoutMs: 90_000,
    dataDir: null,
    passwordFile: null,
    keyFile: null,
    wrongPassword: "e2e-deliberately-wrong-password",
  };
  const rest = argv.slice(1);
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    switch (flag) {
      case "--data-dir": options.dataDir = value; break;
      case "--host": options.host = value; break;
      case "--port": options.port = Number(value); break;
      case "--username": options.username = value; break;
      case "--connection-id": options.connectionId = value; break;
      case "--sidecar": options.sidecarPath = value; break;
      case "--password-file": options.passwordFile = value; break;
      case "--key-file": options.keyFile = value; break;
      case "--wrong-password": options.wrongPassword = value; break;
      case "--prompt": options.promptPolicy = value; break;
      case "--request-timeout-ms": options.requestTimeoutMs = Number(value); break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  return options;
}

async function main() {
  const [node, , ...argv] = process.argv;
  void node;
  if (argv.length === 0 || !scenarios[argv[0]]) {
    console.error(`usage: node e2e/driver.mjs <${Object.keys(scenarios).join("|")}> [options]`);
    console.error("options: --data-dir DIR (required) --password-file FILE --key-file FILE");
    console.error("         --host H --port N --username U --connection-id ID --sidecar EXE");
    console.error("         --prompt accept|reject --request-timeout-ms N");
    process.exit(2);
  }
  const options = parseArgs(argv);
  const log = new Logger(options.scenario);
  if (!options.dataDir) throw new Error("--data-dir is required (fresh per scenario, reused for s3b)");
  if (!existsSync(options.sidecarPath)) throw new Error(`sidecar not found: ${options.sidecarPath} (cargo build first)`);
  if (options.passwordFile) {
    options.password = readFileSync(options.passwordFile, "utf8").replace(/\r?\n$/, "");
  }
  if (options.keyFile) {
    options.keyContent = readFileSync(options.keyFile, "utf8");
    options.auth = "key";
  }
  if (options.passwordFile === null && options.keyFile === null && options.scenario !== "s3b") {
    throw new Error("one of --password-file / --key-file is required");
  }
  if (options.passwordFile === null && options.keyFile === null) {
    // s3b dials with the same password as s3a; the file is the clean way to
    // pass it without echoing the secret into shell history.
    throw new Error("s3b also dials: pass --password-file too");
  }

  const driver = new SidecarDriver({
    sidecarPath: options.sidecarPath,
    dataDir: options.dataDir,
    promptPolicy: options.promptPolicy,
    requestTimeoutMs: options.requestTimeoutMs,
    logger: log,
  });

  let verdict;
  try {
    await driver.initialize();
    const summary = await scenarios[options.scenario](driver, options, log);
    log.log(`RESULT ${options.scenario} PASS — ${summary}`);
    verdict = 0;
  } catch (error) {
    log.log(`RESULT ${options.scenario} FAIL — ${error.message}`);
    verdict = 1;
  } finally {
    await driver.close();
  }
  process.exit(verdict);
}

main().catch((error) => {
  console.error(`driver error: ${error.message}`);
  process.exit(1);
});
