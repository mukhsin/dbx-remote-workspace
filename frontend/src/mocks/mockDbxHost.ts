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
 *
 * M5 U2: emulations of the host bridge members the download ladder reads
 * (services/download.ts), so all three host-side lanes are smoke-testable.
 * Fixture ?sink=none|filetransfer|savefile hides members to force a lane;
 * the default keeps both present:
 *   none         -> neither member (downloads fall through to the browser lane)
 *   filetransfer -> fileTransfer only (chunked bridge lane)
 *   savefile     -> saveFile only (single-shot host save)
 */
import type { DbxPluginApi, DbxPluginFileTransferApi, HostContext, SessionRow, SessionState } from "../lib/types";
import { SessionState as State } from "../lib/types";
import { TRANSFER_CHUNK_SIZE } from "../services/transfer/constants";
import { createMockSftp, type MockBinaryEvent, type MockHostEvent } from "./mockSftp";
import { createMockLocalFs } from "./mockLocalFs";
import { createMockLogs } from "./mockLogs";

const params = new URLSearchParams(location.search);
const failAuth = params.get("err") === "authfail";
const slowMs = Math.max(0, Number(params.get("slow")) || 0) * 1000;
const sinkMode = params.get("sink") ?? "";

// M2 backends: in-memory remote SFTP (with real transfer lanes) and local
// desktop FS; M4 adds the logs/* lane, all behind the same window.dbxPlugin
// surface as the sidecar.
const mockSftp = createMockSftp();
const mockLocalFs = createMockLocalFs();
const mockLogs = createMockLogs();

const context: HostContext = {
  connectionId: "mock-connection",
  workbenchId: "mock-workbench",
  plugin: { id: "io.github.mukhsin.remote-workspace" },
  // The mock host "pushed" the saved connection's lifecycle at workbench
  // open, like the real DBX host does for a stored connection.
  connectionPreconnected: true,
} as HostContext;

interface StoredProfile {
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: string;
  defaultRemotePath: string;
}

const profiles = new Map<string, StoredProfile>();

// Seeded like a host-pushed `connection/connect` lifecycle payload for the
// saved "mock-connection"; secrets never reach this layer by design.
profiles.set(context.connectionId!, {
  name: "Remote Workspace",
  host: "mock.local",
  port: 22,
  username: "demo",
  authMethod: "password",
  defaultRemotePath: "/",
});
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
  const profile = profiles.get(connectionId);
  const base: SessionRow = {
    ...(profile
      ? {
          name: profile.name,
          host: profile.host,
          port: profile.port,
          username: profile.username,
          authentication: profile.authMethod === "key" ? "key" : "password",
          defaultRemotePath: profile.defaultRemotePath,
        }
      : {}),
    connectionId,
    state,
  };
  if (error) base.error = error;
  base.createdAt = createdSecs;
  return base;
}

function readProfile(payload: unknown): StoredProfile {
  const params = (payload ?? {}) as {
    connection?: {
      name?: string;
      host?: string;
      port?: number;
      username?: string;
      external_config?: { auth_method?: string; default_remote_path?: string };
      connection_secrets?: { password?: string; key_content?: string };
    };
  };
  return {
    name: params.connection?.name ?? "Remote Workspace",
    host: params.connection?.host ?? "",
    port: params.connection?.port ?? 22,
    username: params.connection?.username ?? "",
    authMethod: params.connection?.external_config?.auth_method ?? "password",
    defaultRemotePath: params.connection?.external_config?.default_remote_path ?? "/",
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

// ---- M5 U2: host bridge members behind the download ladder ----

/** The host's own single-shot save cap; the mock rejects past it like the
 * real bridge instead of silently truncating. */
const MOCK_HOST_SAVE_MAX_BYTES = 512 * 1024 * 1024;

interface MockSaveHandle {
  name: string;
  parts: Uint8Array[];
  /** The offset the next write MUST carry; anything else is a bridge-level
   * error (the contract that catches a consumer ignoring {nextOffset}). */
  nextOffset: number;
}

const saveHandles = new Map<string, MockSaveHandle>();
let saveHandleSeq = 0;

const toBytes = (data: Uint8Array | ArrayBuffer | string): Uint8Array =>
  typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const blockSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
  }
  return btoa(binary);
};

