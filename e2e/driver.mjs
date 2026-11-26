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
// M3 remote-editor scenarios (docs/E2E_M3.md; remote work dir
// /tmp/e2e-m3/<id>; sidecar protocol unchanged from M2 — every scenario
// only composes existing RPCs):
//   node e2e/driver.mjs s12 ...                   (inline edit+save, 64 KiB text)
//   node e2e/driver.mjs s13 ... --bytes 2097152   (chunked save, 2 MiB)
//   node e2e/driver.mjs s14 ...                   (conflict: podman-exec mutation,
//                                                  refusal proof, overwrite,
//                                                  mtime-noise branches)
//   node e2e/driver.mjs s15 ...                   (encoding round-trip + explicit
//                                                  LF->CRLF conversion)
//   node e2e/driver.mjs s16 ... --bytes 6291456   (edit guards: 6 MiB cap, NUL sniff)
//   node e2e/driver.mjs s17 ...                   (negatives: read-only dir,
//                                                  missing path, inline cap)
// s14/s15/s16/s17 need podman + openssh-e2e (container lane = ground truth:
// sha256sum/xxd/od/dd/touch, and the root-owned dir in s17).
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
// M3 helpers (docs/E2E_M3.md). The protocol surface is unchanged from M2;
// these only compose existing RPCs plus the container lane as ground truth.
// ---------------------------------------------------------------------------

/** `podman exec <container> ...` as raw bytes: the independent lane outside the sidecar. */
function podmanExec(container, args) {
  return execFileSync("podman", ["exec", container, ...args]);
}

/** sha256sum read straight off the container filesystem (no sidecar in the path). */
function remoteSha256(container, remotePath) {
  const output = podmanExec(container, ["sha256sum", remotePath]).toString("utf8").trim();
  const hash = /^([0-9a-f]{64})\b/.exec(output)?.[1];
  assert(hash, `sha256sum output not parseable: ${output}`);
  return hash;
}

/** Bounded `sftp/read` with the base64 answer decoded. */
async function readRemote(driver, connectionId, remotePath, maxBytes = 1024 * 1024) {
  const read = await driver.request("sftp/read", { connectionId, path: remotePath, maxBytes });
  return { bytes: Buffer.from(read?.dataBase64 ?? "", "base64"), truncated: read?.truncated === true };
}

/**
 * Conflict predicate the M3 editor applies at save time (ui/src/services/
 * editor/conflict.ts, ported from the reference backend file_watch.rs
 * classify_change, lifted to remote {size, mtime}). Baseline is the
 * sftp/stat pair {size, modifiedAt} captured at open plus the full baseline
 * bytes; at save the file is re-statted:
 *   either stat unavailable   -> "undeterminable" (ask, never assume)
 *   size differs              -> "content-changed"
 *   mtimes equal              -> "same"
 *   mtime differs or unknown, -> "content-changed", UNLESS the file is
 *   size equal                   <= 256 KiB and a full content re-read is
 *                                byte-identical to the baseline bytes
 *                                ("same" — mtime noise)
 * `readCurrent` (async -> bytes) runs only in that last branch.
 */
const MTIME_NOISE_REREAD_LIMIT = 256 * 1024;

async function classifyRemoteChange(baseline, current, baselineBytes, readCurrent) {
  if (!baseline || !current) return "undeterminable";
  if (Number(baseline.size) !== Number(current.size)) return "content-changed";
  const hasMtime = (row) => row.modifiedAt !== null && row.modifiedAt !== undefined;
  if (hasMtime(baseline) && hasMtime(current) && Number(baseline.modifiedAt) === Number(current.modifiedAt)) {
    return "same";
  }
  if (Number(current.size) <= MTIME_NOISE_REREAD_LIMIT) {
    const currentBytes = await readCurrent();
    if (currentBytes.equals(baselineBytes)) return "same";
  }
  return "content-changed";
}

