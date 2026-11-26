// One-off SFTP cleanup for the test container: deletes a remote path
// through the real sidecar before the container is destroyed (docs/E2E_M2.md
// finish criteria: the remote work dir is cleaned via SFTP, not by wiping
// the container). Wire shapes mirror e2e/driver.mjs: framed JSON-RPC
// (kind 0 + u32 BE length), numeric request ids, no prompt handling
// (strict_host_key_checking=false learns silently).
//
//   node e2e/sftp-cleanup.mjs --path /tmp/e2e-m2 [--key-file FILE | --password-file FILE]
//
// Exit 0 = path deleted (or already absent); exit 1 = failure, never silent.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SIDECAR = resolve(import.meta.dirname, "../backend/target/debug/dbx-plugin-dbx-remote-workspace.exe");

const args = process.argv.slice(2);
const argOf = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const remotePath = argOf("--path");
const keyFile = argOf("--key-file");
const passwordFile = argOf("--password-file");
if (!remotePath || (!keyFile && !passwordFile)) {
  console.error("usage: node e2e/sftp-cleanup.mjs --path /tmp/e2e-m2 (--key-file FILE | --password-file FILE)");
  process.exit(2);
}

const dataDir = mkdtempSync(join(tmpdir(), "e2e-cleanup-data-"));
const child = spawn(SIDECAR, [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, DBX_PLUGIN_DATA_DIR: dataDir },
});

const pending = new Map();
let nextId = 1;
let buffer = Buffer.alloc(0);

function frame(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const head = Buffer.alloc(5);
  head.writeUInt8(0, 0);
  head.writeUInt32BE(body.length, 1);
  child.stdin.write(Buffer.concat([head, body]));
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolveRequest, rejectRequest) => {
    pending.set(id, { resolveRequest, rejectRequest, method });
    frame({ jsonrpc: "2.0", id, method, params });
  });
}

child.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 5) {
    const length = buffer.readUInt32BE(1);
    if (buffer.length < 5 + length) break;
    const kind = buffer.readUInt8(0);
    const body = buffer.subarray(5, 5 + length);
    buffer = buffer.subarray(5 + length);
    if (kind !== 0) continue;
    const message = JSON.parse(body.toString("utf8"));
    if (message.id != null && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.rejectRequest(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolveRequest(message.result);
    }
  }
});

const readline = createInterface({ input: process.stdin, terminal: false });
readline.on("line", (line) => {
  if (/^quit$/i.test(line.trim())) child.kill();
});

async function main() {
  await new Promise((resolveSpawn, rejectSpawn) => {
    child.once("spawn", resolveSpawn);
    child.once("error", rejectSpawn);
  });
  const secret = keyFile
    ? { key_content: readFileSync(keyFile, "utf8"), passphrase: "" }
    : { password: readFileSync(passwordFile, "utf8").trim() };
  const auth = keyFile ? "key" : "password";
  const connection = {
    id: "cleanup",
    name: "cleanup",
    host: "127.0.0.1",
    port: 2222,
    username: "e2e",
    external_config: {
      auth_method: auth,
      strict_host_key_checking: false,
      connect_timeout_secs: 10,
    },
    connection_secrets: secret,
  };
  await request("connection/connect", { connection });
  const row = await request("ssh/connect", { connectionId: "cleanup" });
  if (row?.state !== "connected") throw new Error(`ssh/connect state: ${row?.state}`);
  try {
    await request("sftp/delete", { connectionId: "cleanup", path: remotePath, recursive: true });
    console.log(`[cleanup] deleted ${remotePath} via SFTP`);
  } catch (error) {
    if (/No such file/i.test(String(error.message))) {
      console.log(`[cleanup] ${remotePath} already absent`);
    } else {
      throw error;
    }
  }
  const listing = await request("sftp/list", { connectionId: "cleanup", path: "/tmp" });
  const leftover = (listing?.entries ?? []).some((entry) => entry.name === remotePath.split("/").pop());
  if (leftover) throw new Error(`${remotePath} still listed after delete`);
  await request("ssh/disconnect", { connectionId: "cleanup" });
  await request("connection/disconnect", { connection: { id: "cleanup" } });
  console.log("[cleanup] ok");
}

main()
  .then(() => {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((error) => {
    console.error(`[cleanup] FAILED: ${error.message}`);
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(1);
  });