const mockFileTransfer: DbxPluginFileTransferApi = {
  beginSave: async (options) => {
    const handleId = `mock-save-${(saveHandleSeq += 1)}`;
    saveHandles.set(handleId, { name: options.name, parts: [], nextOffset: 0 });
    return { handleId, chunkBytes: TRANSFER_CHUNK_SIZE };
  },
  write: async (handleId, offset, data) => {
    const handle = saveHandles.get(handleId);
    if (!handle) throw new Error(`[mockDbxHost] unknown save handle: ${handleId}`);
    if (offset !== handle.nextOffset) {
      throw new Error(`[mockDbxHost] write offset ${offset} does not match the expected ${handle.nextOffset}`);
    }
    const bytes = toBytes(data);
    handle.parts.push(bytes.slice());
    handle.nextOffset += bytes.byteLength;
    return { written: bytes.byteLength, nextOffset: handle.nextOffset };
  },
  finish: async (handleId) => {
    const handle = saveHandles.get(handleId);
    if (!handle) throw new Error(`[mockDbxHost] unknown save handle: ${handleId}`);
    saveHandles.delete(handleId);
    const merged = new Uint8Array(handle.parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of handle.parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    // Route through the local/* lane so the cap check and path shape stay
    // identical to the sidecar sink; the pane then shows the file.
    await mockLocalFs.invoke("local/saveFile", { name: handle.name, dataBase64: encodeBase64(merged) });
  },
  cancel: async (handleId) => {
    saveHandles.delete(handleId);
  },
};

const mockSaveFile: NonNullable<DbxPluginApi["saveFile"]> = async (options, data) => {
  const bytes = toBytes(data);
  if (bytes.byteLength > MOCK_HOST_SAVE_MAX_BYTES) {
    throw new Error(`Host save limit (${MOCK_HOST_SAVE_MAX_BYTES} bytes) exceeded`);
  }
  const saved = (await mockLocalFs.invoke("local/saveFile", {
    name: options.fileName,
    dataBase64: encodeBase64(bytes),
  })) as { path: string };
  return { path: saved.path };
};

const fileTransferLane = sinkMode !== "none" && sinkMode !== "savefile";
const saveFileLane = sinkMode !== "none" && sinkMode !== "filetransfer";

export function installMockHost(): void {
  window.dbxPlugin = {
    ready: Promise.resolve(context),
    invoke: invokeAll,
    /** Host channel: the workbench context and lifecycle reopen, exactly the
     * two members the UI uses on the real bridge. */
    request: async <T = unknown>(method: string, reqParams?: Record<string, unknown>) => {
      if (method === "host.getContext") return context as T;
      if (method === "host.reopenConnection") {
        const id = String(reqParams?.connectionId ?? context.connectionId);
        if (!profiles.has(id)) {
          profiles.set(id, {
            name: "Remote Workspace",
            host: "mock.local",
            port: 22,
            username: "demo",
            authMethod: "password",
            defaultRemotePath: "/",
          });
        }
        return { success: true } as T;
      }
      throw new Error(`[mockDbxHost] unimplemented host request: ${method}`);
    },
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
    ...(fileTransferLane ? { fileTransfer: mockFileTransfer } : {}),
    ...(saveFileLane ? { saveFile: mockSaveFile } : {}),
  };
}

/** Test/driver seam: the mock local FS backing the local/* lane, so suites
 * can read back what a download lane landed without new RPC surface. */
export function mockLocalFsState() {
  return mockLocalFs;
}
