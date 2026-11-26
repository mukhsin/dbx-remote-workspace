/**
 * In-browser mock DBX host, adapted from jinpy666/dbx-plugin-ssh
 * (frontend/src/mockDbxHost.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: implements this plugin's real M1 RPC contract (lifecycle
 * connection/test|connect|disconnect storing profiles by connection id, then
 * ssh/connect|disconnect|status taking connectionId) so the UI service layer
 * is exercised exactly as it will run against the sidecar.
 *
 * Fixtures:
 *   ?err=authfail  ssh/connect throws a sidecar-style auth failure
 *   ?slow=N        ssh/connect and connection/test wait N seconds
 *
 * M2: sftp/* browsing RPCs and the chunked transfer lanes run against an
 * in-memory remote tree (mockSftp.ts), and the local pane runs against an
 * in-memory desktop FS behind the local/* methods (mockLocalFs.ts), both
 * exposing the full bridge surface (sendBinary/onEvent/onBinary).
 */
import type { DbxPluginApi, SessionRow, SessionState, ConnectionProfile } from "../lib/types";
import { SessionState as State } from "../lib/types";
import { createMockSftp, type MockBinaryEvent, type MockHostEvent } from "./mockSftp";
import { createMockLocalFs } from "./mockLocalFs";
import { createMockLogs } from "./mockLogs";

const params = new URLSearchParams(location.search);
const failAuth = params.get("err") === "authfail";
const slowMs = Math.max(0, Number(params.get("slow")) || 0) * 1000;

// M2 backends: in-memory remote SFTP (with real transfer lanes) and local
// desktop FS; M4 adds the logs/* lane, all behind the same window.dbxPlugin
// surface as the sidecar.
const mockSftp = createMockSftp();
const mockLocalFs = createMockLocalFs();
const mockLogs = createMockLogs();

const context = {
  connectionId: "mock-connection",
  workbenchId: "mock-workbench",
  plugin: { id: "io.github.mukhsin.remote-workspace" },
};

interface StoredProfile {
  host: string;
  username: string;
  authMethod: string;
}

const profiles = new Map<string, StoredProfile>();
const createdSecs = Math.floor(Date.now() / 1000);
const connected = new Set<string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function row(connectionId: string, error?: string): SessionRow {
  const isKnown = profiles.has(connectionId);
  let state: SessionState;
  if (error) state = State.Failed;
  else if (connected.has(connectionId)) state = State.Connected;
  else if (isKnown) state = State.Closed;
  else state = State.Closed;
  const base: SessionRow = { connectionId, state };
  if (error) base.error = error;
  base.createdAt = createdSecs;
  return base;
}

function readProfile(payload: unknown): StoredProfile {
  const params = (payload ?? {}) as {
    connection?: {
      host?: string;
      username?: string;
      external_config?: { auth_method?: string };
      connection_secrets?: { password?: string; key_content?: string };
    };
  };
  return {
    host: params.connection?.host ?? "",
    username: params.connection?.username ?? "",
    authMethod: params.connection?.external_config?.auth_method ?? "password",
  };
}

const invoke: DbxPluginApi["invoke"] = async <T = unknown>(method: string, payload?: unknown) => {
  if (slowMs) await sleep(slowMs);

  if (method === "ping") {
    return { plugin: "dbx-remote-workspace", version: "0.1.0-mock", echo: payload } as T;
  }
  if (method === "connection/test") {
    const profile = readProfile(payload);
    if (!profile.host) throw new Error("Missing connection payload");
    if (failAuth) throw new Error("SSH authentication failed: server rejected the credentials");
    return { success: true } as T;
  }
  if (method === "connection/connect") {
    const profile = readProfile(payload);
    const connectionId =
      (payload as { connection?: { id?: string } })?.connection?.id ?? "mock-connection";
    profiles.set(connectionId, profile);
    return { success: true } as T;
  }
  if (method === "connection/disconnect") {
    const connectionId =
      (payload as { connection?: { id?: string } })?.connection?.id ?? "mock-connection";
    profiles.delete(connectionId);
    connected.delete(connectionId);
    return { success: true } as T;
  }
  if (method === "ssh/connect") {
    const connectionId = (payload as { connectionId?: string })?.connectionId ?? "mock-connection";
    if (!profiles.has(connectionId)) {
      throw new Error("Unknown connection id: no profile stored by connection/connect");
    }
    if (failAuth) {
      connected.delete(connectionId);
      throw new Error("SSH authentication failed: server rejected the credentials");
    }
    connected.add(connectionId);
    return row(connectionId) as T;
  }
  if (method === "ssh/disconnect") {
    const connectionId = (payload as { connectionId?: string })?.connectionId ?? "mock-connection";
    connected.delete(connectionId);
    return { success: true } as T;
  }
  if (method === "ssh/status") {
    const connectionId = (payload as { connectionId?: string })?.connectionId ?? "mock-connection";
    const error = failAuth && !connected.has(connectionId)
      ? "SSH authentication failed: server rejected the credentials"
      : undefined;
    return { sessions: [row(connectionId, error)] } as T;
  }
  throw new Error(`[mockDbxHost] unimplemented method: ${method}`);
};

/** Full invoke: M1 lifecycle arms first, then the M2 sftp/* and local/* lanes
 * and the M4 logs/* lane. */
const invokeAll: DbxPluginApi["invoke"] = async <T = unknown>(method: string, payload?: unknown) => {
  if (method.startsWith("sftp/")) return (await mockSftp.invoke(method, payload)) as T;
  if (method.startsWith("local/")) return (await mockLocalFs.invoke(method, payload)) as T;
  if (method.startsWith("logs/")) return (await mockLogs.invoke(method, payload)) as T;
  return (await invoke(method, payload)) as T;
};

export function installMockHost(): void {
  window.dbxPlugin = {
    ready: Promise.resolve(context),
    invoke: invokeAll,
    sendBinary: (channel, data) => {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
      return mockSftp.sendBinary(channel, bytes);
    },
    onEvent: (listener) => {
      const offSftp = mockSftp.onEvent(listener);
      const offLogs = mockLogs.onEvent(listener);
      return () => {
        offSftp();
        offLogs();
      };
    },
    onBinary: (listener) => {
      const offSftp = mockSftp.onBinary(listener);
      const offLogs = mockLogs.onBinary(listener);
      return () => {
        offSftp();
        offLogs();
      };
    },
  };
}
