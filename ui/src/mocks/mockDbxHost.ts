/**
 * In-browser mock DBX host, adapted from jinpy666/dbx-plugin-ssh
 * (frontend/src/mockDbxHost.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: trimmed to this plugin's M1 method subset (ping,
 * connection/test, ssh/connect, ssh/disconnect, ssh/status) and stripped
 * to a plain invoke bridge.
 *
 * Fixtures:
 *   ?err=authfail  ssh/connect throws a sidecar-style auth failure
 *   ?slow=N        ssh/connect and connection/test wait N seconds
 */
import type { DbxPluginApi, SessionState, ConnectionProfile } from "../lib/types";
import { SessionState as State } from "../lib/types";

const params = new URLSearchParams(location.search);
const failAuth = params.get("err") === "authfail";
const slowMs = Math.max(0, Number(params.get("slow")) || 0) * 1000;

const context = {
  connectionId: "mock-connection",
  workbenchId: "mock-workbench",
  plugin: { id: "io.github.mukhsin.remote-workspace" },
};

let sessionId: string | null = null;
let sessionSeq = 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const invoke: DbxPluginApi["invoke"] = async <T = unknown>(method: string, payload?: unknown) => {
  const input = (payload ?? {}) as Partial<ConnectionProfile> & { sessionId?: string };
  if (slowMs) await sleep(slowMs);

  if (method === "ping") {
    return { plugin: "dbx-remote-workspace", version: "0.1.0-mock", echo: payload } as T;
  }
  if (method === "connection/test") {
    return { ok: !failAuth, latencyMs: 12 } as T;
  }
  if (method === "ssh/connect") {
    if (failAuth) {
      throw new Error("SSH authentication failed: server rejected the credentials");
    }
    sessionId = `mock-session-${++sessionSeq}`;
    return { sessionId } as T;
  }
  if (method === "ssh/disconnect") {
    sessionId = null;
    return { closed: true } as T;
  }
  if (method === "ssh/status") {
    let state: SessionState;
    if (input.sessionId && sessionId === input.sessionId) state = State.Connected;
    else if (failAuth) state = State.Failed;
    else state = State.Closed;
    return { state } as T;
  }
  throw new Error(`[mockDbxHost] unimplemented method: ${method}`);
};

export function installMockHost(): void {
  window.dbxPlugin = {
    ready: Promise.resolve(context),
    invoke,
  };
}
