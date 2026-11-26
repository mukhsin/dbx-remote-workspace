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
// M2 SFTP scenarios (docs/E2E_M2.md; remote work dir /tmp/e2e-m2/<id>):
//   node e2e/driver.mjs s5  --data-dir <dir> --password-file <file>
//   node e2e/driver.mjs s6  ... --bytes 1048576   (upload+download round-trip)
//   node e2e/driver.mjs s7  ... --bytes 16777216  (16 MiB, non-blocking finish)
//   node e2e/driver.mjs s8  ... --bytes 16777216  (cancel mid-push)
//   node e2e/driver.mjs s9  ...                   (rename/delete + negatives)
//   node e2e/driver.mjs s10 ... --bytes 2097152   (inline write cap policy)
//   node e2e/driver.mjs s11 ...                   (latin-1 byte lane: raw
//                                                  non-UTF-8 name lists escaped
//                                                  with lossy, ops target it;
//                                                  needs podman + openssh-e2e)
//
// Shared options: --host (default 127.0.0.1), --port (default 2222),
// --username (default tester; the M2 container user is e2e),
// --connection-id (default e2e-<scenario>),
// --sidecar (default backend/target/debug/dbx-plugin-dbx-remote-workspace.exe),
// --prompt accept|reject (host-key dialog policy, default accept),
// --request-timeout-ms (default 90000).
// M2 transfer options: --upload-file <path> (existing local fixture) or
// --bytes <n> (generate a random fixture), --remote-path (default
// /tmp/e2e-m2/<scenario>/fixture.bin), --download-to <path> (kept only for
// command symmetry; bytes are hashed in memory), --chunk-size <n> (send
// clamp; the negotiated cap always wins).
//
// Secrets (password file, key file) are read from disk, pushed into the
// lifecycle payload, and never printed: every logged payload passes through
// redact(). Exit code 0 = scenario passed, 1 = failed.

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { open, readFile, writeFile, rm, mkdir, stat } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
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
    const text = JSON.stringify(redact(payload));
    // An inline `sftp/write` payload is megabytes of base64; evidence needs
    // the shape, not the body. Everything M1 logs stays well under the cap.
    if (text.length > 2000) {
      return `${text.slice(0, 2000)} ...<truncated, ${text.length} chars>`;
    }
    return text;
  }
}

/** FIFO inbox: buffered values win over waiters, waiters time out. */
class Inbox {
  constructor() {
    this.queue = [];
    this.waiters = [];
  }

  push(value) {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.queue.push(value);
  }

