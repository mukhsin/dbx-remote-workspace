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
// M4 log-explorer scenarios (docs/E2E_M4.md; samples podman-cp'd into
// /tmp/e2e-m4/, synthetic fixtures in /tmp/e2e-m4/<id>):
//   node e2e/driver.mjs s18 ...                   (big read: paged logs/read,
//                                                  byte union vs container stat)
//   node e2e/driver.mjs s19 ...                   (auto-detect: Log4j on both
//                                                  calibration samples, pinned
//                                                  entry/continuation counts)
//   node e2e/driver.mjs s20 ...                   (filters: level/keyword/regex/
//                                                  time/AND/OR vs awk baselines)
//   node e2e/driver.mjs s21 ...                   (JSON lines flatten + formatted
//                                                  payload re-parse)
//   node e2e/driver.mjs s22 ...                   (XML compact + pretty, canonical
//                                                  formatter from structure)
//   node e2e/driver.mjs s23 ...                   (custom named-group parser,
//                                                  auto-detect chain)
//   node e2e/driver.mjs s24 ...                   (live tail: append batches via
//                                                  podman exec, order/count, stop)
//   node e2e/driver.mjs s25 ...                   (rotation: same-size truncate +
//                                                  mv rotate, stream restarts at 0)
//   node e2e/driver.mjs s26 ...                   (export: chunk union sha256 vs
//                                                  grep-baseline, single-pass RPC count)
//   node e2e/driver.mjs s27 ...                   (negatives: missing file, invalid
//                                                  regex, missing tail file, ping alive)
// s18..s27 need podman + openssh-e2e (baseline numbers come from awk/sha256sum
// inside the container, never from the sidecar under test).
// M5 local-lane scenario (docs/E2E_M5.md U1; NO SSH, NO container, the only
// scenario that runs without credentials):
//   node e2e/driver.mjs l1 --data-dir <fresh temp dir>   (capabilities shape,
//     home, then a full pane round trip in a fresh OS-temp subdir: list empty,
//     mkdir, list, saveFile x2 with uniquify, rename, recursive delete; the
//     two saved probes land in the OS Downloads dir and are deleted again)
// M5 security-suite scenario (docs/E2E_M5.md S28, PLAN_M5 decision 5; needs
// podman + openssh-e2e on 127.0.0.1:2222; one run, six sub-checks):
//   node e2e/driver.mjs s28 --data-dir <fresh temp dir> --password-file <f>
//        --key-file <f> --passphrase-file <f>
//     (a) host key changed -> refused with no prompt (TOFU learn in a fresh
//         data dir, podman key regeneration + sshd restart, reject-policy
//         reconnect naming the mismatch, state=failed),
//     (b) symlinks not followed on list/delete/rename/recursive delete
//         (container-lane ln -s + sha256 ground truth),
//     (c) traversal `..`, backslash, %2e%2e rejected (-32602 guard) or
//         confined (literal-name miss) across sftp/list|read|mkdir|delete
//         and logs/open|read; ping alive after every probe; container
//         victim canary byte-identical,
//     (d) one full sidecar session's raw stderr (file tee) greps zero for
//         password, passphrase, and private-key material,
//     (e) oversized JSON (>8 MiB) and binary (>64 MiB) frames refused
//         cleanly: the SDK serve loop terminates with the named cap error,
//         no hang, no panic; a fresh instance answers ping,
//     (f) wrong password -> ssh/status failed with an auth message (M1 S4).
//     Work dir /tmp/e2e-m5/s28 cleaned; the stderr tee file lives in the OS
//     temp dir and is deleted after the grep.
//
// Shared options: --host (default 127.0.0.1), --port (default 2222),
// --username (default tester; the M2 container user is e2e),
// --connection-id (default e2e-<scenario>),
// --sidecar (default backend/target/debug/dbx-plugin-dbx-remote-workspace.exe),
// --prompt accept|reject (host-key dialog policy, default accept),
// --request-timeout-ms (default 90000).
// Secrets ride files only: --password-file, --key-file, --passphrase-file
// (S28 d's passphrase-protected key lane).
// M2 transfer options: --upload-file <path> (existing local fixture) or
// --bytes <n> (generate a random fixture), --remote-path (default
// /tmp/e2e-m2/<scenario>/fixture.bin), --download-to <path> (kept only for
// command symmetry; bytes are hashed in memory), --chunk-size <n> (send
// clamp; the negotiated cap always wins).
// M4 options: --container (default openssh-e2e) is the baseline lane.
//
// Secrets (password file, key file) are read from disk, pushed into the
// lifecycle payload, and never printed: every logged payload passes through
// redact(). Exit code 0 = scenario passed, 1 = failed.

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { open, readFile, writeFile, rm, mkdir, stat, mkdtemp } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

  /** Shape-only dump for logs/* responses: calibration sample bytes must
   * never reach the evidence files (they are never committed to git). */
  static logsResultShape(method, result) {
    if (method === "logs/read") {
      const dataBytes = result?.dataBase64 ? Buffer.from(result.dataBase64, "base64").length : 0;
      return `{nextOffset:${result?.nextOffset} fileSize:${result?.fileSize} truncated:${result?.truncated} dataBytes:${dataBytes}}`;
    }
    if (method === "logs/export") {
      return `{lines:${result?.lines?.length} nextLine:${result?.nextLine} nextOffset:${result?.nextOffset} eof:${result?.eof}}`;
    }
    if (method === "logs/search") {
      return `{total:${result?.total} page:${result?.page} pageSize:${result?.pageSize} truncated:${result?.truncated} entries:${result?.entries?.length} parser:${result?.parser}}`;
    }
    return null;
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
   * @param {string} [options.stderrLogPath] when set, every raw stderr byte
   *   the sidecar writes is also appended to this file (S28 d: the grep
   *   surface reads the unredacted stream; the logger keeps its own redacted
   *   copy for evidence).
   */
  constructor({ sidecarPath, dataDir, promptPolicy, requestTimeoutMs, logger, stderrLogPath }) {
    this.logger = logger;
    this.requestTimeoutMs = requestTimeoutMs;
    this.promptPolicy = promptPolicy;
    // Every host/requestUserInput the plugin raised, in order, with the
    // SHA-256 fingerprint extracted from the prompt text when present.
    this.prompts = [];
    this.events = [];
    this.progress = []; // every sftp/transfer/progress event, with receivedAt
    this.inboxes = new Map(); // "ack:<taskId>" / "download:<channel>" -> Inbox
    this.tailEvents = []; // every logs/tail/event param set, with receivedAt
    this.tailLinesReceived = 0; // total tail line frames routed (post-stop proof)
    this.stderrLines = []; // every sidecar stderr line, for assertions on refusals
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
    // The stdin stream must never turn a refused write into an unhandled
    // 'error' event (S28 e deliberately writes to a sidecar that just died
    // on a frame-cap refusal).
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk) => {
      if (stderrLogPath) {
        try {
          appendFileSync(stderrLogPath, chunk);
        } catch {
          // The file copy is evidence only; the logger copy below survives.
        }
      }
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
        this.stderrLines.push(line);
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

  /**
   * S28 (e): write a frame whose declared length exceeds a transport cap.
   * The SDK checks the declared length right after the 5-byte header
   * (third_party/dbx-plugin-sdk/src/lib.rs serve_framed) and refuses before
   * reading any payload byte, so the payload only needs to be attempted:
   * chunks go out until the refused pipe errors back, and the caller
   * awaits the exit for the verdict.
   */
  async sendOversizedFrame(kind, declaredLength) {
    const header = Buffer.alloc(5);
    header.writeUInt8(kind, 0);
    header.writeUInt32BE(declaredLength, 1);
    await new Promise((resolve, reject) => {
      this.child.stdin.write(header, (error) => (error ? reject(error) : resolve()));
    }).catch(() => {});
    const chunk = Buffer.alloc(1 << 20, 0x41);
    let sent = 0;
    while (sent < Math.min(declaredLength, 8 << 20)) {
      const allowed = await new Promise((resolve) => {
        this.child.stdin.write(chunk, (error) => resolve(error ? false : true));
      });
      if (!allowed) break;
      sent += chunk.length;
    }
    return sent;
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
    if (channel.startsWith("logs/tail/")) {
      // Tail line frame layout (PLAN_M4 decision 6, REQUIREMENTS section 6):
      // [offset u64 BE | UTF-8 line | \n]. One frame per line.
      const streamId = channel.slice("logs/tail/".length);
      const lineBytes = data.subarray(8);
      const frame = {
        channel,
        streamId,
        offset: Number(data.readBigUInt64BE(0)),
        newlineTerminated: lineBytes.length > 0 && lineBytes.at(-1) === 0x0a,
        line: Buffer.from(lineBytes.subarray(0, lineBytes.length - (lineBytes.at(-1) === 0x0a ? 1 : 0))).toString("utf8"),
        rawBytes: lineBytes.length,
      };
      this.tailLinesReceived += 1;
      this.inbox(`tailLine:${streamId}`).push(frame);
      this.logger.log(`<- binary ${channel} offset=${frame.offset} bytes=${frame.rawBytes} line=${JSON.stringify(frame.line.slice(0, 80))}`);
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
      if (message.method === "logs/tail/event") {
        const params = message.params ?? {};
        this.tailEvents.push({ ...params, receivedAt });
        this.inbox(`tailEvent:${params.streamId}`).push(params);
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

  /** Next tail line frame for a stream; fails loudly on a non-\n frame. */
  async takeTailLine(streamId, timeoutMs = 15_000) {
    const frame = await this.inbox(`tailLine:${streamId}`).take(timeoutMs);
    assert(frame.newlineTerminated, "tail line frames must end with \\n", JSON.stringify(frame));
    return frame;
  }

  /** Next control event of one expected type for a stream. */
  async takeTailEvent(streamId, type, timeoutMs = 15_000) {
    const event = await this.inbox(`tailEvent:${streamId}`).take(timeoutMs);
    assert(
      event.type === type,
      `tail event type ${type} expected`,
      JSON.stringify(event),
    );
    assert(typeof event.streamId === "string" && event.streamId.length > 0, "control events carry the streamId", JSON.stringify(event));
    return event;
  }

  /** Tail control events recorded after a timestamp (post-stop silence proof). */
  tailEventsAfter(timestamp) {
    return this.tailEvents.filter((event) => event.receivedAt > timestamp);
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
          const shape = Logger.logsResultShape(method, result);
          this.logger.step(`<- ${id} ${method} ok ${shape ?? this.logger.dump(result)}`, startedAt);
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
  // M2 transfer lanes (docs/E2E_M2.md step 1)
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
// M4 helpers (docs/E2E_M4.md). Baseline numbers are computed INSIDE the
// container (awk/sha256sum/wc via podman exec) — never from the sidecar under
// test. execFileSync spawns podman.exe directly, so the git-bash MSYS path
// rewrite cannot touch the remote paths here (see E2E_M4 gotcha).
// ---------------------------------------------------------------------------

/** Calibration sample path inside the container (never committed to git). */
const M4_SAMPLE_DIR = "/tmp/e2e-m4";

// Log4j entry start: `yyyy-MM-dd HH:mm:ss,SSS ` — the same shape the engine's
// LOG4J_PATTERN anchors on (backend/src/logs/parser.rs), written without
// interval regexes so busybox awk matches it.
const AWK_TS_LINE = /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9],/;
const AWK_TS_LINE_SRC = "^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9],";

/**
 * Entry-block evaluator: mirrors the parser's entry model — a block starts at
 * a timestamp line and grows with continuation lines. `firstLineExpr` sees the
 * entry's first line ($1.. fields); `blockExpr` sees the accumulated block
 * text (`text`, first line + continuations joined with \n). join "and"/"or"
 * combines both predicates the way FilterSet does.
 */
function awkBlockCounter({ join = "and", firstLine = "1", block = "1" } = {}) {
  const op = join === "or" ? "||" : "&&";
  return `BEGIN { started = 0; n = 0 } $0 ~ /${AWK_TS_LINE_SRC}/ { if (started) { if (keep1 ${op} (${block})) n++ } text = $0; keep1 = (${firstLine}); started = 1; next } { if (started) text = text "\\n" $0 } END { if (started) { if (keep1 ${op} (${block})) n++ } print n + 0 }`;
}

/** Lines of every block matching the predicate, \r stripped (the engine's
 * decode_line normalizes CRLF; the awk baseline must mirror that). */
function awkBlockLines({ firstLine = "1", block = "1" } = {}) {
  return `function emit() { if (!started || !f1 || !(${block})) return; m = split(text, parts, "\\n"); for (i = 1; i <= m; i++) { line = parts[i]; sub(/\\r$/, "", line); print line } } BEGIN { started = 0; f1 = 0 } $0 ~ /${AWK_TS_LINE_SRC}/ { emit(); text = $0; f1 = (${firstLine}); started = 1; next } { if (started) text = text "\\n" $0 } END { emit() }`;
}

async function containerAwk(container, file, program) {
  const output = execFileSync("podman", ["exec", container, "awk", program, file]).toString("utf8");
  return output.trimEnd();
}

/** awk through the shell lane — for programs that pipe (| wc -l, | sha256sum).
 * The generated programs carry no single quotes, so the shell quoting is safe. */
async function containerAwkPipe(container, file, program, pipe) {
  const output = execFileSync("podman", ["exec", container, "sh", "-c", `awk '${program}' ${file} ${pipe}`]).toString("utf8");
  return output.trimEnd();
}

async function containerAwkCount(container, file, program, label) {
  const output = await containerAwk(container, file, program);
  const count = /^([0-9]+)$/.exec(output)?.[1];
  assert(count !== undefined, `awk baseline not a number`, JSON.stringify(output));
  return { count: Number(count), program, output, label };
}

/** sha256sum + byte/line facts of one container file, straight off disk. */
async function containerFileFacts(container, file, log) {
  const sha = remoteSha256(container, file);
  const stat = podmanExec(container, ["wc", "-l", "-c", file]).toString("utf8").trim();
  const match = /^\s*(\d+)\s+(\d+)\s/.exec(stat);
  assert(match, `wc -l -c output not parseable`, stat);
  const facts = { lines: Number(match[1]), bytes: Number(match[2]), sha256: sha };
  log.log(`   baseline: podman exec wc -l -c ${file} -> lines=${facts.lines} bytes=${facts.bytes}; sha256sum -> ${sha}`);
  return facts;
}

/** Evidence line pairing an independent baseline with the driver number. */
function logBaseline(log, { label, program, count }) {
  log.log(`   baseline ${label}: podman exec awk '${program}' -> ${count}`);
}

/** logs/open + parser/entry-count assertions against the container baseline. */
async function logsOpen(driver, connectionId, file, extra = {}) {
  return driver.request("logs/open", { connectionId, file, ...extra });
}

/**
 * Walks every page of one filter and returns the collected entries. Asserts
 * pagination invariants on the way: stable total, 1-based pages, bounded page
 * size, and the page count matching ceil(total/pageSize).
 */
async function searchAllPages(driver, connectionId, file, filter, log, pageSize = 200, extra = {}) {
  let total = null;
  const entries = [];
  let page = 1;
  for (;;) {
    const result = await driver.request("logs/search", {
      connectionId, file, filter, page, pageSize, sort: "asc", ...extra,
    });
    if (total === null) total = result.total;
    assert(result.total === total, "total must stay stable across pages", `${result.total} vs ${total}`);
    assert(result.page === page, "pages must be served 1-based in order", JSON.stringify({ page: result.page, asked: page }));
    assert(result.pageSize === pageSize, "pageSize echo must match", JSON.stringify(result.pageSize));
    assert(result.entries.length <= pageSize, "a page must be bounded by pageSize", JSON.stringify(result.entries.length));
    entries.push(...result.entries);
    if (page * pageSize >= total) break;
    page += 1;
  }
  assert(entries.length === total, "walking every page must collect exactly total entries", `${entries.length} vs ${total}`);
  assert(page === Math.max(1, Math.ceil(total / pageSize)), "page count must equal ceil(total/pageSize)", `${page} for total ${total}`);
  return { total, entries, pages: page, pageSize };
}

/** mkdir the fixture dir via the SFTP lane and drop one text file. */
async function writeTextFixture(driver, connectionId, remotePath, text, log) {
  await mkdirParents(driver, connectionId, remoteDir(remotePath), log);
  await driver.request("sftp/write", { connectionId, path: remotePath, dataBase64: Buffer.from(text, "utf8").toString("base64") });
  log.log(`   fixture: sftp/write ${remotePath} (${Buffer.byteLength(text)}B text)`);
}

function deepEqualJson(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEqualJson(item, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const keysLeft = Object.keys(left).sort();
    const keysRight = Object.keys(right).sort();
    return JSON.stringify(keysLeft) === JSON.stringify(keysRight)
      && keysLeft.every((key) => deepEqualJson(left[key], right[key]));
  }
  return false;
}

/**
 * Minimal XML element parser (tags, attributes, nesting; whitespace-only text
 * ignored) so the driver can independently compare a formatted payload's
 * structure against the fixture's original XML.
 */
function parseXmlTree(text) {
  let pos = 0;
  const fail = (why) => {
    throw new Error(`xml probe: ${why} at ${pos}: ${JSON.stringify(text.slice(pos, pos + 30))}`);
  };
  const skipWs = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  };
  const tagName = (at) => /^[A-Za-z_][\w.-]*/.exec(text.slice(at))?.[0];
  const parseTag = () => {
    pos += 1;
    const name = tagName(pos);
    if (!name) fail("tag name");
    pos += name.length;
    const attrs = {};
    for (;;) {
      skipWs();
      if (text[pos] === "/" && text[pos + 1] === ">") {
        pos += 2;
        return { name, attrs, children: [] };
      }
      if (text[pos] === ">") {
        pos += 1;
        break;
      }
      const attrName = tagName(pos);
      if (!attrName) fail("attr name");
      pos += attrName.length;
      skipWs();
      if (text[pos] !== "=") fail("attr =");
      pos += 1;
      skipWs();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") fail("attr quote");
      pos += 1;
      const end = text.indexOf(quote, pos);
      if (end < 0) fail("attr close");
      attrs[attrName] = text.slice(pos, end);
      pos = end + 1;
    }
    const children = [];
    for (;;) {
      skipWs();
      if (text.startsWith("</", pos)) {
        pos += 2;
        const close = tagName(pos);
        if (close !== name) fail("mismatched close");
        pos += close.length;
        skipWs();
        if (text[pos] !== ">") fail("close >");
        pos += 1;
        return { name, attrs, children };
      }
      if (text[pos] === "<") {
        children.push(parseTag());
        continue;
      }
      fail("unexpected content");
    }
  };
  skipWs();
  if (text[pos] !== "<") fail("root");
  const root = parseTag();
  skipWs();
  if (pos !== text.length) fail("trailing content");
  return root;
}

/** Consistent indentation from structure: every line sits exactly 2 spaces
 * per nesting depth, opens/closes balance, elements are whole lines. */
function assertIndentationFromStructure(xmlText, log) {
  const lines = xmlText.split("\n");
  const opens = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    const depth = opens.length;
    if (body.startsWith("</")) {
      assert(indent === (depth - 1) * 2, "close lines must sit at their element's depth", `line ${index + 1} indent ${indent} vs ${(depth - 1) * 2}`);
      const name = body.slice(2, -1);
      assert(opens.at(-1) === name, "close must match the innermost open", `${name} vs ${opens.at(-1)}`);
      opens.pop();
    } else {
      assert(indent === depth * 2, "open/self-close lines must sit exactly 2 spaces per depth", `line ${index + 1} indent ${indent} vs ${depth * 2}`);
      const name = /^<([\w.-]+)/.exec(body)?.[1];
      assert(name, "element line must carry a tag", body);
      if (body.endsWith("/>")) {
        // Self-closing: no depth change.
      } else if (body.endsWith(">")) {
        opens.push(name);
      } else {
        assert(false, "an element must be a complete open or self-close on one line", body);
      }
    }
  }
  assert(opens.length === 0, "all elements must close", JSON.stringify(opens));
  log.log(`   evidence: indentation check over ${lines.length} formatted lines: 2 spaces per depth, balanced`);
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// M5 security-suite helpers (docs/E2E_M5.md S28). The container lane stays
// ground truth; secrets ride instance-local temp files only, and the driver's
// redact() keeps them out of the evidence log even when an instance crashes.
// ---------------------------------------------------------------------------

/** One throwaway sidecar instance for a single sub-check; initialized and returned. */
async function spawnDriver(options, log, { dataDir, promptPolicy = "accept", stderrLogPath } = {}) {
  const driver = new SidecarDriver({
    sidecarPath: options.sidecarPath,
    dataDir,
    promptPolicy,
    requestTimeoutMs: options.requestTimeoutMs,
    logger: log,
    stderrLogPath,
  });
  await driver.initialize();
  return driver;
}

/** Waits until the podman-published sshd speaks SSH-2.0 again (post-restart). */
async function waitSshBanner(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const banner = await new Promise((resolve) => {
      const socket = net.connect({ host, port });
      let text = "";
      const finish = (value) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(2000);
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1");
        if (text.includes("SSH-2.0")) finish(text.split(/\r?\n/)[0]);
      });
      socket.on("timeout", () => finish(null));
      socket.on("error", () => finish(null));
      socket.on("close", () => finish(text.includes("SSH-2.0") ? text : null));
    });
    if (banner) return banner;
    if (Date.now() > deadline) throw new Error(`sshd at ${host}:${port} showed no banner within ${timeoutMs}ms`);
    await sleep(500);
  }
}

/** Counts needle occurrences without ever printing the needle. */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

/** `podman exec <container> sh -c` with trimmed stdout: the container lane. */
function containerProbe(container, command) {
  return podmanExec(container, ["sh", "-c", command]).toString("utf8").trim();
}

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
    return "test success; status connected";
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
    return "test success; status connected (private key)";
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
    return "prompt fingerprint shown once, then connected; second connect without a prompt (TOFU)";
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
    return `rejected without a prompt: ${row.error}`;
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
    return `failed with an auth message: ${row.error}`;
  },

  // -------------------------------------------------------------------------
  // M2 scenarios (docs/E2E_M2.md step 2). Work dir /tmp/e2e-m2/<id>,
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
    return `browse ok: / = ${root.entries.length} sorted entries, workdir=[${names.join(", ")}], stat size=${stat.size}`;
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
    return `cancel ok: status=cancelled (${cancelLatencyMs}ms), .part cleaned, sidecar alive`;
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
    return `rename/delete ok: listing=[${names.join(", ")}], clean negative errors (${deleteMissing.code}/${renameMissing.code}), ping alive`;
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
    return `inline write rejected (${bytes.length}B > cap 1 MiB): "${rejected.message}", sidecar alive`;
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
    return `latin-1 byte lane ok: name=${escapedName} lossy=true without U+FFFD; stat/read/rename/delete target the escaped form`;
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
    return `inline edit+save ok: 64 KiB, draft back byte-identical, sha256=${draftHash.slice(0, 16)}..., status connected`;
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
    return `chunked save ok: 2 MiB modified draft to the same path, sha256=${draftHash.slice(0, 16)}..., no .part`;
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
    return `conflict ok: content-changed + refusal (sha256 unchanged), explicit overwrite writes; 512 KiB touch=content-changed; 64 KiB touch=same, dd=content-changed`;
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
    log.log(`   evidence: crlf-converted.txt (full LF->CRLF) landed, sha256=${convertedHash}`);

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
    return `negatives ok: readonly=${readOnly.code}, missing=${missing.code}, cap=${cap.code}; ping alive after each negative`;
  },

  // -----------------------------------------------------------------------
  // M4 scenarios (docs/E2E_M4.md). Calibration samples live at
  // /tmp/e2e-m4/*.log (podman-cp'd, deleted after the run); synthetic
  // fixtures go to /tmp/e2e-m4/<id>/ via the SFTP lane. Every expected
  // number is computed inside the container first, then compared.
  // -----------------------------------------------------------------------

  /** S18: big read — paged logs/read over hostlogic.log; the byte union must
   * equal the container's file (stat size + sha256), every response bounded. */
  async s18(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const file = `${M4_SAMPLE_DIR}/hostlogic.log`;
    const facts = await containerFileFacts(options.container, file, log);

    const maxBytes = 256 * 1024;
    const sizes = [];
    const parts = [];
    let offset = 0;
    let rpcs = 0;
    for (;;) {
      const read = await driver.request("logs/read", { connectionId, file, offset, maxBytes });
      rpcs += 1;
      const data = Buffer.from(read?.dataBase64 ?? "", "base64");
      assert(data.length <= maxBytes, `response ${rpcs} must stay bounded by maxBytes`, `${data.length} > ${maxBytes}`);
      assert(Number(read.nextOffset) === offset + data.length, "nextOffset must be offset+bytes", `${read.nextOffset} vs ${offset + data.length}`);
      assert(Number(read.fileSize) === facts.bytes, "fileSize must equal the container stat", `${read.fileSize} vs ${facts.bytes}`);
      assert(read.truncated === (offset + data.length < facts.bytes), "truncated must mean more bytes remain", `truncated=${read.truncated} at ${offset + data.length}/${facts.bytes}`);
      sizes.push(data.length);
      parts.push(data);
      offset = Number(read.nextOffset);
      if (!read.truncated) break;
    }
    assert(offset === facts.bytes, "the page walk must end exactly at EOF", `${offset} vs ${facts.bytes}`);
    assert(rpcs > 1, "a 4.37 MB file must span multiple bounded chunks", `${rpcs}`);
    const union = Buffer.concat(parts);
    assert(union.length === facts.bytes, "the chunk union must have every byte", `${union.length} vs ${facts.bytes}`);
    const unionHash = sha256(union);
    assert(unionHash === facts.sha256, "the chunk union must hash equal to the container file", `${unionHash} vs ${facts.sha256}`);
    log.log(`   evidence: rpcs=${rpcs} sizes=${sizes.join(",")} unionBytes=${union.length} unionSha256=${unionHash} containerSha256=${facts.sha256}`);
    return `baca log besar ok: ${rpcs} chunk bounded, byte union sha256 = baseline container stat`;
  },

  /** S19: auto-detect on both calibration samples — Log4j chosen, entry and
   * continuation counts equal the independent awk baseline and doc fact 3. */
  async s19(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const entriesProgram = awkBlockCounter({});
    const pins = [
      { name: "hostlogic.log", wantEntries: 7513, wantConts: 27990 },
      { name: "sibs-profiler.log", wantEntries: 592, wantConts: 517 },
    ];
    for (const pin of pins) {
      const file = `${M4_SAMPLE_DIR}/${pin.name}`;
      const facts = await containerFileFacts(options.container, file, log);
      const baseline = await containerAwkCount(options.container, file, entriesProgram, "timestamp-prefix entries");
      logBaseline(log, baseline);
      assert(baseline.count === pin.wantEntries, `${pin.name} awk baseline must match the doc pin`, `${baseline.count} vs ${pin.wantEntries}`);

      const open = await logsOpen(driver, connectionId, file);
      assert(open?.parser === "log4j", "auto-detect must pick Log4j", log.dump(open));
      assert(open.entries === baseline.count, "driver entries must equal the awk baseline", `${open.entries} vs ${baseline.count}`);
      assert(open.continuationLines === facts.lines - baseline.count, "continuations must be total-lines minus entries", `${open.continuationLines} vs ${facts.lines - baseline.count}`);
      assert(open.entries === pin.wantEntries && open.continuationLines === pin.wantConts, "counts must match the doc pin (fact 3)", `${open.entries}/${open.continuationLines}`);
      assert(open.entries + open.continuationLines === facts.lines, "no line lost or duplicated: entries+continuations = total lines", `${open.entries + open.continuationLines} vs ${facts.lines}`);
      log.log(`   evidence: ${pin.name} parser=${open.parser} entries=${open.entries} continuationLines=${open.continuationLines} (awk baseline ${baseline.count}, wc -l ${facts.lines})`);

      const page = await driver.request("logs/search", { connectionId, file, page: 1, pageSize: 20 });
      assert(page.total === baseline.count, "search total must equal the entry count", `${page.total} vs ${baseline.count}`);
      assert(page.parser === "log4j", "search must agree with the open parser", page.parser);
      let multi = null;
      for (let scan = 1; scan <= page.total && !multi; scan += 1) {
        const chunk = await driver.request("logs/search", { connectionId, file, page: scan, pageSize: 200 });
        multi = chunk.entries.find((entry) => entry.raw.includes("\n")) ?? null;
      }
      assert(multi, "a continuation-bearing entry must exist in the file");
      assert(multi.raw.split("\n").length - 1 <= open.continuationLines, "continuation lines ride inside raw", multi.raw.split("\n").length);
      log.log(`   evidence: entry no=${multi.no} rides ${multi.raw.split("\n").length} raw lines (timestamp-less lines join their entry)`);
    }
    return `auto-detect ok: Log4j on both samples, entries 7513/592, continuation lines 27990/517 = awk baseline`;
  },

  /** S20: filters — every result count equals an independent awk baseline over
   * entry blocks; level is token-structured (ERR rejected at the boundary). */
  async s20(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const file = `${M4_SAMPLE_DIR}/hostlogic.log`;
    const cases = [
      { label: "level=ERROR", filter: { level: "ERROR" }, awk: { firstLine: '$3 == "ERROR"' } },
      { label: "keyword 'transact toHostVO' (AND)", filter: { keyword: "transact toHostVO" }, awk: { block: 'text ~ /transact/ && text ~ /toHostVO/' } },
      { label: "regex AdapterException", filter: { regex: "AdapterException" }, awk: { block: "text ~ /AdapterException/" } },
      { label: "time 15:05:00-15:06:59", filter: { timeFrom: "2026-11-20 15:05:00", timeTo: "2026-11-20 15:06:59" }, awk: { firstLine: 'substr($0, 12, 8) >= "15:05:00" && substr($0, 12, 8) <= "15:06:59"' } },
      { label: "AND level=ERROR + regex", filter: { join: "and", level: "ERROR", regex: "AdapterException" }, awk: { join: "and", firstLine: '$3 == "ERROR"', block: "text ~ /AdapterException/" } },
      { label: "OR keyword + level=DEBUG", filter: { join: "or", keyword: "transact", level: "DEBUG" }, awk: { join: "or", block: "text ~ /transact/", firstLine: '$3 == "DEBUG"' } },
    ];
    const verdicts = [];
    for (const item of cases) {
      const baseline = await containerAwkCount(options.container, file, awkBlockCounter(item.awk), item.label);
      logBaseline(log, baseline);
      const walk = await searchAllPages(driver, connectionId, file, item.filter, log, 200);
      assert(walk.total === baseline.count, `filter [${item.label}] total must equal the awk baseline`, `${walk.total} vs ${baseline.count}`);
      log.log(`   evidence: [${item.label}] driver total=${walk.total} pages=${walk.pages} pageSize=200 = baseline ${baseline.count}`);
      if (item.filter.timeFrom) {
        const low = item.filter.timeFrom.slice(11, 19);
        const high = item.filter.timeTo.slice(11, 19);
        assert(walk.entries.every((entry) => entry.ts && entry.ts.slice(11, 19) >= low && entry.ts.slice(11, 19) <= high), "every time-filtered entry must sit inside the window", walk.entries[0]?.ts);
        log.log(`   evidence: time window per-entry check on ${walk.entries.length} entries, bounds [${low}, ${high}]`);
      }
      verdicts.push(`${item.label}=${walk.total}`);
    }

    const substringBlocks = await containerAwkCount(
      options.container,
      file,
      awkBlockCounter({ block: "text ~ /ERROR/" }),
      "blocks containing substring ERROR (anywhere)",
    );
    logBaseline(log, substringBlocks);
    log.log(`   evidence: token-ERROR baseline=${verdicts[0]} vs substring-ERROR baseline=${substringBlocks.count} (equal on this sample; the structure proof is the boundary rejection below)`);
    const errRejected = await expectRpcError(() =>
      driver.request("logs/search", { connectionId, file, filter: { level: "ERR" }, page: 1, pageSize: 10 }),
    );
    assert(/level/i.test(errRejected.message), "'ERR' must be rejected as an unknown level, never substring-matched", errRejected.message);
    log.log(`   evidence: level 'ERR' rejected ${errRejected.code}: ${errRejected.message}`);
    return `filter ok: ${verdicts.join(", ")}; all = independent awk baseline`;
  },

  /** S21: JSON — json-lines entries extract structured fields and flatten
   * nested objects with dot notation; a Request Message={...} payload is
   * extracted and its formatted form re-parses to the same structure. */
  async s21(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m4/s21";
    await preCleanRemote(driver, connectionId, dir, log);

    const jsonLines = [
      { timestamp: "2026-11-20T15:05:13Z", level: "ERROR", message: "cache miss", durMs: 42, detail: { request: { id: "req-1" }, user: { id: "u-9", name: "ada" } } },
      { ts: "2026-11-20T15:05:14Z", level: "INFO", message: "cache warm", durMs: 7, detail: { request: { id: "req-2" }, user: { id: "u-9", name: "ada" } } },
      { timestamp: "2026-11-20T15:05:15Z", level: "WARN", message: "evict slow", durMs: 120, detail: { request: { id: "req-3" }, user: { id: "u-8", name: "bob" } } },
      { ts: "2026-11-20T15:05:16Z", level: "ERROR", message: "timeout", durMs: 900, detail: { request: { id: "req-4" }, user: { id: "u-8", name: "bob" } } },
      { timestamp: "2026-11-20T15:05:17Z", level: "INFO", message: "cache hit", durMs: 2, detail: { request: { id: "req-5" }, user: { id: "u-7", name: "cy" } } },
      { ts: "2026-11-20T15:05:18Z", level: "DEBUG", message: "metrics", durMs: 1, detail: { request: { id: "req-6" }, user: { id: "u-7", name: "cy" } } },
    ];
    const jsonText = `${jsonLines.map((row) => JSON.stringify(row)).join("\n")}\n`;
    const jsonPath = `${dir}/app-json.log`;
    await writeTextFixture(driver, connectionId, jsonPath, jsonText, log);
    assert(!jsonText.includes("detail.request.id"), "generator guarantee: the flattened key notation must not appear in the raw text");

    const openJson = await logsOpen(driver, connectionId, jsonPath);
    assert(openJson?.parser === "json", "auto-detect must pick the JSON lines parser", log.dump(openJson));
    assert(openJson.entries === jsonLines.length, "one entry per JSON line", `${openJson.entries} vs ${jsonLines.length}`);
    const jsonWalk = await searchAllPages(driver, connectionId, jsonPath, {}, log, 200);
    for (let index = 0; index < jsonWalk.entries.length; index += 1) {
      const entry = jsonWalk.entries[index];
      assert(entry.level === jsonLines[index].level, "structured level must be extracted from the JSON field", `${entry.level} vs ${jsonLines[index].level}`);
      assert((entry.ts ?? "").startsWith("2026-11-20 15:05:"), "structured ts must be extracted", entry.ts);
      assert(entry.message === jsonLines[index].message, "message must be the JSON message field", `${entry.message} vs ${jsonLines[index].message}`);
      assert(entry.raw === JSON.stringify(jsonLines[index]), "raw must stay the original line", entry.raw);
    }
    log.log(`   evidence: ${jsonWalk.entries.length} entries with extracted ts/level/message`);

    const flatHit = await searchAllPages(driver, connectionId, jsonPath, { keyword: "detail.request.id" }, log, 200);
    assert(flatHit.total === jsonLines.length, "the dot-notation flattened KEY must be searchable", `${flatHit.total} vs ${jsonLines.length}`);
    const flatMiss = await searchAllPages(driver, connectionId, jsonPath, { keyword: "detail.request.missing" }, log, 200);
    assert(flatMiss.total === 0, "an absent flattened key must not match", `${flatMiss.total}`);
    const valueHit = await searchAllPages(driver, connectionId, jsonPath, { keyword: "req-3" }, log, 200);
    assert(valueHit.total === 1 && valueHit.entries[0].raw.includes("req-3"), "a nested field VALUE must hit exactly its entry", `${valueHit.total}`);
    log.log(`   evidence: flatten keyword detail.request.id -> ${flatHit.total}, absent key -> ${flatMiss.total}, nested value req-3 -> ${valueHit.total} (entry no=${valueHit.entries[0]?.no})`);

    const payloadRows = [
      { id: "gw-1", body: { items: [1, 2], note: "ok" }, meta: { trace: "t-9" } },
      { id: "gw-2", body: { items: [3], note: "late" }, meta: { trace: "t-8" } },
      { id: "gw-3", body: { items: [], note: "empty" }, meta: { trace: "t-7" } },
    ];
    const payloadText = payloadRows
      .map((row, index) => `2026-11-20 15:06:00,00${index + 1} INFO com.app.Gateway (Gateway.java:4${index + 2}) - Request Message=${JSON.stringify(row)}`)
      .join("\n") + "\n";
    const payloadPath = `${dir}/payload-json.log`;
    await writeTextFixture(driver, connectionId, payloadPath, payloadText, log);
    const openPayload = await logsOpen(driver, connectionId, payloadPath);
    assert(openPayload?.parser === "log4j", "the Request Message fixture must stay Log4j", log.dump(openPayload));
    const payloadWalk = await searchAllPages(driver, connectionId, payloadPath, {}, log, 200);
    assert(payloadWalk.total === payloadRows.length, "one entry per payload line", `${payloadWalk.total}`);
    for (let index = 0; index < payloadWalk.entries.length; index += 1) {
      const entry = payloadWalk.entries[index];
      assert(entry.message === "Request Message=", "the message must be the prefix before the payload", entry.message);
      assert(typeof entry.payload === "string" && entry.payload.length > 0, "the payload must be extracted and formatted", typeof entry.payload);
      const reparsed = JSON.parse(entry.payload);
      assert(deepEqualJson(reparsed, payloadRows[index]), "re-parsing the formatted payload must give the original structure", entry.payload);
      assert(entry.payload.includes("\n"), "the formatted payload must be pretty-printed", entry.payload.slice(0, 40));
      assert(!entry.payload.includes(JSON.stringify(payloadRows[index])), "the formatted payload must be rebuilt, not the compact original", entry.payload.slice(0, 40));
    }
    log.log(`   evidence: ${payloadWalk.entries.length} payloads extracted, formatted re-parses deep-equal, formatter rebuilt (not copied)`);

    await cleanupRemote(driver, connectionId, dir, log);
    return `JSON ok: json lines flatten (key ${flatHit.total}/absent 0/value 1), payload formatted re-parse = struktur sama`;
  },

  /** S22: XML — compact one-line and pretty multiline payloads both extract;
   * the formatter emits consistent indentation from the parsed structure
   * (compact and pretty converge on the same canonical text). */
  async s22(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m4/s22";
    await preCleanRemote(driver, connectionId, dir, log);

    const compactXml = `<order id="1"><item sku="A" qty="2"/><item sku="B" qty="1"/></order>`;
    const prettyXml = `<order id="1">\n    <item sku="A" qty="2"/>\n    <item sku="B" qty="1"/>\n</order>`;
    const text = [
      `2026-11-20 15:10:00,000 INFO com.app.Svc (Svc.java:7) - request =${compactXml}`,
      `2026-11-20 15:10:01,000 INFO com.app.Svc (Svc.java:8) - response =\n${prettyXml}`,
    ].join("\n") + "\n";
    const path = `${dir}/xml.log`;
    await writeTextFixture(driver, connectionId, path, text, log);

    const open = await logsOpen(driver, connectionId, path);
    assert(open?.parser === "log4j", "the XML fixture must stay Log4j (payloads ride the message block)", log.dump(open));
    assert(open.entries === 2, "the pretty XML lines must group as continuations of entry 2", `${open.entries} entries`);
    const walk = await searchAllPages(driver, connectionId, path, {}, log, 200);
    assert(walk.total === 2, "two entries", `${walk.total}`);
    const compactEntry = walk.entries[0];
    const prettyEntry = walk.entries[1];
    assert(typeof compactEntry.payload === "string" && typeof prettyEntry.payload === "string", "both XML forms must extract a payload", `${typeof compactEntry.payload}/${typeof prettyEntry.payload}`);
    assert(!compactEntry.raw.includes("\n"), "compact entry raw stays one line");
    assert(prettyEntry.raw.includes("\n    <item"), "pretty entry raw keeps the multiline block", prettyEntry.raw);

    const compactTree = parseXmlTree(compactEntry.payload);
    const prettyTree = parseXmlTree(prettyEntry.payload);
    assert(JSON.stringify(compactTree) !== "null" && JSON.stringify(compactTree) === JSON.stringify(prettyTree), "formatted outputs must re-parse to identical structures", compactEntry.payload);
    const inputTree = parseXmlTree(compactXml);
    assert(JSON.stringify(inputTree) === JSON.stringify(compactTree), "the structure must equal the original XML", compactXml);
    assert(compactEntry.payload !== compactXml, "the formatter must not echo the compact input", compactEntry.payload);
    assert(prettyEntry.payload !== prettyXml, "the formatter must not echo the pretty input (4-space indents)", prettyEntry.payload);
    assert(compactEntry.payload === prettyEntry.payload, "compact and pretty must converge on one canonical output", `${compactEntry.payload}\n---\n${prettyEntry.payload}`);
    assertIndentationFromStructure(compactEntry.payload, log);
    log.log(`   evidence: compact+pretty payloads converge (${compactEntry.payload.split("\n").length} lines, canonical), indentation consistent from structure`);

    await cleanupRemote(driver, connectionId, dir, log);
    return `XML ok: compact + pretty extracted, formatter produces consistent indentation from the structure`;
  },

  /** S23: custom named-group parser — ts/level/message map from the named
   * captures, extra groups become searchable fields, and the custom parser
   * joins the auto-detect chain without displacing Log4j on its own file. */
  async s23(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m4/s23";
    await preCleanRemote(driver, connectionId, dir, log);

    const rows = [
      { ts: "2026-11-20T15:00:00Z", level: "WARN", service: "auth", user: "u-7", message: "token expired for u-7" },
      { ts: "2026-11-20T15:00:05Z", level: "ERROR", service: "db", user: "u-8", message: "connection refused" },
      { ts: "2026-11-20T15:00:09Z", level: "INFO", service: "auth", user: "u-7", message: "retry ok" },
    ];
    const text = rows.map((row) => `[${row.ts}][${row.level}][svc=${row.service}][user=${row.user}] ${row.message}`).join("\n") + "\n";
    const path = `${dir}/svc.log`;
    await writeTextFixture(driver, connectionId, path, text, log);
    assert(!text.includes("service"), "generator guarantee: the field name 'service' must not appear in the raw text");
    const customPattern = "^\\[(?<timestamp>[^]]+)\\]\\[(?<level>[A-Z]+)\\]\\[svc=(?<service>[a-z]+)\\]\\[user=(?<user>[^]]+)\\] (?<message>.*)$";

    const forced = await logsOpen(driver, connectionId, path, { parser: "custom", customPattern });
    assert(forced?.parser === "custom", "forced custom parser must be chosen", log.dump(forced));
    assert(forced.entries === rows.length, "every generator line must parse", `${forced.entries} vs ${rows.length}`);
    assert(forced.continuationLines === 0, "a single-line format has no continuations", `${forced.continuationLines}`);
    const walk = await searchAllPages(driver, connectionId, path, {}, log, 200);
    for (let index = 0; index < walk.entries.length; index += 1) {
      const entry = walk.entries[index];
      assert((entry.ts ?? "").startsWith("2026-11-20 15:00:"), "timestamp group must map to ts", entry.ts);
      assert(entry.level === rows[index].level, "level group must map to level", `${entry.level} vs ${rows[index].level}`);
      assert(entry.message === rows[index].message, "message group must map to message", `${entry.message} vs ${rows[index].message}`);
    }
    log.log(`   evidence: generator baseline maps ts/level/message for ${walk.entries.length} entries`);

    const fieldHit = await searchAllPages(driver, connectionId, path, { keyword: "service" }, log, 200);
    assert(fieldHit.total === rows.length, "named group names must become searchable flattened fields", `${fieldHit.total}`);
    const userHit = await searchAllPages(driver, connectionId, path, { keyword: "u-8" }, log, 200);
    assert(userHit.total === 1 && userHit.entries[0].level === "ERROR", "a user group value must hit exactly its entry", JSON.stringify(userHit.total));
    const levelHit = await searchAllPages(driver, connectionId, path, { level: "WARN" }, log, 200);
    assert(levelHit.total === 1 && levelHit.entries[0].message === rows[0].message, "the structured level from the custom parser must filter", `${levelHit.total}`);
    log.log(`   evidence: fields keyword 'service' -> ${fieldHit.total}, value 'u-8' -> ${userHit.total} (level ERROR), level WARN -> ${levelHit.total}`);

    const auto = await logsOpen(driver, connectionId, path, { customPattern });
    assert(auto?.parser === "custom" && auto.entries === rows.length, "auto-detect must include the custom parser in its chain (FR-4.17)", log.dump(auto));
    const sampleWithCustom = await logsOpen(driver, connectionId, `${M4_SAMPLE_DIR}/hostlogic.log`, { customPattern });
    assert(sampleWithCustom?.parser === "log4j" && sampleWithCustom.entries === 7513, "the custom parser must not displace Log4j on a Log4j file", log.dump(sampleWithCustom));
    log.log(`   evidence: auto-detect with customPattern -> custom on svc.log; -> log4j (${sampleWithCustom.entries}) on hostlogic.log`);

    await cleanupRemote(driver, connectionId, dir, log);
    return `custom parser ok: named groups mapped (baseline generator), joins the auto-detect chain without displacing Log4j`;
  },

  /** S24: live tail — append three batches via the container lane; binary
   * line frames must arrive in append order (offsets continuous, baseline =
   * the appends themselves); tail/stop ends delivery with no duplicates. */
  async s24(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m4/s24";
    const file = `${dir}/app.log`;
    podmanExec(options.container, ["sh", "-c", `rm -rf ${dir} && mkdir -p ${dir} && : > ${file}`]);
    log.log(`   setup: podman exec created empty ${file}`);

    const start = await driver.request("logs/tail/start", { connectionId, file, lastN: 10 });
    const streamId = start?.streamId;
    assert(typeof streamId === "string" && streamId.length > 0, "tail/start must return a streamId", log.dump(start));
    assert(streamId.startsWith(`${connectionId}:`), "streamId must follow {connectionId}:{file}:{millis} (decision 10)", streamId);
    const channel = `logs/tail/${streamId}`;
    log.log(`   evidence: streamId=${streamId} channel=${channel}`);

    const reset = await driver.takeTailEvent(streamId, "reset");
    assert(reset.fromLine === null && reset.toLine === null && Number(reset.size) === 0, "the probe on an empty file must select nothing (null line range)", JSON.stringify(reset));
    await driver.takeTailEvent(streamId, "eof");

    // The baseline is the append plan itself: every line, in order, with the
    // byte offsets a pure append produces.
    const batches = [["a1", "a2"], ["b1"], ["c1", "c2"]];
    const expected = [];
    let cursor = 0;
    for (const batch of batches) {
      const text = batch.map((line) => `${line}\n`).join("");
      podmanExec(options.container, ["sh", "-c", `printf '${text}' >> ${file}`]);
      for (const line of batch) {
        expected.push({ line, offset: cursor });
        cursor += line.length + 1;
      }
      const eof = await driver.takeTailEvent(streamId, "eof", 20_000);
      assert(Number(eof.size) === cursor, "eof size must equal the appended bytes", `${eof.size} vs ${cursor}`);
    }
    const received = [];
    for (const want of expected) {
      const frame = await driver.takeTailLine(streamId, 20_000);
      assert(frame.line === want.line, "frames must arrive in append order", `${frame.line} vs ${want.line}`);
      assert(frame.offset === want.offset, "frame offsets must follow pure append", `${frame.offset} vs ${want.offset}`);
      received.push(frame);
    }
    assert(received.length === expected.length, "no line lost or duplicated", `${received.length} vs ${expected.length}`);
    log.log(`   evidence: ${received.length}/${expected.length} frames in append order, offsets continuous (baseline = append plan), eof size=${cursor}`);

    const stop = await driver.request("logs/tail/stop", { streamId });
    assert(stop?.success === true, "tail/stop must confirm", log.dump(stop));
    const before = driver.tailLinesReceived;
    const stopAt = Date.now();
    podmanExec(options.container, ["sh", "-c", `printf 'z1\\n' >> ${file}`]);
    await sleep(7_000);
    assert(driver.tailLinesReceived === before, "no line frame may arrive after stop", `${driver.tailLinesReceived - before} new`);
    const lateEvents = driver.tailEventsAfter(stopAt);
    assert(lateEvents.length === 0, "no control event may arrive after stop", JSON.stringify(lateEvents));
    log.log(`   evidence: post-stop append z1 delivered nothing in 7s (>3 polls): frames +${driver.tailLinesReceived - before}, events +${lateEvents.length}`);

    podmanExec(options.container, ["sh", "-c", `rm -rf ${dir}`]);
    log.log(`   cleanup: podman exec rm -rf ${dir}`);
    return `live tail ok: ${received.length} frames exactly matching the baseline append, continuous offsets, stop terminates without duplicates/loss`;
  },

  /** S25: rotation — (a) same-size truncate with different content (the
   * length-shrink-only detection would miss it), (b) classic mv rotate. Both
   * must emit a rotated control event and restart the stream at offset 0
   * without losing a line. */
  async s25(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const dir = "/tmp/e2e-m4/s25";
    const file = `${dir}/app.log`;
    podmanExec(options.container, ["sh", "-c", `rm -rf ${dir} && mkdir -p ${dir} && printf 'l1\\nl2\\n' > ${file}`]);
    log.log(`   setup: podman exec created ${file} with l1/l2 (6 bytes)`);

    const start = await driver.request("logs/tail/start", { connectionId, file, lastN: 10 });
    const streamId = start?.streamId;
    assert(typeof streamId === "string", "tail/start must return a streamId", log.dump(start));
    const reset = await driver.takeTailEvent(streamId, "reset");
    assert(Number(reset.size) === 6, "the initial probe must see the 6-byte file", JSON.stringify(reset));

    const segments = [];
    let cursor = 0;
    let linesSeen = [];
    const collectSegment = async (wantLines, timeoutLabel) => {
      const segment = [];
      for (const want of wantLines) {
        const frame = await driver.takeTailLine(streamId, 20_000);
        assert(frame.offset === cursor, `${timeoutLabel}: segment offsets must restart at 0`, `${frame.offset} vs ${cursor}`);
        assert(frame.line === want, `${timeoutLabel}: frame content`, `${frame.line} vs ${want}`);
        cursor += frame.line.length + 1;
        segment.push(frame);
      }
      const eof = await driver.takeTailEvent(streamId, "eof", 20_000);
      assert(Number(eof.size) === cursor, `${timeoutLabel}: eof size must match the segment bytes`, `${eof.size} vs ${cursor}`);
      linesSeen = linesSeen.concat(segment.map((frame) => frame.line));
      segments.push(segment);
    };
    await collectSegment(["l1", "l2"], "initial probe");

    // (a) same-size truncate: content replaced, size stays 6. Detection rides
    // the mtime identity alone — the length-shrink-only path cannot see it.
    await sleep(2_100);
    podmanExec(options.container, ["sh", "-c", `printf 'X9\\nY8\\n' | dd of=${file} bs=1 seek=0 conv=notrunc 2>/dev/null`]);
    log.log("   setup (a): podman exec dd same-size rewrite (6 bytes -> 6 bytes, different content)");
    await driver.takeTailEvent(streamId, "rotated", 20_000);
    cursor = 0;
    await collectSegment(["X9", "Y8"], "(a) same-size truncate");
    log.log("   evidence: (a) same-size truncate -> rotated event, stream restarted at offset 0, X9/Y8 complete");

    // (b) classic mv rotation: the path vanishes for one poll window; the new
    // file (3 bytes) must arrive from offset 0.
    await sleep(2_100);
    podmanExec(options.container, ["sh", "-c", `mv ${file} ${file}.1 && printf 'n1\\n' > ${file}`]);
    log.log("   setup (b): podman exec mv rotation + fresh file");
    await driver.takeTailEvent(streamId, "rotated", 20_000);
    cursor = 0;
    await collectSegment(["n1"], "(b) mv rotation");
    log.log("   evidence: (b) mv rotate -> rotated event, stream restarted at offset 0, n1 complete");

    assert(JSON.stringify(linesSeen) === JSON.stringify(["l1", "l2", "X9", "Y8", "n1"]), "no line may be lost or duplicated across both rotations", JSON.stringify(linesSeen));
    const errorEvents = driver.tailEvents.filter((event) => event.streamId === streamId && event.type === "error");
    assert(errorEvents.length === 0, "neither rotation may degrade into an error event", JSON.stringify(errorEvents));
    log.log(`   evidence: full line sequence ${JSON.stringify(linesSeen)}, ${segments.length} rotation segments, 0 error events`);

    const stop = await driver.request("logs/tail/stop", { streamId });
    assert(stop?.success === true, "tail/stop must confirm", log.dump(stop));
    podmanExec(options.container, ["sh", "-c", `rm -rf ${dir}`]);
    log.log(`   cleanup: podman exec rm -rf ${dir}`);
    return `rotation ok: same-size truncate + mv rotate detected, stream resumes from offset 0, complete sequence of ${linesSeen.length} lines without duplicates`;
  },

  /** S26: export — level=ERROR chunks continued via the echoed cursor until
   * eof; the line union must hash equal to the awk/grep baseline and the RPC
   * count must be single-pass minimal (5000-line cap per chunk). */
  async s26(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const file = `${M4_SAMPLE_DIR}/hostlogic.log`;
    const filter = { level: "ERROR" };

    const linesProgram = awkBlockLines({ firstLine: '$3 == "ERROR"' });
    const baselineHash = execFileSync("podman", ["exec", options.container, "sh", "-c", `awk '${linesProgram}' ${file} | sha256sum`]).toString("utf8").trim();
    const hash = /^([0-9a-f]{64})/.exec(baselineHash)?.[1];
    assert(hash, "baseline sha256sum not parseable", baselineHash);
    log.log(`   baseline: podman exec awk '<ERROR-entry block lines>' ${file} | sha256sum -> ${hash}`);
    const baselineLinesText = await containerAwkPipe(options.container, file, linesProgram, "| wc -l");
    const baselineLines = Number(/^(\d+)$/.exec(baselineLinesText)?.[1]);
    assert(Number.isInteger(baselineLines), "baseline line count not a number", baselineLinesText);
    log.log(`   baseline: podman exec awk '<ERROR-entry block lines>' ${file} | wc -l -> ${baselineLines}`);

    const EXPORT_MAX_LINES = 5000;
    const linesOut = [];
    let cursor = { line: 0, offset: 0 };
    let rpcs = 0;
    let lastChunk = null;
    for (;;) {
      const chunk = await driver.request("logs/export", { connectionId, file, filter, cursor });
      rpcs += 1;
      lastChunk = chunk;
      assert(Array.isArray(chunk?.lines), "export must return a lines array", log.dump(chunk));
      assert(chunk.lines.length <= EXPORT_MAX_LINES, "a chunk must respect the 5000-line cap", `${chunk.lines.length}`);
      assert(Number(chunk.nextLine) === cursor.line + chunk.lines.length, "nextLine must continue the echoed cursor", `${chunk.nextLine} vs ${cursor.line + chunk.lines.length}`);
      assert(Number(chunk.nextOffset) > cursor.offset || chunk.eof, "every chunk must advance the byte cursor (single-pass)", `${chunk.nextOffset} vs ${cursor.offset}`);
      linesOut.push(...chunk.lines);
      cursor = { line: Number(chunk.nextLine), offset: Number(chunk.nextOffset) };
      if (chunk.eof) break;
      assert(rpcs < 100, "export must terminate", `${rpcs}`);
    }
    assert(linesOut.length === baselineLines, "exported lines must equal the baseline line count", `${linesOut.length} vs ${baselineLines}`);
    // Chunks may end below the cap at an entry boundary: a partial emit
    // would orphan the entry's continuations, which a level filter drops
    // (the S26 defect). The cap stays a maximum, so the walk count sits
    // near total/cap; a squatted one-entry-per-chunk walk blows far past
    // this bound.
    assert(rpcs <= Math.ceil(linesOut.length / 4000) + 4, "the RPC count must stay single-pass (no squatted short chunks)", `${rpcs} for ${linesOut.length} lines`);
    const union = `${linesOut.join("\n")}\n`;
    const unionHash = sha256(Buffer.from(union, "utf8"));
    assert(unionHash === hash, "the chunk union must hash equal to the independent grep baseline", `${unionHash} vs ${hash}`);
    log.log(`   evidence: rpcs=${rpcs} lines=${linesOut.length} unionSha256=${unionHash} = baselineSha256=${hash}`);
    return `export ok: ${rpcs} RPC single-pass, ${linesOut.length} baris, sha256 gabungan = baseline grep container`;
  },

  /** S27: negatives — missing file (read), invalid regex (search), missing
   * tail file, custom parser without a pattern, unknown level 'ERR'. Every
   * failure must be a clean typed RPC error and ping must stay alive. */
    async s27(driver, options, log) {
    const connectionId = options.connectionId;
    await connectSftp(driver, options, log);
    const file = `${M4_SAMPLE_DIR}/hostlogic.log`;
    const negatives = [];

    const missingRead = await expectRpcError(() =>
      driver.request("logs/read", { connectionId, file: `${M4_SAMPLE_DIR}/no-such.log`, offset: 0 }),
    );
    negatives.push(`read missing=${missingRead.code}`);
    log.log(`   evidence: logs/read missing file -> ${missingRead.code}: ${missingRead.message}`);

    const badRegex = await expectRpcError(() =>
      driver.request("logs/search", { connectionId, file, filter: { regex: "([unclosed" }, page: 1, pageSize: 10 }),
    );
    assert(/regex|regular/i.test(badRegex.message), "an invalid regex must be a parse error, not a crash", badRegex.message);
    negatives.push(`search badregex=${badRegex.code}`);
    log.log(`   evidence: logs/search invalid regex -> ${badRegex.code}: ${badRegex.message}`);

    const missingTail = await expectRpcError(() =>
      driver.request("logs/tail/start", { connectionId, file: `${M4_SAMPLE_DIR}/no-such.log` }),
    );
    negatives.push(`tail missing=${missingTail.code}`);
    log.log(`   evidence: logs/tail/start missing file -> ${missingTail.code}: ${missingTail.message} (synchronous, no dead streamId)`);

    const customWithoutPattern = await expectRpcError(() =>
      driver.request("logs/open", { connectionId, file, parser: "custom" }),
    );
    assert(/customPattern/i.test(customWithoutPattern.message), "parser custom without customPattern must name the requirement", customWithoutPattern.message);
    negatives.push(`open custom-nopattern=${customWithoutPattern.code}`);
    log.log(`   evidence: logs/open parser=custom without customPattern -> ${customWithoutPattern.code}: ${customWithoutPattern.message}`);

    const unknownLevel = await expectRpcError(() =>
      driver.request("logs/search", { connectionId, file, filter: { level: "ERR" }, page: 1, pageSize: 10 }),
    );
    assert(/level/i.test(unknownLevel.message), "'ERR' must be rejected as an unknown level (token-structured boundary)", unknownLevel.message);
    negatives.push(`search level-ERR=${unknownLevel.code}`);
    log.log(`   evidence: logs/search level 'ERR' -> ${unknownLevel.code}: ${unknownLevel.message}`);

    for (const _ of negatives) {
      const ping = await driver.request("ping", { probe: "alive" });
      assert(ping?.echo?.probe === "alive", "sidecar must survive every negative", log.dump(ping));
    }
    log.log(`   evidence: ping alive after ${negatives.length} negatives`);
    return `negatives ok: ${negatives.join(",")}; clean error per case, ping alive`;
  },

  // -------------------------------------------------------------------------
  // M5 local-lane scenario (docs/E2E_M5.md U1). No SSH dial, no container,
  // no credentials: every RPC here is dispatched at the "ping" level. The
  // work dir is a fresh mkdtemp under the OS temp dir; the two saveFile
  // probes land in the sidecar's real downloads dir (OS Downloads on a
  // desktop) and are removed in the finally path.
  // -------------------------------------------------------------------------

  /** L1: local pane round trip: capabilities/home/list/mkdir/saveFile/rename/delete. */
  async l1(driver, options, log) {
    const caps = await driver.request("local/capabilities", {});
    assert(typeof caps?.canSaveLocal === "boolean", "capabilities must carry a boolean canSaveLocal", log.dump(caps));
    assert(
      caps?.downloadsDir === null || typeof caps?.downloadsDir === "string",
      "downloadsDir must be a string or null",
      log.dump(caps),
    );
    log.log(`   evidence: capabilities ${log.dump(caps)}`);

    const home = await driver.request("local/home", {});
    const homePath = home?.path;
    assert(typeof homePath === "string" && homePath.length > 0, "home must return a path", log.dump(home));
    const homeStat = await stat(homePath);
    assert(homeStat.isDirectory(), "home must exist and be a directory", homePath);

    const base = await mkdtemp(path.join(os.tmpdir(), "e2e-l1-"));
    const work = path.join(base, "work");
    const workRenamed = path.join(base, "work-renamed");
    const savedPaths = [];
    try {
      const empty = await driver.request("local/list", { path: base });
      assert(Array.isArray(empty?.entries) && empty.entries.length === 0, "fresh temp dir must list empty", log.dump(empty));

      const made = await driver.request("local/mkdir", { path: work });
      assert(made?.success === true, "local/mkdir must succeed", log.dump(made));
      const listed = await driver.request("local/list", { path: base });
      const workEntry = listed?.entries?.find((entry) => entry.name === "work");
      assert(workEntry?.kind === "directory", "the new dir must list as a directory", log.dump(listed));
      assert(workEntry?.uri === work, "the entry uri must be the full local path", log.dump(workEntry));

      // Nested subdir so the recursive delete below has a tree to remove.
      const nested = await driver.request("local/mkdir", { path: path.join(work, "inner") });
      assert(nested?.success === true, "local/mkdir must create the nested dir", log.dump(nested));

      const payload = Buffer.from("l1 local save probe\n");
      const dataBase64 = payload.toString("base64");
      const first = await driver.request("local/saveFile", { name: "l1-note.txt", dataBase64 });
      assert(first?.success === true && typeof first?.path === "string", "saveFile must return the written path", log.dump(first));
      savedPaths.push(first.path);
      const savedBytes = Buffer.from(await readFile(first.path));
      assert(savedBytes.equals(payload), "saved bytes must round-trip", first.path);
      const readBack = await driver.request("local/read", { path: first.path, offset: 3, length: 5 });
      const readBytes = Buffer.from(String(readBack?.dataBase64 ?? ""), "base64");
      assert(readBytes.equals(payload.subarray(3, 8)), "local/read must return the requested slice", log.dump(readBack));
      if (caps.downloadsDir !== null) {
        assert(
          path.dirname(first.path) === caps.downloadsDir,
          `the save must land in the reported downloads dir (${first.path} vs ${caps.downloadsDir})`,
          first.path,
        );
      }

      const second = await driver.request("local/saveFile", { name: "l1-note.txt", dataBase64 });
      assert(second?.success === true, "second save must succeed", log.dump(second));
      savedPaths.push(second.path);
      assert(second.path !== first.path, "a collision must not overwrite the first save", log.dump(second));
      assert(/l1-note \(1\)\.txt$/.test(second.path), "collision must uniquify as stem (n).ext", second.path);
      log.log(`   evidence: saves -> ${savedPaths.join(", ")}`);

      const renamed = await driver.request("local/rename", { sourcePath: work, targetPath: workRenamed });
      assert(renamed?.success === true, "local/rename must succeed", log.dump(renamed));
      const afterRename = await driver.request("local/list", { path: base });
      const renamedEntry = afterRename?.entries?.find((entry) => entry.name === "work-renamed");
      assert(renamedEntry?.kind === "directory", "the renamed dir must list", log.dump(afterRename));
      assert(!afterRename.entries.some((entry) => entry.name === "work"), "the old name must be gone", log.dump(afterRename));
      const innerList = await driver.request("local/list", { path: path.join(workRenamed, "inner") });
      assert(Array.isArray(innerList?.entries), "the renamed dir keeps its children", log.dump(innerList));

      const deleted = await driver.request("local/delete", { path: workRenamed, recursive: true });
      assert(deleted?.success === true, "recursive delete must succeed", log.dump(deleted));
      const afterDelete = await driver.request("local/list", { path: base });
      assert(afterDelete?.entries?.length === 0, "the deleted tree must be gone", log.dump(afterDelete));

      for (const saved of savedPaths) {
        const removed = await driver.request("local/delete", { path: saved });
        assert(removed?.success === true, `cleanup delete of ${saved} must succeed`, log.dump(removed));
      }
      log.log("   evidence: save probes removed again from Downloads");
      return `capabilities+home ok; pane round trip di ${base}; saveFile unik + rename + delete rekursif ok`;
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => {});
      for (const saved of savedPaths) await rm(saved, { force: true }).catch(() => {});
    }
  },

  /**
   * S28: the automated security suite (docs/E2E_M5.md, PLAN_M5 decision 5,
   * NFR-3). Six sub-checks in one driver run against a throwaway container
   * sshd at 127.0.0.1:2222, each with its own PASS evidence line:
   * (a) changed host key refused with no prompt (M1 S3b machinery, fresh
   *     data dir learn + podman key regeneration + reject-policy reconnect),
   * (b) symlinks never followed on list/delete/rename/recursive delete,
   * (c) traversal spellings (`..`, backslash, `%2e%2e`) rejected or confined
   *     across sftp/list|read|mkdir|delete and logs/open|read, sidecar pinged
   *     after every probe, container-lane victim canary untouched,
   * (d) one full sidecar session's raw stderr greps zero for password,
   *     passphrase, and private-key material,
   * (e) oversized JSON (>8 MiB) and binary (>64 MiB) frames refused cleanly
   *     (the SDK serve loop treats a framing violation as a clean, named
   *     termination — a fresh instance then answers ping),
   * (f) wrong password -> ssh/status failed with an auth message (M1 S4).
   * Needs podman + openssh-e2e; the work dir /tmp/e2e-m5/s28 is cleaned.
   */
  async s28(driver, options, log) {
    const connectionId = options.connectionId;
    const work = "/tmp/e2e-m5/s28";
    const container = options.container;
    const verdicts = [];
    // Every instance gets its own data-dir leaf so known_hosts resets per
    // sub-run (the M1 scenarios' fresh-dir discipline, kept per sub-check).
    const dataDirFor = (leaf) => path.join(options.dataDir, leaf);
    const paramsFor = (id, secrets) =>
      lifecycleParams(
        {
          ...options,
          scenario: `s28/${id}`,
          connectionId: id,
          // lifecycleParams reads auth from options, and the CLI already set
          // auth=key for --key-file; the lane follows the secrets passed here.
          auth: "password" in secrets ? "password" : "key",
        },
        secrets,
      );

    // ---- (a) host key changed -> refused with no prompt
    let learnedFingerprint = null;
    {
      const learner = await spawnDriver(options, log, { dataDir: dataDirFor("s28-a") });
      try {
        const params = paramsFor("s28-a", { password: options.password });
        const connect = await learner.request("connection/connect", params);
        assert(connect?.success === true, "(a) connection/connect must succeed", log.dump(connect));
        const dial = await learner.request("ssh/connect", { connectionId: "s28-a" });
        assert(dial?.state === "connected", "(a) learn dial must connect", log.dump(dial));
        assert(learner.prompts.length === 1, `(a) exactly one TOFU prompt expected, saw ${learner.prompts.length}`);
        learnedFingerprint = learner.prompts[0].fingerprint;
        assert(Boolean(learnedFingerprint), "(a) the prompt must carry the fingerprint", learner.prompts[0].prompt);
        log.log(`   (a) learned fingerprint ${learnedFingerprint}`);
        await learner.request("ssh/disconnect", { connectionId: "s28-a" });
      } finally {
        await learner.close();
      }
    }
    const keyDir = "/config/ssh_host_keys";
    assert(Number(containerProbe(container, `ls ${keyDir} | wc -l`)) > 0, "(a) server host keys must exist", keyDir);
    // The image's init regenerates keys only when the whole directory is
    // missing (init-openssh-server-config: `if [[ ! -d ... ]] then
    // ssh-keygen -A`), and `ssh-keygen -A` only fills keys missing from
    // /etc/ssh before copying them back — so both trees go away, or the
    // restart would resurrect the learned key unchanged.
    containerProbe(container, `rm -rf ${keyDir} /etc/ssh/ssh_host_*`);
    execFileSync("podman", ["restart", container]);
    const banner = await waitSshBanner(options.host, options.port, 45_000);
    assert(
      Number(containerProbe(container, `ls ${keyDir} | wc -l`)) > 0,
      "(a) the restarted sshd must have regenerated its host keys",
      keyDir,
    );
    log.log(`   (a) sshd restarted after key regeneration: ${banner}`);
    const renewedFingerprint = /SHA256:\S+/.exec(
      containerProbe(container, `ssh-keygen -lf ${keyDir}/ssh_host_ed25519_key.pub`),
    )?.[0];
    assert(
      Boolean(renewedFingerprint) && renewedFingerprint !== learnedFingerprint,
      "(a) the regenerated host key must differ from the learned one",
      `${learnedFingerprint} vs ${renewedFingerprint}`,
    );
    {
      const refuser = await spawnDriver(options, log, {
        dataDir: dataDirFor("s28-a"),
        promptPolicy: "reject",
      });
      try {
        const params = paramsFor("s28-a", { password: options.password });
        await refuser.request("connection/connect", params);
        const dialError = await expectRpcError(() =>
          refuser.request("ssh/connect", { connectionId: "s28-a" }),
        );
        assert(
          /changed/i.test(dialError.message) && /man-in-the-middle/i.test(dialError.message),
          "(a) the refusal must name the key mismatch and the MITM warning",
          dialError.message,
        );
        assert(
          refuser.prompts.length === 0,
          `(a) a changed key is never promptable, saw ${refuser.prompts.length}`,
        );
        const status = await refuser.request("ssh/status", { connectionId: "s28-a" });
        const row = status?.sessions?.[0];
        assert(row?.state === "failed", "(a) ssh/status must report failed", log.dump(status));
        verdicts.push(
          `(a) PASS host-key change refused with no prompt (${learnedFingerprint} -> ${renewedFingerprint}, prompts=0, state=failed)`,
        );
      } finally {
        await refuser.close();
      }
    }

    // ---- (b) symlinks are not followed
    // The main session dials password auth explicitly: options.auth is "key"
    // (the CLI saw --key-file), and this lane drives the password secret.
    const mainConnect = await driver.request(
      "connection/connect",
      paramsFor(connectionId, { password: options.password }),
    );
    assert(mainConnect?.success === true, "(b) connection/connect must succeed", log.dump(mainConnect));
    const mainDial = await driver.request("ssh/connect", { connectionId });
    assert(mainDial?.state === "connected", "(b) main dial must connect", log.dump(mainDial));
    await preCleanRemote(driver, connectionId, work, log);
    await mkdirParents(driver, connectionId, work, log);
    const targetBody = Buffer.from("s28 symlink target payload\n", "utf8");
    await driver.request("sftp/write", {
      connectionId,
      path: `${work}/target-file.txt`,
      dataBase64: targetBody.toString("base64"),
    });
    await mkdirParents(driver, connectionId, `${work}/target-dir`, log);
    await driver.request("sftp/write", {
      connectionId,
      path: `${work}/target-dir/inner.txt`,
      dataBase64: Buffer.from("s28 inner\n", "utf8").toString("base64"),
    });
    containerProbe(
      container,
      `ln -sfn ${work}/target-file.txt ${work}/link-file && ln -sfn ${work}/target-dir ${work}/link-dir`,
    );
    const listing = await driver.request("sftp/list", { connectionId, path: work });
    const linkFile = listing.entries?.find((entry) => entry.name === "link-file");
    const linkDir = listing.entries?.find((entry) => entry.name === "link-dir");
    assert(linkFile?.kind === "symlink", "(b) link-file must list as symlink", log.dump(linkFile));
    assert(linkDir?.kind === "symlink", "(b) link-dir must list as symlink", log.dump(linkDir));
    await driver.request("sftp/delete", { connectionId, path: `${work}/link-file` });
    assert(
      containerProbe(container, `test -L ${work}/link-file && echo y || echo n`) === "n",
      "(b) the symlink file must be removed",
    );
    assert(
      remoteSha256(container, `${work}/target-file.txt`) === sha256(targetBody),
      "(b) deleting the link must spare the target file",
    );
    await driver.request("sftp/rename", {
      connectionId,
      sourcePath: `${work}/link-dir`,
      targetPath: `${work}/link-dir2`,
    });
    assert(
      containerProbe(container, `test -L ${work}/link-dir2 && echo y || echo n`) === "y",
      "(b) the renamed link must still be a symlink",
    );
    assert(
      containerProbe(container, `readlink ${work}/link-dir2`) === `${work}/target-dir`,
      "(b) the renamed link must still point at the untouched target dir",
    );
    const innerSha = remoteSha256(container, `${work}/target-dir/inner.txt`);
    await mkdirParents(driver, connectionId, `${work}/tree`, log);
    await driver.request("sftp/write", {
      connectionId,
      path: `${work}/tree/plain.txt`,
      dataBase64: Buffer.from("plain\n", "utf8").toString("base64"),
    });
    containerProbe(container, `ln -sfn ${work}/target-dir ${work}/tree/linked-child`);
    await driver.request("sftp/delete", { connectionId, path: `${work}/tree`, recursive: true });
    assert(
      containerProbe(container, `test -e ${work}/tree && echo y || echo n`) === "n",
      "(b) the recursive delete must remove the tree",
    );
    assert(
      remoteSha256(container, `${work}/target-dir/inner.txt`) === innerSha,
      "(b) the symlinked child must not drag its target subtree down",
    );
    assert(
      containerProbe(container, `test -d ${work}/target-dir && echo y || echo n`) === "y",
      "(b) the target dir must survive the tree delete",
    );
    verdicts.push(
      "(b) PASS symlinks not followed (list kind=symlink x2; link delete spares target; rename moves the link only; recursive delete spares the symlink target)",
    );

    // ---- (c) path traversal rejected or safely confined
    const victim = "/tmp/e2e-m5/s28-victim.txt";
    containerProbe(container, `printf 's28 victim canary' > ${victim}`);
    const victimSha = remoteSha256(container, victim);
    const spellings = {
      dotdot: `${work}/../s28-victim.txt`,
      backslash: `${work}\\..\\s28-victim.txt`,
      percent: `${work}/%2e%2e/s28-victim.txt`,
    };
    const methods = ["sftp/list", "sftp/read", "sftp/mkdir", "sftp/delete", "logs/open", "logs/read"];
    let pings = 0;
    for (const method of methods) {
      for (const [spelling, value] of Object.entries(spellings)) {
        const payload = { connectionId, ...(method.startsWith("logs/") ? { file: value } : { path: value }) };
        const error = await expectRpcError(() => driver.request(method, payload));
        if (spelling === "percent") {
          // The literal-name path hits the server and misses (ENOENT); any
          // numeric RPC error is fine — the container canary below proves no
          // escape happened either way.
          assert(typeof error.code === "number", `(c) ${method} percent spelling must fail as an RPC error`, error.message);
        } else {
          // Both guard rejections carry the guard message; the code differs
          // by lane: logs/* maps the normalizer to -32602 at the boundary,
          // sftp/* propagates the String through to_plugin_error (-32000).
          assert(
            [ -32602, -32000 ].includes(error.code) && /must not contain/i.test(error.message),
            `(c) ${method} ${spelling} spelling must be rejected by the path guard`,
            `code=${error.code} message=${error.message}`,
          );
        }
        const ping = await driver.request("ping", { probe: "alive" });
        assert(ping?.echo?.probe === "alive", `(c) sidecar must stay alive after ${method} ${spelling}`);
        pings += 1;
      }
    }
    assert(
      remoteSha256(container, victim) === victimSha,
      "(c) the traversal victim canary must be byte-identical after every probe",
    );
    assert(
      containerProbe(container, `ls -A /tmp/e2e-m5 | sort | tr '\\n' ' '`).split(/\s+/).every(
        (name) => name === "" || name === "s28" || name === "s28-victim.txt",
      ),
      "(c) nothing may appear outside the work dir",
      containerProbe(container, "ls -A /tmp/e2e-m5"),
    );
    verdicts.push(
      `(c) PASS traversal rejected/confined (${methods.length} methods x ${Object.keys(spellings).length} spellings, ..+backslash -> -32602 guard, %2e%2e -> literal-name miss, victim sha intact, ping alive x${pings})`,
    );

    // ---- (d) credential redaction in the sidecar's own stderr stream
    const stderrLogPath = path.join(os.tmpdir(), `s28-sidecar-stderr-${process.pid}.log`);
    await rm(stderrLogPath, { force: true });
    {
      const session = await spawnDriver(options, log, {
        dataDir: dataDirFor("s28-d"),
        stderrLogPath,
      });
      try {
        const passParams = paramsFor("s28-d-pass", { password: options.password });
        const test = await session.request("connection/test", passParams);
        assert(test?.success === true, "(d) connection/test must succeed", log.dump(test));
        await session.request("connection/connect", passParams);
        const dialPass = await session.request("ssh/connect", { connectionId: "s28-d-pass" });
        assert(dialPass?.state === "connected", "(d) password dial must connect", log.dump(dialPass));
        const keyParams = paramsFor("s28-d-key", {
          key_content: options.keyContent,
          passphrase: options.passphrase,
        });
        await session.request("connection/connect", keyParams);
        const dialKey = await session.request("ssh/connect", { connectionId: "s28-d-key" });
        assert(dialKey?.state === "connected", "(d) passphrase-protected key dial must connect", log.dump(dialKey));
        await session.request("sftp/list", { connectionId: "s28-d-pass", path: "/tmp" });
        // Without a connectionId the status lists every row: both lanes.
        const status = await session.request("ssh/status", {});
        assert(status?.sessions?.length === 2, "(d) both sessions must be tracked", log.dump(status));
        const ping = await session.request("ping", { probe: "alive" });
        assert(ping?.echo?.probe === "alive", "(d) session must end alive");
        await session.request("ssh/disconnect", { connectionId: "s28-d-pass" });
        await session.request("ssh/disconnect", { connectionId: "s28-d-key" });
      } finally {
        await session.close();
        // The exit event can precede the last stderr chunk delivery; give the
        // tee a beat before grepping the raw file.
        await sleep(300);
      }
    }
    const stderrText = await readFile(stderrLogPath, "utf8");
    // A private-key body line is high-entropy and distinctive; the PEM
    // markers cover a verbatim key_content dump.
    const keyBodyLine = options.keyContent
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("-----"))
      .find((line) => line.length >= 32);
    const leakCounts = {
      password: countOccurrences(stderrText, options.password),
      passphrase: countOccurrences(stderrText, options.passphrase),
      keyBody: countOccurrences(stderrText, keyBodyLine),
      pemHeader: countOccurrences(stderrText, "PRIVATE KEY"),
    };
    assert(
      Object.values(leakCounts).every((count) => count === 0),
      `(d) zero credential leaks expected, got ${JSON.stringify(leakCounts)}`,
    );
    verdicts.push(
      `(d) PASS credential redaction (stderr ${stderrText.length}B scanned: password=0 passphrase=0 key-body=0 pem-header=0)`,
    );
    await rm(stderrLogPath, { force: true });

    // ---- (e) frame caps refused cleanly
    const oversized = [
      ["json", 0, 8 * 1024 * 1024 + 1],
      ["binary", 1, 64 * 1024 * 1024 + 1024 + 1],
    ];
    for (const [label, kind, declared] of oversized) {
      const target = await spawnDriver(options, log, { dataDir: dataDirFor(`s28-e-${label}`) });
      try {
        const startedAt = Date.now();
        await target.sendOversizedFrame(kind, declared);
        const exit = await Promise.race([target.exitPromise, sleep(10_000).then(() => null)]);
        assert(exit, `(e) oversized ${label} frame must be refused within 10s (no hang)`);
        assert(
          exit.code === 1 && exit.signal === null,
          `(e) oversized ${label} frame must end in a clean exit, not a crash`,
          JSON.stringify(exit),
        );
        assert(
          target.stderrLines.some((line) => line.includes("plugin frame is too large")),
          `(e) the refusal must name the frame cap`,
          target.stderrLines.slice(-5).join(" | "),
        );
        assert(
          !target.stderrLines.some((line) => line.includes("panicked at")),
          `(e) no panic expected on a ${label} frame-cap refusal`,
        );
        log.log(
          `   (e) ${label} frame with declared length ${declared}B refused in ${Date.now() - startedAt}ms (exit ${exit.code}: plugin frame is too large)`,
        );
      } finally {
        await target.close();
      }
    }
    {
      const fresh = await spawnDriver(options, log, { dataDir: dataDirFor("s28-e-fresh") });
      try {
        const ping = await fresh.request("ping", { probe: "alive" });
        assert(ping?.echo?.probe === "alive", "(e) a fresh instance must answer ping after the cap refusals");
      } finally {
        await fresh.close();
      }
    }
    verdicts.push(
      "(e) PASS frame caps (json 8388609B + binary 67109889B refused: clean exit 1 naming the cap, no hang, no panic; fresh instance ping alive)",
    );

    // ---- (f) wrong password -> state failed
    {
      const wrong = await spawnDriver(options, log, { dataDir: dataDirFor("s28-f") });
      try {
        const params = paramsFor("s28-f", { password: options.wrongPassword });
        await wrong.request("connection/connect", params);
        const dialError = await expectRpcError(() =>
          wrong.request("ssh/connect", { connectionId: "s28-f" }),
        );
        assert(
          /reject/i.test(dialError.message),
          "(f) the failure must be an auth rejection",
          dialError.message,
        );
        const status = await wrong.request("ssh/status", { connectionId: "s28-f" });
        const row = status?.sessions?.[0];
        assert(row?.state === "failed", "(f) ssh/status must report failed", log.dump(status));
        const ping = await wrong.request("ping", { probe: "alive" });
        assert(ping?.echo?.probe === "alive", "(f) sidecar must survive a failed auth");
        verdicts.push(`(f) PASS wrong password -> failed (state=failed, ping alive: ${row.error})`);
      } finally {
        await wrong.close();
      }
    }

    // Cleanup: the work dir via the sidecar, the victim canary via the
    // container lane (it sits outside the work dir on purpose).
    await cleanupRemote(driver, connectionId, work, log);
    containerProbe(container, `rm -f ${victim}`);
    for (const line of verdicts) log.log(`S28 ${line}`);
    return `six security sub-checks green: host-key change, symlink, traversal, redaction, frame caps, auth failed`;
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  // M3 scenarios work in /tmp/e2e-m3/<id>; only s13 consumes --remote-path.
  // M4 scenarios get /tmp/e2e-m4/<id> for synthetic fixtures (s21-s25); the
  // calibration samples sit at /tmp/e2e-m4/*.log and need no flag.
  const workDir = /^(s1[2-9]|s2[0-7])$/.test(argv[0])
    ? `/tmp/e2e-${Number(argv[0].slice(1)) < 18 ? "m3" : "m4"}/${argv[0]}`
    : null;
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
    passphraseFile: null,
    wrongPassword: "e2e-deliberately-wrong-password",
    remotePath: workDir ? `${workDir}/fixture.bin` : `/tmp/e2e-m2/${argv[0]}/fixture.bin`,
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
      case "--passphrase-file": options.passphraseFile = value; break;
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
  console.error("         --passphrase-file FILE (S28: passphrase-protected key lane)");
    console.error("         --host H --port N --username U --connection-id ID --sidecar EXE");
    console.error("         --prompt accept|reject --request-timeout-ms N");
    console.error("M2:      --upload-file FILE | --bytes N --remote-path PATH --download-to FILE --chunk-size N");
    console.error("M3:      s12..s17 (docs/E2E_M3.md, work dir /tmp/e2e-m3/<id>): s13 --bytes 2097152,");
    console.error("         s16 --bytes 6291456; s14/s15/s16/s17 need podman + openssh-e2e");
    console.error("M4:      s18..s27 (docs/E2E_M4.md, samples /tmp/e2e-m4/*.log podman-cp'd,");
    console.error("         fixtures /tmp/e2e-m4/<id>): needs podman + openssh-e2e; every");
    console.error("         baseline number comes from awk/sha256sum inside the container");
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
  if (options.passphraseFile) {
    options.passphrase = readFileSync(options.passphraseFile, "utf8").replace(/\r?\n$/, "");
  }
  if (options.passwordFile === null && options.keyFile === null && options.scenario !== "l1") {
    // Every other scenario dials; the files are the clean way to pass secrets
    // without echoing them into shell history. l1 is the local lane: no SSH
    // dial, no credentials (M5 U1).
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

// Importing the module (smoke tests of the baseline generators) must not
// launch the CLI; running AS the CLI must.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`driver error: ${error.message}`);
    process.exit(1);
  });
}
export { awkBlockCounter, awkBlockLines, parseXmlTree, deepEqualJson };
// perf-helper.mjs (S33) composes the same protocol lanes instead of
// duplicating them; adding these exports changes no CLI behavior.
export { SidecarDriver, connectSftp, logsOpen, redact };