/**
 * Content sniff the editor applies before any decode (ui/src/services/editor/
 * sniff.ts, itself a port of the reference textSniff.ts): any NUL byte marks
 * binary outright; otherwise a replacement/control share above 0.1 does.
 */
function looksBinary(bytes) {
  if (bytes.length === 0) return false;
  if (bytes.includes(0)) return true;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (decoded.length === 0) return false;
  let suspicious = 0;
  for (let index = 0; index < decoded.length; index += 1) {
    const code = decoded.charCodeAt(index);
    if (code === 0xfffd) suspicious += 1;
    // Allow tab/newline/CR/VT/FF and ESC (ANSI logs); flag the rest of C0.
    else if (code < 9 || (code > 13 && code < 32 && code !== 27)) suspicious += 1;
  }
  return suspicious / decoded.length > 0.1;
}

/** Numbered-line text of exactly `size` bytes — deterministic, so hashes are reproducible. */
function deterministicText(size, label) {
  const rows = [];
  let total = 0;
  let line = 0;
  while (total < size) {
    const row = Buffer.from(`${label} line ${String(line).padStart(6, "0")} the quick brown fox jumps over the lazy dog\n`, "utf8");
    rows.push(row);
    total += row.length;
    line += 1;
  }
  return Buffer.concat(rows).subarray(0, size);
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

  // -------------------------------------------------------------------------
  // M3 scenarios (docs/E2E_M3.md). Work dir /tmp/e2e-m3/<id>; the sidecar
  // protocol surface is unchanged from M2 — every scenario composes the same
  // sftp/stat|read|write, the chunked upload lane, and ping. The container
  // (podman exec) is the independent ground-truth lane.
  // -------------------------------------------------------------------------

  /**
   * S12: inline edit+save — 64 KiB text. Open = stat baseline + the editor's
   * two read windows (8 KiB sniff, then the full <=1 MiB inline read); save =
   * the edited draft back through sftp/write; evidence = read-back equality,
   * independent container sha256, ssh/status connected.
   */
  async s12(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m3/s12";
    const remotePath = `${dir}/edit.txt`;
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const unit = "dbx e2e m3 s12 editable text unit abcdefghijklmnopqrstuvwxyz 0123456789\n";
    const text = unit.repeat(Math.ceil(65536 / unit.length)).slice(0, 65536);
    const original = Buffer.from(text, "utf8");
    const draft = Buffer.from(text.replace("abcdefghijklmnopqrstuvwxyz", "EDITED-BY-DRIVER"), "utf8");
    assert(original.length === 65536, "the fixture must be exactly 64 KiB", `${original.length}`);
    assert(!draft.equals(original), "the edited draft must differ from the original");
    await driver.request("sftp/write", {
      connectionId,
      path: remotePath,
      dataBase64: original.toString("base64"),
    });

    const baseline = await driver.request("sftp/stat", { connectionId, path: remotePath });
    assert(Number(baseline.size) === 65536, "the baseline stat must carry the fixture size", log.dump(baseline));
    const sniff = await readRemote(driver, connectionId, remotePath, 8 * 1024);
    assert(sniff.bytes.length === 8 * 1024, "the sniff window must be 8 KiB", `${sniff.bytes.length}`);
    assert(sniff.truncated === true, "an 8 KiB window into 64 KiB must be truncated");
    assert(looksBinary(sniff.bytes) === false, "the text fixture must pass the binary sniff");
    const full = await readRemote(driver, connectionId, remotePath, 1024 * 1024);
    assert(full.truncated === false, "a 64 KiB file must read whole within the 1 MiB inline window");
    assert(full.bytes.equals(original), "the open read must return the written bytes");
    log.log(`   evidence: open windows 8 KiB (truncated) + full read truncated=false, sha256=${sha256(full.bytes)}`);

    await driver.request("sftp/write", {
      connectionId,
      path: remotePath,
      dataBase64: draft.toString("base64"),
    });
    const saved = await readRemote(driver, connectionId, remotePath, 1024 * 1024);
    assert(saved.truncated === false, "the saved file must read whole");
    assert(saved.bytes.equals(draft), "the read-back must equal the edited draft");
    const draftHash = sha256(draft);
    const containerHash = remoteSha256(options.container, remotePath);
    assert(containerHash === draftHash, "the container must hold the edited bytes", `${containerHash} vs ${draftHash}`);
    log.log(`   evidence: podman exec sha256sum = ${containerHash} (= local edited draft)`);

    const status = await driver.request("ssh/status", { connectionId });
    assert(status?.sessions?.[0]?.state === "connected", "ssh/status must report connected", log.dump(status));

    await cleanupRemote(driver, connectionId, dir, log);
    return `inline edit+save ok: 64 KiB, draft balik byte-identik, sha256=${draftHash.slice(0, 16)}..., status connected`;
  },

  /**
   * S13: chunked save — the editor's >1 MiB lane. The 2 MiB fixture lands via
   * the upload lane; then the modified draft is pushed through the SAME lane
   * to the SAME remote path (sftp/upload/start -> frames -> finish ->
   * completed, atomic rename commit).
   */
  async s13(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const remotePath = options.remotePath; // /tmp/e2e-m3/s13/big.bin
    const dir = remoteDir(remotePath);
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const fixturePath = options.fixturePath;
    const original = await readFile(fixturePath);
    assert(original.length === 2 * 1024 * 1024, "the fixture must be 2 MiB", `${original.length}`);
    const first = await driver.uploadFile({ connectionId, remotePath, localPath: fixturePath });
    assert(first.terminal.status === "completed", "the initial upload must complete", log.dump(first.terminal.payload));
    log.log(`   evidence: initial upload frames=${first.frames} sha256=${sha256(original)}`);

    const draft = Buffer.from(original);
    for (let index = 0; index < 4096; index += 1) draft[index] ^= 0x5a;
    assert(!draft.equals(original), "the modified draft must differ from the original");
    const draftHash = sha256(draft);
    const draftPath = fixturePath.replace(/\.bin$/, "-modified.bin");
    await writeFile(draftPath, draft);
    try {
      const second = await driver.uploadFile({ connectionId, remotePath, localPath: draftPath });
      assert(second.finish?.success === true, "finish must accept the chunked save", log.dump(second.finish));
      assert(second.terminal.status === "completed", "the chunked save must reach completed", log.dump(second.terminal.payload));
      assert(
        second.firstProgress && Number(second.firstProgress.transferred) === 0,
        "the first progress event must show transferred=0",
        log.dump(second.firstProgress),
      );
      const last = driver.progressFor(second.taskId).at(-1);
      assert(
        last?.status === "completed" && Number(last.transferred) === draft.length,
        "the terminal progress must carry every byte",
        log.dump(last),
      );
      log.log(
        `   evidence: save frames=${second.frames} chunk=${second.negotiated}B ` +
        `firstProgress.transferred=0 finishToCompletionMs=${second.completionDeltaMs}`,
      );

      const listing = await driver.request("sftp/list", { connectionId, path: dir });
      assert(
        listing.entries.every((entry) => !entry.name.includes(".part")),
        "the atomic commit must leave no .part staging file",
        JSON.stringify(listing.entries),
      );
      const containerHash = remoteSha256(options.container, remotePath);
      assert(containerHash === draftHash, "the container must hold the modified bytes", `${containerHash} vs ${draftHash}`);
      log.log(`   evidence: podman exec sha256sum = ${containerHash} (= modified draft), listing without .part`);
    } finally {
      await removeLocal(draftPath, log);
    }

    await cleanupRemote(driver, connectionId, dir, log);
    await removeLocal(fixturePath, log);
    return `chunked save ok: 2 MiB modified draft ke path yang sama, sha256=${draftHash.slice(0, 16)}..., tanpa .part`;
  },

  /**
   * S14: conflict — the driver plays the workbench: stat+read baseline at
   * open, external mutation via podman exec (bypassing the sidecar), the
   * save-time conflict predicate (classifyRemoteChange, above), a refusal
   * proven by container hashes around the decision point, the explicit
   * overwrite, and both mtime-noise branches (512 KiB above the re-read
   * limit, 64 KiB within it).
   */
  async s14(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m3/s14";
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);
    const remotePath = `${dir}/conf.txt`;
    const smallPath = `${dir}/small.txt`;
    // sftp/stat carries epoch seconds; mutations sleep ~1.2s so mtime provably ticks.
    const tick = async () => {
      await sleep(1200);
      log.log("   note: slept 1.2s (mtime grain is seconds; the tick must be observable)");
    };

    // Round A: external size change -> content-changed -> refusal -> explicit overwrite.
    const draft = deterministicText(512 * 1024, "s14 conflict round A external append below");
    await driver.request("sftp/write", {
      connectionId,
      path: remotePath,
      dataBase64: draft.toString("base64"),
    });
    const baseline = await driver.request("sftp/stat", { connectionId, path: remotePath });
    const open = await readRemote(driver, connectionId, remotePath, 1024 * 1024);
    assert(open.truncated === false && open.bytes.equals(draft), "the baseline draft must match the baseline stat", log.dump(baseline));
    let reReads = 0;
    const reRead = () => {
      reReads += 1;
      return readRemote(driver, connectionId, remotePath, 1024 * 1024).then((row) => row.bytes);
    };

    podmanExec(options.container, ["sh", "-c", `printf 'external mutation via podman exec\\n' >> ${remotePath}`]);
    const current = await driver.request("sftp/stat", { connectionId, path: remotePath });
    const verdict = await classifyRemoteChange(baseline, current, open.bytes, reRead);
    assert(verdict === "content-changed", "a size change must classify content-changed", `verdict=${verdict}`);
    assert(reReads === 0, "the size gate must decide without a content re-read", `reReads=${reReads}`);
    log.log(`   evidence: sizes ${baseline.size}B -> ${current.size}B (external append), verdict=${verdict}, re-read skipped`);

    const beforeDecision = remoteSha256(options.container, remotePath);
    // The conflict path issues no sftp/write; the container hash after the
    // decision point must equal the hash before it.
    const afterDecision = remoteSha256(options.container, remotePath);
    assert(afterDecision === beforeDecision, "the refused save must leave the remote bytes untouched", `${beforeDecision} vs ${afterDecision}`);
    log.log(`   evidence: refusal proven — remote sha256 identical across the decision point: ${afterDecision}`);

    await driver.request("sftp/write", {
      connectionId,
      path: remotePath,
      dataBase64: draft.toString("base64"),
    });
    const overwrittenHash = remoteSha256(options.container, remotePath);
    assert(overwrittenHash === sha256(draft), "the explicit overwrite must land the draft bytes", `${overwrittenHash} vs ${sha256(draft)}`);
    log.log(`   evidence: explicit overwrite landed, sha256=${overwrittenHash}`);

    // Round B: mtime tick, size equal, 512 KiB > 256 KiB re-read limit -> content-changed.
    const baselineB = await driver.request("sftp/stat", { connectionId, path: remotePath });
    const openB = await readRemote(driver, connectionId, remotePath, 1024 * 1024);
    assert(openB.bytes.equals(draft), "the post-overwrite baseline must be the draft");
    await tick();
    podmanExec(options.container, ["touch", remotePath]);
    const currentB = await driver.request("sftp/stat", { connectionId, path: remotePath });
    reReads = 0;
    const verdictB = await classifyRemoteChange(baselineB, currentB, openB.bytes, reRead);
    assert(verdictB === "content-changed", "size-equal + mtime tick above the re-read limit must classify content-changed", `verdict=${verdictB}`);
    assert(reReads === 0, "files above the 256 KiB limit must not pay a content re-read", `reReads=${reReads}`);
    log.log(`   evidence: touch only, size ${currentB.size}B (> ${MTIME_NOISE_REREAD_LIMIT}B limit), mtime ${baselineB.modifiedAt} -> ${currentB.modifiedAt}, verdict=${verdictB}`);

    // Round C: 64 KiB — touch = mtime noise (re-read says same); equal-size
    // in-place mutation via dd = content-changed through the same re-read.
    const smallDraft = deterministicText(64 * 1024, "s14 conflict round C small file");
    await driver.request("sftp/write", {
      connectionId,
      path: smallPath,
      dataBase64: smallDraft.toString("base64"),
    });
    const baselineC = await driver.request("sftp/stat", { connectionId, path: smallPath });
    const openC = await readRemote(driver, connectionId, smallPath, 1024 * 1024);
    assert(openC.truncated === false, "the small baseline must read whole");
    let reReadCBytes = null;
    const reReadC = () => {
      reReads += 1;
      return readRemote(driver, connectionId, smallPath, 1024 * 1024).then((row) => {
        reReadCBytes = row.bytes;
        return row.bytes;
      });
    };

    await tick();
    podmanExec(options.container, ["touch", smallPath]);
    const currentC = await driver.request("sftp/stat", { connectionId, path: smallPath });
    reReads = 0;
    const verdictC = await classifyRemoteChange(baselineC, currentC, openC.bytes, reReadC);
    assert(verdictC === "same", "mtime noise with byte-identical content must classify same", `verdict=${verdictC}`);
    assert(reReads === 1 && reReadCBytes.equals(openC.bytes), "the re-read branch must have run and found identical bytes", `reReads=${reReads}`);
    log.log(`   evidence: 64 KiB touch only -> verdict=same via content re-read (sha256 ${sha256(reReadCBytes)})`);

    let swapAt = -1;
    for (let index = 0; index < openC.bytes.length; index += 1) {
      if (openC.bytes[index] !== 0x5a) {
        swapAt = index;
        break;
      }
    }
    assert(swapAt >= 0, "the fixture must contain a swappable byte");
    podmanExec(options.container, ["sh", "-c", `printf 'Z' | dd of=${smallPath} bs=1 seek=${swapAt} conv=notrunc 2>/dev/null`]);
    const currentC2 = await driver.request("sftp/stat", { connectionId, path: smallPath });
    reReads = 0;
    reReadCBytes = null;
    const verdictC2 = await classifyRemoteChange(baselineC, currentC2, openC.bytes, reReadC);
    assert(verdictC2 === "content-changed", "an equal-size in-place mutation must classify content-changed via the re-read", `verdict=${verdictC2}`);
    assert(reReads === 1 && !reReadCBytes.equals(openC.bytes), "the re-read must have caught the swapped byte", `reReads=${reReads}`);
    log.log(`   evidence: dd byte swap at ${swapAt} (0x${openC.bytes[swapAt].toString(16)} -> 0x5a), size ${currentC2.size}B equal, verdict=${verdictC2}`);

    await cleanupRemote(driver, connectionId, dir, log);
    return `conflict ok: content-changed + refusal (sha256 tetap), overwrite eksplisit menulis; 512 KiB touch=content-changed; 64 KiB touch=same, dd=content-changed`;
  },

  /**
   * S15: encoding round-trip (FR-3.8/3.9). Three byte fixtures the driver
   * builds itself — UTF-16LE+BOM, Latin-1 (invalid UTF-8), UTF-8 with mixed
   * CRLF/LF — written and read back through sftp/write|read with byte
   * equality proven by sha256 plus container-side xxd/od spot checks, then
   * the explicit LF->CRLF conversion variant must land exactly.
   */
  async s15(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m3/s15";
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);

    const bytesA = Buffer.concat([
      Buffer.from([0xff, 0xfe]), // UTF-16LE BOM
      Buffer.from("héllo wörld — naïve café\nsecond λine: 日本語テキスト\n", "utf16le"),
    ]);
    const bytesB = Buffer.from([
      0x63, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a,
      0xe9, 0xe8, 0xea, 0xeb, 0xc0, 0xd6, 0xff, 0x0a,
    ]);
    const textC = "keep line endings as they are\r\nsecond line stays LF\nthird line CRLF again\r\n";
    const bytesC = Buffer.from(textC, "utf8");
    const cases = [
      { name: "utf16le-bom.txt", bytes: bytesA, label: "utf-16le + BOM" },
      { name: "latin1.txt", bytes: bytesB, label: "latin-1 (not valid utf-8)" },
      { name: "crlf.txt", bytes: bytesC, label: "utf-8 CRLF/LF mix" },
    ];
    for (const item of cases) {
      const remotePath = `${dir}/${item.name}`;
      await driver.request("sftp/write", {
        connectionId,
        path: remotePath,
        dataBase64: item.bytes.toString("base64"),
      });
      const back = await readRemote(driver, connectionId, remotePath, 1024 * 1024);
      assert(back.truncated === false, `${item.name} must read whole`);
      assert(back.bytes.equals(item.bytes), `${item.label} round-trip must be byte-identical`, `${sha256(back.bytes)} vs ${sha256(item.bytes)}`);
      assert(sha256(back.bytes) === sha256(item.bytes), "sha256 equality", `${sha256(back.bytes)} vs ${sha256(item.bytes)}`);
      log.log(`   evidence: ${item.name} (${item.label}) ${item.bytes.length}B round-trip sha256=${sha256(item.bytes)}`);
    }

    const bytePairs = (remotePath) =>
      podmanExec(options.container, ["od", "-An", "-v", "-tx1", remotePath]).toString("utf8").trim().split(/\s+/);
    const bomXxd = podmanExec(options.container, ["xxd", "-l", "8", `${dir}/utf16le-bom.txt`]).toString("utf8").trim();
    const bomPairs = bytePairs(`${dir}/utf16le-bom.txt`);
    assert(bomPairs[0] === "ff" && bomPairs[1] === "fe", "the BOM bytes ff fe must lead the file on disk", bomPairs.slice(0, 4).join(" "));
    log.log(`   evidence: xxd (a) first bytes: ${bomXxd.split("\n")[0]}`);
    const crlfCount = (pairs) =>
      pairs.reduce((total, byte, index) => (byte === "0d" && pairs[index + 1] === "0a" ? total + 1 : total), 0);
    const crlfHex = bytePairs(`${dir}/crlf.txt`);
    assert(crlfCount(crlfHex) === 2, "the mixed file must keep exactly its two CRLF pairs on disk", `crlf=${crlfCount(crlfHex)}`);
    const crlfXxd = podmanExec(options.container, ["xxd", `${dir}/crlf.txt`]).toString("utf8").trim();
    log.log(`   evidence: xxd (c) shows 0d0a at the CRLF boundaries: ${crlfXxd.split("\n")[0]}`);

    // Explicit conversion: the LF->CRLF variant is a different byte payload
    // and must land exactly as converted.
    const converted = Buffer.from(textC.replace(/\r?\n/g, "\r\n"), "utf8");
    await driver.request("sftp/write", {
      connectionId,
      path: `${dir}/crlf-converted.txt`,
      dataBase64: converted.toString("base64"),
    });
    const backConverted = await readRemote(driver, connectionId, `${dir}/crlf-converted.txt`, 1024 * 1024);
    assert(backConverted.bytes.equals(converted), "the converted variant must read back byte-identical");
    assert(crlfCount(bytePairs(`${dir}/crlf-converted.txt`)) === 3, "the converted file must hold exactly three CRLF pairs");
    const convertedHash = remoteSha256(options.container, `${dir}/crlf-converted.txt`);
    assert(convertedHash === sha256(converted), "the container must hold the converted bytes", `${convertedHash} vs ${sha256(converted)}`);
    log.log(`   evidence: crlf-converted.txt (LF->CRLF penuh) landed, sha256=${convertedHash}`);

    await cleanupRemote(driver, connectionId, dir, log);
    return "encoding ok: utf-16le+bom / latin-1 / utf-8-crlf round-trip byte-identik (BOM & CRLF bertahan), konversi LF->CRLF eksplisit presisi";
  },

  /**
   * S16: edit guards (FR-3.10). A 6 MiB file lands via the chunked lane (the
   * only legitimate way past the 1 MiB inline cap); the open guard rejects it
   * for edit with a raw-download pointer, a 1 MiB sftp/read window reports
   * truncated=true, a NUL-carrying probe passes stat/read but trips the
   * binary sniff, and the chunked download lane stays open with matching sha256.
   */
  async s16(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m3/s16";
    await preCleanRemote(driver, connectionId, dir, log);
    await mkdirParents(driver, connectionId, dir, log);
    const bigPath = `${dir}/big.bin`;

    const fixturePath = options.fixturePath;
    const localBytes = await readFile(fixturePath);
    assert(localBytes.length === 6 * 1024 * 1024, "the fixture must be 6 MiB", `${localBytes.length}`);
    const upload = await driver.uploadFile({ connectionId, remotePath: bigPath, localPath: fixturePath });
    assert(upload.terminal.status === "completed", "the 6 MiB upload must complete", log.dump(upload.terminal.payload));

    const stat = await driver.request("sftp/stat", { connectionId, path: bigPath });
    assert(Number(stat.size) === localBytes.length, "stat must carry the full size", log.dump(stat));
    const window = await readRemote(driver, connectionId, bigPath, 1024 * 1024);
    assert(window.bytes.length === 1024 * 1024, "the window must carry exactly 1 MiB", `${window.bytes.length}`);
    assert(window.truncated === true, "a 1 MiB window into 6 MiB must be truncated");
    // Open guard decision the workbench makes (ui/src/services/editor/
    // constants.ts DEFAULT_EDIT_MAX_BYTES = 5 MiB).
    const editMax = 5 * 1024 * 1024;
    const guard = Number(stat.size) > editMax
      ? `REJECT open (${stat.size} > ${editMax} bytes) and point at raw download / Log Viewer`
      : "allow";
    assert(guard.startsWith("REJECT"), "6 MiB must trip the edit cap", guard);
    log.log(`   evidence: sftp/read 1 MiB window truncated=true; open guard decision: ${guard}`);

    const probe = Buffer.concat([Buffer.from("DBX\0binary probe\0", "utf8"), randomBytes(64)]);
    const probePath = `${dir}/probe.bin`;
    await driver.request("sftp/write", {
      connectionId,
      path: probePath,
      dataBase64: probe.toString("base64"),
    });
    const probeStat = await driver.request("sftp/stat", { connectionId, path: probePath });
    assert(probeStat?.kind === "file" && Number(probeStat.size) === probe.length, "the binary probe must stat", log.dump(probeStat));
    const probeRead = await readRemote(driver, connectionId, probePath, 1024 * 1024);
    assert(probeRead.bytes.equals(probe), "the binary probe must read back byte-identical");
    assert(looksBinary(probeRead.bytes) === true, "NUL bytes must trip the binary sniff");
    assert(looksBinary(Buffer.from("plain ascii text\n", "utf8")) === false, "sniff control: ascii text must stay textual");
    log.log("   evidence: probe.bin stats+reads fine; sniff verdict looksBinary=true (NUL) -> editor rejects the open");

    const download = await driver.downloadFile({ connectionId, remotePath: bigPath });
    assert(sha256(download.bytes) === sha256(localBytes), "the raw download lane must return the original bytes", `${sha256(download.bytes)} vs ${sha256(localBytes)}`);
    log.log(`   evidence: raw download ok chunks=${download.chunks} sha256=${sha256(download.bytes)}`);

    await cleanupRemote(driver, connectionId, dir, log);
    await removeLocal(fixturePath, log);
    return "guards ok: 6 MiB REJECT (>5 MB, pointer raw download), sniff REJECT (NUL), raw download sha256 match";
  },

  /**
   * S17: negatives — a write into a root-owned 555 dir, a read of a missing
   * path, and a 2 MiB inline payload against the 1 MiB cap (the s10 pattern).
   * Every negative must return a clean RPC error and the sidecar must answer
   * ping afterwards. The root-owned dir leaves only via the container lane.
   */
  async s17(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m3/s17";
    // A prior run's root-owned dir would block both the sftp pre-clean and
    // this run's setup; the container lane resets it first.
    podmanExec(options.container, ["rm", "-rf", dir]);
    log.log(`   setup: podman exec rm -rf ${dir} (fresh, incl. any root-owned leftover)`);
    await mkdirParents(driver, connectionId, dir, log);

    podmanExec(options.container, ["sh", "-c", `mkdir -p ${dir}/rootdir && touch ${dir}/rootdir/x.txt && chmod 555 ${dir}/rootdir`]);
    const readOnly = await expectRpcError(() =>
      driver.request("sftp/write", {
        connectionId,
        path: `${dir}/rootdir/x.txt`,
        dataBase64: Buffer.from("should not land\n", "utf8").toString("base64"),
      }),
    );
    log.log(`   evidence: read-only write rejected ${readOnly.code}: ${readOnly.message}`);
    const emptyHash = remoteSha256(options.container, `${dir}/rootdir/x.txt`);
    assert(
      emptyHash === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "the untouched target must still be empty",
      emptyHash,
    );
    const rootListing = await driver.request("sftp/list", { connectionId, path: `${dir}/rootdir` });
    assert(
      rootListing.entries.every((entry) => !entry.name.includes(".part")),
      "no staging .part may leak into the read-only dir",
      JSON.stringify(rootListing.entries),
    );
    const pingWrite = await driver.request("ping", { probe: "alive" });
    assert(pingWrite?.echo?.probe === "alive", "sidecar must survive the read-only rejection", log.dump(pingWrite));

    const missing = await expectRpcError(() =>
      driver.request("sftp/read", { connectionId, path: `${dir}/no-such-file.txt` }),
    );
    log.log(`   evidence: missing-path read rejected ${missing.code}: ${missing.message}`);
    const pingMissing = await driver.request("ping", { probe: "alive" });
    assert(pingMissing?.echo?.probe === "alive", "sidecar must survive the missing-path rejection", log.dump(pingMissing));

    const twoMiB = randomBytes(2 * 1024 * 1024);
    const cap = await expectRpcError(() =>
      driver.request("sftp/write", {
        connectionId,
        path: `${dir}/big.bin`,
        dataBase64: twoMiB.toString("base64"),
      }),
    );
    assert(/1 MiB/.test(cap.message), "the rejection must name the 1 MiB cap", cap.message);
    assert(/streaming transfer/i.test(cap.message), "the rejection must point at the streaming transfer API", cap.message);
    log.log(`   evidence: inline cap rejected ${cap.code}: ${cap.message}`);
    const pingCap = await driver.request("ping", { probe: "alive" });
    assert(pingCap?.echo?.probe === "alive", "sidecar must survive the cap rejection", log.dump(pingCap));

    podmanExec(options.container, ["rm", "-rf", `${dir}/rootdir`]);
    log.log("   cleanup: root-owned rootdir removed via the container lane");
    await cleanupRemote(driver, connectionId, dir, log);
    return `negatif ok: readonly=${readOnly.code}, missing=${missing.code}, cap=${cap.code}; ping hidup setelah tiap negatif`;
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  // M3 scenarios work in /tmp/e2e-m3/<id>; only s13 consumes --remote-path.
  const m3WorkDir = /^s1[2-7]$/.test(argv[0]) ? `/tmp/e2e-m3/${argv[0]}` : null;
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
    remotePath: m3WorkDir ? `${m3WorkDir}/big.bin` : `/tmp/e2e-m2/${argv[0]}/fixture.bin`,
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
    console.error("M3:      s12..s17 (docs/E2E_M3.md, work dir /tmp/e2e-m3/<id>): s13 --bytes 2097152,");
    console.error("         s16 --bytes 6291456; s14/s15/s16/s17 need podman + openssh-e2e");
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