  take(timeoutMs) {
    const buffered = this.queue.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const entry = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        const slot = this.waiters.indexOf(entry);
        if (slot >= 0) this.waiters.splice(slot, 1);
        reject(new Error(`inbox timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }

  drain() {
    return this.queue.splice(0);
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
    this.progress = []; // every sftp/transfer/progress event, with receivedAt
    this.inboxes = new Map(); // "ack:<taskId>" / "download:<channel>" -> Inbox
    this.maxChunkBytes = null; // --chunk-size send clamp; the negotiated cap wins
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
    return this.writeFrame(header, payload);
  }

  /** Writes one binary frame; payload = u16 BE channel-len + channel + data. */
  sendBinary(channel, data) {
    const channelBytes = Buffer.from(channel, "utf8");
    if (channelBytes.length > 0xffff) throw new Error(`binary channel name too long: ${channel}`);
    const payload = Buffer.alloc(2 + channelBytes.length + data.length);
    payload.writeUInt16BE(channelBytes.length, 0);
    channelBytes.copy(payload, 2);
    data.copy(payload, 2 + channelBytes.length);
    const header = Buffer.alloc(5);
    header.writeUInt8(1, 0);
    header.writeUInt32BE(payload.length, 1);
    return this.writeFrame(header, payload);
  }

  writeFrame(header, payload) {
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
      if (kind === 1) {
        this.onBinary(payload);
        continue;
      }
      if (kind !== 0) {
        this.logger.log(`<- binary frame kind=${kind} length=${length} (unknown kind)`);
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

  /** Routes an inbound binary frame: the payload is u16 BE channel-len + channel + data. */
  onBinary(payload) {
    const channelLength = payload.readUInt16BE(0);
    const channel = payload.subarray(2, 2 + channelLength).toString("utf8");
    const data = payload.subarray(2 + channelLength);
    if (channel.startsWith("sftp/download/")) {
      // Download chunk layout: [offset u64 BE | data].
      const frame = {
        channel,
        offset: Number(data.readBigUInt64BE(0)),
        data: data.subarray(8),
      };
      this.inbox(`download:${channel}`).push(frame);
      this.logger.log(`<- binary ${channel} offset=${frame.offset} bytes=${frame.data.length}`);
      return;
    }
    this.logger.log(`<- binary frame ${channel} bytes=${data.length} (unrouted)`);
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
    // Event (no id): recorded as evidence; acks and transfer progress are
    // dispatched to the M2 transfer lanes.
    if (message.method && message.id === undefined) {
      const receivedAt = Date.now();
      this.events.push({ ...message, receivedAt });
      if (message.method === "sftp/upload/ack") {
        this.inbox(`ack:${message.params?.taskId}`).push(message.params ?? {});
      }
      if (message.method === "sftp/transfer/progress") {
        this.progress.push({ ...(message.params ?? {}), receivedAt });
      }
      this.logger.log(`<- event ${message.method} ${this.logger.dump(message.params ?? {})}`);
      return;
    }
    this.logger.log(`<- unrouteable message ${this.logger.dump(message)}`);
  }

  inbox(key) {
    let box = this.inboxes.get(key);
    if (!box) {
      box = new Inbox();
      this.inboxes.set(key, box);
    }
    return box;
  }

  /** Every progress event recorded for one task, in arrival order. */
  progressFor(taskId) {
    return this.progress.filter((event) => event.taskId === taskId);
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

  // -------------------------------------------------------------------------
  // M2 transfer lanes (docs/E2E_M2.md langkah 1)
  // -------------------------------------------------------------------------

  /**
   * Push-loop upload: `sftp/upload/start` -> binary frames `[offset | chunk]`
   * on `sftp/upload/<taskId>` with one ack awaited per chunk (status-poll
   * fallback when an ack is lost) -> `finish`, which returns before the
   * remote push -> completion watchdog. Every send is capped at the
   * negotiated chunk size (+8 offset bytes) and every ack is checked for
   * offset continuity. `afterFinish(taskId)` runs between the finish
   * response and the watchdog (S8's mid-push cancel).
   */
  async uploadFile({ connectionId, remotePath, localPath, afterFinish = null, terminalTimeoutMs = 120_000 }) {
    const size = (await stat(localPath)).size;
    const start = await this.request("sftp/upload/start", { connectionId, remotePath, size });
    const taskId = start.taskId;
    const negotiated = Number(start.chunkSize);
    const chunkSize = Math.min(negotiated, this.maxChunkBytes ?? negotiated);
    const firstProgress = this.progressFor(taskId)[0] ?? null;
    const handle = await open(localPath, "r");
    let offset = 0;
    let frames = 0;
    let largestFrame = 0;
    let acksFromStatus = 0;
    try {
      while (offset < size) {
        const length = Math.min(chunkSize, size - offset);
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, offset);
        const frame = Buffer.alloc(8 + length);
        frame.writeBigUInt64BE(BigInt(offset), 0);
        chunk.copy(frame, 8);
        assert(
          frame.length <= negotiated + 8,
          `frame ${frame.length}B exceeds the negotiated cap (${negotiated}B chunk + 8B offset)`,
        );
        largestFrame = Math.max(largestFrame, frame.length);
        await this.sendBinary(`sftp/upload/${taskId}`, frame);
        frames += 1;
        let ack = null;
        try {
          ack = await this.inbox(`ack:${taskId}`).take(ACK_TIMEOUT_MS);
        } catch {
          // Ack lost: poll the status face; the spool count must prove the
          // chunk landed before the loop may advance.
          acksFromStatus += 1;
          const status = await this.request("sftp/transfer/status", { taskId });
          assert(
            Number(status.transferred) === offset + length,
            `ack lost and status does not confirm the chunk: transferred=${status.transferred} expected=${offset + length}`,
          );
          this.inbox(`ack:${taskId}`).drain();
          ack = { offset, nextOffset: offset + length, via: "status-fallback" };
        }
        assert(ack.offset === offset, `ack offset ${ack.offset} != sent offset ${offset}`);
        assert(
          Number(ack.nextOffset) === offset + length,
          `ack nextOffset ${ack.nextOffset} != ${offset + length}`,
        );
        offset = Number(ack.nextOffset);
      }
    } finally {
      await handle.close();
    }
    const finishStartedAt = Date.now();
    const finish = await this.request("sftp/upload/finish", { taskId });
    const finishReturnedAt = Date.now();
    if (afterFinish) await afterFinish(taskId);
    const terminal = await this.awaitTerminal(taskId, { timeoutMs: terminalTimeoutMs });
    return {
      taskId,
      negotiated,
      chunkSize,
      size,
      frames,
      largestFrame,
      acksFromStatus,
      firstProgress,
      finish,
      finishStartedAt,
      finishReturnedAt,
      terminal,
      finishResponseMs: finishReturnedAt - finishStartedAt,
      completionDeltaMs: terminal.completedAt - finishReturnedAt,
    };
  }

  /**
   * Completion watchdog: a terminal progress event wins over polling; the
   * poll face `sftp/transfer/status` backs off 250ms -> 15s until the
   * terminal ring reports completed/failed/cancelled.
   */
  async awaitTerminal(taskId, { timeoutMs = 120_000 } = {}) {
    const startedAt = Date.now();
    let delay = 250;
    let polls = 0;
    for (;;) {
      const event = this.progressFor(taskId).find((row) => TERMINAL_STATUSES.has(row.status));
      if (event) {
        return {
          via: "event",
          payload: event,
          status: event.status,
          completedAt: event.receivedAt,
          polls,
          waitedMs: Date.now() - startedAt,
        };
      }
      let status = null;
      try {
        status = await this.request("sftp/transfer/status", { taskId });
      } catch (error) {
        this.logger.log(`   watchdog: status poll error (kept waiting): ${error.message}`);
      }
      if (status && TERMINAL_STATUSES.has(status.status)) {
        const completedAt = Date.now();
        return {
          via: "status",
          payload: status,
          status: status.status,
          completedAt,
          polls,
          waitedMs: completedAt - startedAt,
        };
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`watchdog: no terminal status within ${timeoutMs}ms (last: ${this.logger.dump(status)})`);
      }
      await sleep(delay);
      delay = Math.min(15_000, delay * 2);
      polls += 1;
    }
  }

  /**
   * Pull-loop download: `sftp/download/next` until `eof`, every RPC answer
   * paired with the binary frame `[offset | data]` on
   * `sftp/download/<taskId>` and checked for offset/length continuity.
   */
  async downloadFile({ connectionId, remotePath }) {
    const startedAt = Date.now();
    const start = await this.request("sftp/download/start", { connectionId, remotePath });
    const taskId = start.taskId;
    const inbox = this.inbox(`download:sftp/download/${taskId}`);
    let offset = 0;
    const parts = [];
    let chunks = 0;
    for (;;) {
      const next = await this.request("sftp/download/next", { taskId, offset });
      const frame = await inbox.take(DOWNLOAD_FRAME_TIMEOUT_MS);
      assert(frame.offset === offset, `download frame offset ${frame.offset} != requested ${offset}`);
      assert(
        frame.data.length === next.length,
        `frame bytes ${frame.data.length} != rpc length ${next.length}`,
      );
      parts.push(frame.data);
      chunks += 1;
      offset += frame.data.length;
      assert(offset === next.offset + next.length, `download continuity broken at ${offset}`);
      if (next.eof) break;
    }
    const finish = await this.request("sftp/download/finish", { taskId });
    return {
      taskId,
      size: Number(start.size),
      bytes: Buffer.concat(parts),
      chunks,
      finish,
      durationMs: Date.now() - startedAt,
    };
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
        // U6 name-encoding policy (s11 sets latin1 for the byte lane).
        ...(options.nameEncoding ? { sftp_name_encoding: options.nameEncoding } : {}),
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

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
// Reference ack ladder starts at 3s; loopback needs far less, keep headroom.
const ACK_TIMEOUT_MS = 30_000;
const DOWNLOAD_FRAME_TIMEOUT_MS = 15_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Runs `run`, demands a clean RPC error, and hands the error back. */
async function expectRpcError(run) {
  try {
    await run();
  } catch (error) {
    assert(
      typeof error.code === "number",
      "a rejected RPC must carry a JSON-RPC error code",
      error.message,
    );
    return error;
  }
  throw new Error("expected the RPC to fail, but it succeeded");
}

/** M2 prologue: profile + ssh dial (password lane; host-key auto-accept). */
async function connectSftp(driver, options, log) {
  const params = lifecycleParams(options, { password: options.password });
  const connect = await driver.request("connection/connect", params);
  assert(connect?.success === true, "connection/connect must succeed", log.dump(connect));
  const row = await driver.request("ssh/connect", { connectionId: options.connectionId });
  assert(row?.state === "connected", "ssh/connect must report connected", log.dump(row));
}

/** Recomputes the dirs-first, case-insensitive order and demands equality. */
function assertSortedDirsFirst(entries) {
  const listed = entries.map((entry) => entry.name);
  const sorted = [...entries]
    .sort((left, right) => {
      const leftDir = left.kind === "directory";
      const rightDir = right.kind === "directory";
      if (leftDir !== rightDir) return leftDir ? -1 : 1;
      const a = left.name.toLowerCase();
      const b = right.name.toLowerCase();
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map((entry) => entry.name);
  assert(
    JSON.stringify(listed) === JSON.stringify(sorted),
    "listing must be dirs-first, case-insensitive",
    JSON.stringify(listed),
  );
}

function remoteDir(remotePath) {
  const index = remotePath.lastIndexOf("/");
  assert(index > 0, `remote path needs a parent directory: ${remotePath}`);
  return remotePath.slice(0, index);
}

/** Random local fixture under the OS temp dir; returned path is deleted by the caller. */
async function makeFixture(bytes, scenario) {
  const dir = path.join(os.tmpdir(), "e2e-m2", "fixtures");
  await mkdir(dir, { recursive: true });
  const fixturePath = path.join(dir, `${scenario}-${bytes}.bin`);
  const handle = await open(fixturePath, "w");
  try {
    let remaining = bytes;
    while (remaining > 0) {
      const size = Math.min(remaining, 1 << 20);
      await handle.write(randomBytes(size));
      remaining -= size;
    }
  } finally {
    await handle.close();
  }
  return fixturePath;
}

async function removeLocal(filePath, log) {
  if (!filePath) return;
  await rm(filePath, { force: true });
  log.log(`   local temp deleted: ${filePath}`);
}

/** With --download-to: persist the assembled bytes and re-hash them from disk. */
async function persistDownload(options, download, log) {
  if (!options.downloadTo) return;
  await writeFile(options.downloadTo, download.bytes);
  const fileHash = sha256(await readFile(options.downloadTo));
  assert(
    fileHash === sha256(download.bytes),
    "the persisted download must match the in-memory bytes",
    `${fileHash} vs ${sha256(download.bytes)}`,
  );
  log.log(`   evidence: download persisted to ${options.downloadTo} (${download.bytes.length}B, disk hash equal)`);
}

/**
 * mkdir one level at a time: openssh sftp-server has no recursive mkdir, so
 * scenario setup walks the chain like the workbench UI would. OpenSSH
 * reports an existing directory as a generic failure, so every mkdir error
 * is confirmed against stat before it may propagate.
 */
async function mkdirParents(driver, connectionId, dir, log) {
  let current = "";
  for (const segment of dir.split("/").filter(Boolean)) {
    current += `/${segment}`;
    try {
      await driver.request("sftp/mkdir", { connectionId, path: current });
    } catch (error) {
      let statResult = null;
      try {
        statResult = await driver.request("sftp/stat", { connectionId, path: current });
      } catch {
        statResult = null;
      }
      assert(
        statResult?.kind === "directory",
        `mkdir ${current} failed and the path is not a directory: ${error.message}`,
      );
      log.log(`   mkdir ${current}: already exists`);
    }
  }
}

/**
 * Best-effort pre-clean of the scenario's remote subtree (a leftover from a
 * crashed earlier attempt must not fail this run's mkdir).
 */
async function preCleanRemote(driver, connectionId, dir, log) {
  try {
    await driver.request("sftp/delete", { connectionId, path: dir, recursive: true });
    log.log(`   pre-clean: leftover ${dir} removed`);
  } catch (error) {
    log.log(`   pre-clean: ${dir} absent (${error.message})`);
  }
}

/** End-of-scenario cleanup; a failure here fails the scenario (leftover state). */
async function cleanupRemote(driver, connectionId, dir, log) {
  const startedAt = Date.now();
  await driver.request("sftp/delete", { connectionId, path: dir, recursive: true });
  log.step(`cleanup: ${dir} deleted`, startedAt);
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

  // -------------------------------------------------------------------------
  // M2 scenarios (docs/E2E_M2.md langkah 2). Work dir /tmp/e2e-m2/<id>,
  // password lane, cleanup via sftp/delete at the end.
  // -------------------------------------------------------------------------

  /** S5: browse — mkdir + two small files + one folder, list / and the work dir, stat. */
  async s5(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m2/s5";
    await preCleanRemote(driver, connectionId, dir, log);

    const home = await driver.request("sftp/home", { connectionId });
    assert(typeof home?.path === "string" && home.path.length > 0, "sftp/home must return a path", log.dump(home));
    log.log(`   evidence: sftp/home = ${home.path}`);

    await mkdirParents(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, `${dir}/sub`, log);
    const helloBody = Buffer.from("hello from s5\n", "utf8");
    const notesBody = Buffer.alloc(200, 0x41);
    await driver.request("sftp/write", {
      connectionId,
      path: `${dir}/hello.txt`,
      dataBase64: helloBody.toString("base64"),
    });
    await driver.request("sftp/write", {
      connectionId,
      path: `${dir}/notes.txt`,
      dataBase64: notesBody.toString("base64"),
    });

    const root = await driver.request("sftp/list", { connectionId, path: "/" });
    assert(Array.isArray(root?.entries) && root.entries.length > 0, "root listing must have entries", log.dump(root));
    assertSortedDirsFirst(root.entries);
    assert(
      root.entries.every((entry) => typeof entry.name === "string" && typeof entry.kind === "string"),
      "entries must carry name and kind",
    );
    log.log(`   evidence: / lists ${root.entries.length} entries, dirs-first verified`);

    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    assertSortedDirsFirst(listing.entries);
    const names = listing.entries.map((entry) => entry.name);
    assert(
      names.includes("hello.txt") && names.includes("notes.txt") && names.includes("sub"),
      "work dir must list both files and the folder",
      JSON.stringify(names),
    );
    const sub = listing.entries.find((entry) => entry.name === "sub");
    assert(sub?.kind === "directory", "sub must list as directory", log.dump(sub));
    const hello = listing.entries.find((entry) => entry.name === "hello.txt");
    assert(hello?.kind === "file", "hello.txt must list as file", log.dump(hello));
    assert(
      Number(hello.size) === helloBody.length,
      "hello.txt listed size must match the written bytes",
      `${hello.size} vs ${helloBody.length}`,
    );
    assert(hello.modifiedAt !== undefined && hello.modifiedAt !== null, "hello.txt must carry modifiedAt", log.dump(hello));

    const subListing = await driver.request("sftp/list", { connectionId, path: `${dir}/sub` });
    assert(
      Array.isArray(subListing.entries) && subListing.entries.length === 0,
      "navigation into sub must work (empty listing)",
      log.dump(subListing),
    );

    const stat = await driver.request("sftp/stat", { connectionId, path: `${dir}/hello.txt` });
    assert(stat?.kind === "file", "stat kind must be file", log.dump(stat));
    assert(
      Number(stat.size) === helloBody.length,
      "stat size must match the written bytes",
      `${stat.size} vs ${helloBody.length}`,
    );
    assert(stat.modifiedAt !== undefined && stat.modifiedAt !== null, "stat must carry modifiedAt", log.dump(stat));

    await cleanupRemote(driver, connectionId, dir, log);
    return `browse ok: / = ${root.entries.length} entri terurut, workdir=[${names.join(", ")}], stat size=${stat.size}`;
  },

  /** S6: 1 MiB round-trip — ack per chunk, first/last progress, stat, sha256, no .part. */
  async s6(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const remotePath = options.remotePath;
    const dir = remoteDir(remotePath);
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const fixturePath = options.fixturePath;
    const localBytes = await readFile(fixturePath);
    const localHash = sha256(localBytes);
    const localSize = localBytes.length;
    log.log(`   fixture: ${fixturePath} size=${localSize} sha256=${localHash}`);

    const upload = await driver.uploadFile({ connectionId, remotePath, localPath: fixturePath });
    assert(upload.finish?.success === true, "finish must accept the task", log.dump(upload.finish));
    assert(upload.finish.phase === "uploading", "finish must return while phase=uploading", log.dump(upload.finish));
    assert(
      Number(upload.finish.accepted) === localSize,
      "finish must accept every byte",
      `${upload.finish.accepted} vs ${localSize}`,
    );
    assert(upload.terminal.status === "completed", "watchdog must observe completed", log.dump(upload.terminal.payload));
    assert(
      upload.firstProgress && Number(upload.firstProgress.transferred) === 0,
      "the first progress event must show transferred=0",
      log.dump(upload.firstProgress),
    );
    const last = driver.progressFor(upload.taskId).at(-1);
    assert(
      last?.status === "completed" && Number(last.transferred) === localSize,
      "the last progress event must be the completed terminal",
      log.dump(last),
    );
    assert(upload.acksFromStatus === 0, "every chunk must be acked on the event lane", `status fallbacks=${upload.acksFromStatus}`);
    log.log(
      `   evidence: frames=${upload.frames} largestFrame=${upload.largestFrame}B chunk=${upload.negotiated}B ` +
      `finishResponseMs=${upload.finishResponseMs} finishToCompletionMs=${upload.completionDeltaMs}`,
    );

    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    const leftovers = listing.entries.filter((entry) => entry.name.includes(".part"));
    assert(leftovers.length === 0, "no .part staging file may remain", JSON.stringify(listing.entries));
    const stat = await driver.request("sftp/stat", { connectionId, path: remotePath });
    assert(
      stat?.kind === "file" && Number(stat.size) === localSize,
      "stat must match the uploaded size",
      log.dump(stat),
    );

    const download = await driver.downloadFile({ connectionId, remotePath });
    const downloadHash = sha256(download.bytes);
    assert(download.bytes.length === localSize, "downloaded size must match", `${download.bytes.length} vs ${localSize}`);
    assert(downloadHash === localHash, "sha256 must be byte-faithful", `${downloadHash} vs ${localHash}`);
    log.log(`   evidence: download chunks=${download.chunks} sha256=${downloadHash} durationMs=${download.durationMs}`);

    await persistDownload(options, download, log);
    await cleanupRemote(driver, connectionId, dir, log);
    await removeLocal(fixturePath, log);
    await removeLocal(options.downloadTo, log);
    return `round-trip ok: ${localSize}B sha256=${localHash.slice(0, 16)}... finish→completed ${upload.completionDeltaMs}ms`;
  },

  /** S7: 16 MiB — pure chunking, non-blocking finish proven by timestamps, sha256. */
  async s7(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const remotePath = options.remotePath;
    const dir = remoteDir(remotePath);
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const fixturePath = options.fixturePath;
    const localBytes = await readFile(fixturePath);
    const localHash = sha256(localBytes);
    const localSize = localBytes.length;
    log.log(`   fixture: ${fixturePath} size=${localSize} sha256=${localHash}`);

    const upload = await driver.uploadFile({ connectionId, remotePath, localPath: fixturePath });
    assert(upload.finish?.success === true, "finish must accept the task", log.dump(upload.finish));
    assert(
      upload.largestFrame <= upload.negotiated + 8,
      "every frame must stay within the negotiated chunk cap",
      `largest=${upload.largestFrame}B cap=${upload.negotiated + 8}B`,
    );
    assert(upload.terminal.status === "completed", "watchdog must observe completed", log.dump(upload.terminal.payload));
    assert(
      upload.completionDeltaMs > 0,
      "finish must return before completion (non-blocking)",
      `delta=${upload.completionDeltaMs}ms`,
    );
    log.log(
      `   evidence: frames=${upload.frames} largestFrame=${upload.largestFrame}B chunk=${upload.negotiated}B ` +
      `finishResponseMs=${upload.finishResponseMs} finishToCompletionMs=${upload.completionDeltaMs} ` +
      `watchdogPolls=${upload.terminal.polls} via=${upload.terminal.via}`,
    );

    const stat = await driver.request("sftp/stat", { connectionId, path: remotePath });
    assert(stat?.kind === "file" && Number(stat.size) === localSize, "stat must match", log.dump(stat));

    const download = await driver.downloadFile({ connectionId, remotePath });
    const downloadHash = sha256(download.bytes);
    assert(download.bytes.length === localSize, "downloaded size must match", `${download.bytes.length} vs ${localSize}`);
    assert(downloadHash === localHash, "sha256 must be byte-faithful", `${downloadHash} vs ${localHash}`);
    log.log(`   evidence: download chunks=${download.chunks} sha256=${downloadHash} durationMs=${download.durationMs}`);

    await persistDownload(options, download, log);
    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    assert(
      listing.entries.every((entry) => !entry.name.includes(".part")),
      "no .part staging file may remain",
      JSON.stringify(listing.entries),
    );

    await cleanupRemote(driver, connectionId, dir, log);
    await removeLocal(fixturePath, log);
    await removeLocal(options.downloadTo, log);
    return `16 MiB ok: ${localSize}B in ${upload.frames} frames (largest ${upload.largestFrame}B), sha256=${localHash.slice(0, 16)}..., finish+${upload.completionDeltaMs}ms`;
  },

  /** S8: cancel a mid-push 16 MiB upload; .part cleaned, sidecar alive. */
  async s8(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const remotePath = options.remotePath;
    const dir = remoteDir(remotePath);
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const fixturePath = options.fixturePath;
    const localSize = (await stat(fixturePath)).size;
    log.log(`   fixture: ${fixturePath} size=${localSize}`);

    let cancelRequestedAt = null;
    const upload = await driver.uploadFile({
      connectionId,
      remotePath,
      localPath: fixturePath,
      afterFinish: async (taskId) => {
        cancelRequestedAt = Date.now();
        const cancel = await driver.request("sftp/transfer/cancel", { taskId, reason: "user" });
        assert(cancel?.success === true, "cancel must be accepted", log.dump(cancel));
      },
    });
    assert(upload.terminal.status === "cancelled", "watchdog must observe cancelled", log.dump(upload.terminal.payload));
    const cancelLatencyMs = upload.terminal.completedAt - cancelRequestedAt;
    log.log(
      `   evidence: staging frames=${upload.frames} finishResponseMs=${upload.finishResponseMs} ` +
      `cancelToCancelledMs=${cancelLatencyMs} via=${upload.terminal.via}`,
    );

    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    const leftovers = listing.entries.filter((entry) => entry.name.includes(".part"));
    assert(leftovers.length === 0, "cancel must clean the staging .part", JSON.stringify(listing.entries));
    assert(
      listing.entries.find((entry) => entry.name === path.posix.basename(remotePath)) === undefined,
      "the cancelled target must not exist",
      JSON.stringify(listing.entries),
    );
    const missing = await expectRpcError(() =>
      driver.request("sftp/stat", { connectionId, path: remotePath }),
    );
    log.log(`   evidence: target gone after cancel (${missing.code}: ${missing.message})`);
    const ping = await driver.request("ping", { probe: "alive" });
    assert(ping?.echo?.probe === "alive", "sidecar must survive a cancelled upload", log.dump(ping));

    await cleanupRemote(driver, connectionId, dir, log);
    await removeLocal(fixturePath, log);
    return `cancel ok: status=cancelled (${cancelLatencyMs}ms), .part bersih, sidecar hidup`;
  },

  /** S9: rename/delete reflect in listings; negatives are clean RPC errors. */
  async s9(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m2/s9";
    await preCleanRemote(driver, connectionId, dir, log);

    await mkdirParents(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, `${dir}/folder`, log);
    await driver.request("sftp/write", {
      connectionId,
      path: `${dir}/alpha.txt`,
      dataBase64: Buffer.from("alpha", "utf8").toString("base64"),
    });
    await driver.request("sftp/write", {
      connectionId,
      path: `${dir}/beta.txt`,
      dataBase64: Buffer.from("beta", "utf8").toString("base64"),
    });

    const rename = await driver.request("sftp/rename", {
      connectionId,
      sourcePath: `${dir}/alpha.txt`,
      targetPath: `${dir}/alpha-renamed.txt`,
    });
    assert(rename?.success === true, "rename must succeed", log.dump(rename));
    const del = await driver.request("sftp/delete", { connectionId, path: `${dir}/beta.txt` });
    assert(del?.success === true, "delete must succeed", log.dump(del));

    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    const names = listing.entries.map((entry) => entry.name);
    assert(
      names.includes("alpha-renamed.txt") && names.includes("folder"),
      "listing must show the renamed file and the folder",
      JSON.stringify(names),
    );
    assert(!names.includes("alpha.txt") && !names.includes("beta.txt"), "old names must be gone", JSON.stringify(names));

    const deleteMissing = await expectRpcError(() =>
      driver.request("sftp/delete", { connectionId, path: `${dir}/no-such-file.txt` }),
    );
    log.log(`   evidence: delete nonexistent -> ${deleteMissing.code}: ${deleteMissing.message}`);
    const renameMissing = await expectRpcError(() =>
      driver.request("sftp/rename", {
        connectionId,
        sourcePath: `${dir}/no-such-file.txt`,
        targetPath: `${dir}/whatever.txt`,
      }),
    );
    log.log(`   evidence: rename nonexistent -> ${renameMissing.code}: ${renameMissing.message}`);
    const ping = await driver.request("ping", { probe: "alive" });
    assert(ping?.echo?.probe === "alive", "sidecar must survive negative ops", log.dump(ping));

    await cleanupRemote(driver, connectionId, dir, log);
    return `rename/delete ok: listing=[${names.join(", ")}], negatif error bersih (${deleteMissing.code}/${renameMissing.code}), ping hidup`;
  },

  /** S10: 2 MiB inline `sftp/write` must be rejected toward the streaming API. */
  async s10(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const fixturePath = options.fixturePath;
    const bytes = await readFile(fixturePath);
    log.log(`   fixture: ${fixturePath} size=${bytes.length}B -> base64 ${Math.ceil(bytes.length / 3) * 4}B inline`);

    const rejected = await expectRpcError(() =>
      driver.request("sftp/write", {
        connectionId,
        path: "/tmp/e2e-m2/s10/inline.bin",
        dataBase64: bytes.toString("base64"),
      }),
    );
    assert(/1 MiB/.test(rejected.message), "the rejection must name the 1 MiB cap", rejected.message);
    assert(/streaming transfer/i.test(rejected.message), "the rejection must point at the streaming transfer API", rejected.message);
    log.log(`   evidence: rejected ${rejected.code}: ${rejected.message}`);

    const absent = await expectRpcError(() =>
      driver.request("sftp/stat", { connectionId, path: "/tmp/e2e-m2/s10/inline.bin" }),
    );
    log.log(`   evidence: no remote file was created (${absent.code}: ${absent.message})`);
    const ping = await driver.request("ping", { probe: "alive" });
    assert(ping?.echo?.probe === "alive", "sidecar must survive a rejected inline write", log.dump(ping));

    await removeLocal(fixturePath, log);
    return `inline write ditolak (${bytes.length}B > cap 1 MiB): "${rejected.message}", sidecar hidup`;
  },

  /**
   * S11 (docs/E2E_M2.md): latin-1 byte lane. Setup creates a file whose
   * name carries a raw 0xE4 byte inside the container (`podman exec`; busybox
   * printf interprets the octal escape and xargs hands the byte name to
   * touch, so no quoting layer ever sees the name as text). Expected: the
   * listing shows the deterministic escaped form `na%E4ve.txt` with
   * `lossy: true`, no U+FFFD anywhere in the JSON, and stat/read/rename/
   * delete all target the escaped form while the raw byte keeps
   * round-tripping. The scenario pins `sftp_name_encoding: latin1` on the
   * connection profile itself — it is the latin-1 edge case.
   */
  async s11(driver, options, log) {
    const connectionId = options.connectionId;
    options.nameEncoding = "latin1";
    log.log(`   policy: external_config.sftp_name_encoding=latin1 (raw byte lane)`);
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m2/s11";
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const createCmd = `cd ${dir} && printf 'na\\344ve.txt' | xargs touch && ls | od -An -tx1`;
    const shellOut = execFileSync(
      "podman",
      ["exec", options.container, "sh", "-c", createCmd],
      { encoding: "utf8" },
    );
    const nameBytes = shellOut.trim().replace(/\n/g, " ");
    log.log(`   setup: podman exec created the byte name; container ls bytes: ${nameBytes}`);
    assert(
      nameBytes.includes("6e 61 e4"),
      "the container must show the raw 0xE4 byte in the name",
      nameBytes,
    );

    const listing = await driver.request("sftp/list", { connectionId, path: dir });
    assert(Array.isArray(listing?.entries), "listing must return entries", log.dump(listing));
    const wire = JSON.stringify(listing);
    assert(!wire.includes("\uFFFD"), "no U+FFFD may appear in the listing JSON", wire);
    const escapedName = "na%E4ve.txt";
    const entry = listing.entries.find((row) => row.name === escapedName);
    assert(entry, `the escaped name ${escapedName} must be listed`, JSON.stringify(listing.entries));
    assert(entry.lossy === true, "the byte name must carry lossy=true", log.dump(entry));
    assert(entry.kind === "file", "the byte name must list as a file", log.dump(entry));
    log.log(`   evidence: listed name=${entry.name} lossy=${entry.lossy} uri=${entry.uri}`);

    const escapedPath = `${dir}/${escapedName}`;
    const stat = await driver.request("sftp/stat", { connectionId, path: escapedPath });
    assert(stat?.kind === "file", "stat of the escaped path must report a file", log.dump(stat));
    assert(!JSON.stringify(stat).includes("\uFFFD"), "stat JSON stays clean", log.dump(stat));
    const read = await driver.request("sftp/read", { connectionId, path: escapedPath });
    assert(
      read?.dataBase64 === "" && read?.truncated === false,
      "reading the empty byte-name file returns empty",
      log.dump(read),
    );

    const renamedPath = `${dir}/renamed%E4ve.txt`;
    const rename = await driver.request("sftp/rename", {
      connectionId,
      sourcePath: escapedPath,
      targetPath: renamedPath,
    });
    assert(rename?.success === true, "rename of the byte name must succeed", log.dump(rename));
    const relisted = await driver.request("sftp/list", { connectionId, path: dir });
    const renamed = relisted.entries.find((row) => row.name === "renamed%E4ve.txt");
    assert(
      renamed?.lossy === true,
      "the renamed raw name lists escaped with lossy",
      JSON.stringify(relisted.entries),
    );
    assert(
      !relisted.entries.some((row) => row.name === escapedName),
      "the old name must be gone",
      JSON.stringify(relisted.entries),
    );
    const renamedStat = await driver.request("sftp/stat", { connectionId, path: renamedPath });
    assert(
      renamedStat?.kind === "file",
      "stat of the renamed byte name must work",
      log.dump(renamedStat),
    );
    log.log(`   evidence: renamed name=renamed%E4ve.txt lossy=${renamed.lossy}`);

    const del = await driver.request("sftp/delete", { connectionId, path: renamedPath });
    assert(del?.success === true, "delete of the byte name must succeed", log.dump(del));
    const gone = await expectRpcError(() =>
      driver.request("sftp/stat", { connectionId, path: renamedPath }),
    );
    log.log(`   evidence: byte name removed (${gone.code}: ${gone.message})`);

    await cleanupRemote(driver, connectionId, dir, log);
    return `latin-1 byte lane ok: nama=${escapedName} lossy=true tanpa U+FFFD; stat/read/rename/delete meng-target bentuk escaped`;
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
    remotePath: `/tmp/e2e-m2/${argv[0]}/fixture.bin`,
    uploadFile: null,
    downloadTo: null,
    bytes: null,
    chunkSize: null,
    container: "openssh-e2e",
    nameEncoding: null,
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
      case "--upload-file": options.uploadFile = value; break;
      case "--download-to": options.downloadTo = value; break;
      case "--remote-path": options.remotePath = value; break;
      case "--bytes": options.bytes = Number(value); break;
      case "--chunk-size": options.chunkSize = Number(value); break;
      case "--container": options.container = value; break;
      case "--name-encoding": options.nameEncoding = value; break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  if (options.uploadFile && options.bytes) {
    throw new Error("--upload-file and --bytes are mutually exclusive");
  }
  if (options.bytes !== null && (!Number.isInteger(options.bytes) || options.bytes <= 0)) {
    throw new Error("--bytes needs a positive integer");
  }
  if (options.chunkSize !== null && (!Number.isInteger(options.chunkSize) || options.chunkSize <= 0)) {
    throw new Error("--chunk-size needs a positive integer");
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
    console.error("M2:      --upload-file FILE | --bytes N --remote-path PATH --download-to FILE --chunk-size N");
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
  if (options.passwordFile === null && options.keyFile === null) {
    // Every scenario dials; the files are the clean way to pass secrets
    // without echoing them into shell history.
    throw new Error("one of --password-file / --key-file is required");
  }
  if (options.uploadFile) {
    if (!existsSync(options.uploadFile)) throw new Error(`--upload-file not found: ${options.uploadFile}`);
    options.fixturePath = options.uploadFile;
  } else if (options.bytes !== null) {
    options.fixturePath = await makeFixture(options.bytes, options.scenario);
    log.log(`fixture generated: ${options.fixturePath} (${options.bytes} random bytes)`);
  }
  if (options.downloadTo !== null) {
    // Kept for command symmetry with docs/E2E_M2.md: the download bytes are
    // hashed in memory, but the flag still lands the copy on disk.
    const parent = path.dirname(options.downloadTo);
    await mkdir(parent, { recursive: true });
  }

  const driver = new SidecarDriver({
    sidecarPath: options.sidecarPath,
    dataDir: options.dataDir,
    promptPolicy: options.promptPolicy,
    requestTimeoutMs: options.requestTimeoutMs,
    logger: log,
  });
  driver.maxChunkBytes = options.chunkSize;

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
    // A failed scenario leaves its fixtures behind; the log carries the
    // hashes, so the local copies can always go.
    if (options.fixturePath && !options.uploadFile) {
      await rm(options.fixturePath, { force: true }).catch(() => {});
    }
    if (options.downloadTo) {
      await rm(options.downloadTo, { force: true }).catch(() => {});
    }
  }
  process.exit(verdict);
}

main().catch((error) => {
  console.error(`driver error: ${error.message}`);
  process.exit(1);
});
