import { invoke, pluginApi, waitForPluginApi } from "./rpc";
import type { ConnectionSummary, HostContext, PingResult, SessionRow, StatusResult } from "../lib/types";

export function ping(): Promise<PingResult> {
  return invoke<PingResult>("ping", {});
}

/**
 * Credentials never round-trip the UI: the host collects them in Connection
 * management and pushes the saved connection to the sidecar via the
 * `connection/connect` lifecycle (secrets included). The workbench only ever
 * names the connection by id, exactly like the reference plugin.
 */

const CONTEXT_TIMEOUT_MS = 10_000;
const REOPEN_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T> | undefined, ms: number, what: string): Promise<T> {
  if (!promise) return Promise.reject(new Error(`${what} is not available on this bridge`));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** The host owns the workbench context (connectionId, workbenchId,
 * connectionPreconnected). Current bridges expose it on the request channel;
 * the mock and legacy bridges resolve it from `ready` instead. */
export async function hostContext(): Promise<HostContext> {
  const api = await waitForPluginApi();
  if (typeof api.request === "function") {
    const context = await withTimeout(
      api.request<HostContext>("host.getContext"),
      CONTEXT_TIMEOUT_MS,
      "host.getContext",
    );
    if (context && typeof context === "object") return context;
  }
  const context = await withTimeout(
    api.ready as Promise<HostContext | undefined>,
    CONTEXT_TIMEOUT_MS,
    "ready",
  );
  return context && typeof context === "object" ? context : {};
}

/** Ask the host to push the saved connection's lifecycle (`connection/connect`,
 * secrets included) to the sidecar. Only needed when the workbench opened
 * without a preconnected profile; no-ops on bridges without a host channel,
 * where the profile was seeded at workbench open. */
export async function pushHostConnection(connectionId: string): Promise<void> {
  const api = pluginApi();
  if (typeof api.reopenConnection === "function") {
    await withTimeout(api.reopenConnection(connectionId), REOPEN_TIMEOUT_MS, "host.reopenConnection");
    return;
  }
  if (typeof api.request === "function") {
    await withTimeout(
      api.request("host.reopenConnection", { connectionId }),
      REOPEN_TIMEOUT_MS,
      "host.reopenConnection",
    );
  }
}

export function connect(connectionId: string): Promise<SessionRow> {
  return invoke<SessionRow>("ssh/connect", { connectionId });
}

export function disconnect(connectionId: string): Promise<{ success: boolean }> {
  return invoke("ssh/disconnect", { connectionId });
}

export function status(connectionId: string): Promise<StatusResult> {
  return invoke<StatusResult>("ssh/status", { connectionId });
}

export function rowFor(result: StatusResult, connectionId: string): SessionRow | undefined {
  return result.sessions.find((row) => row.connectionId === connectionId);
}

/** The non-secret profile summary of a status row, or null when the host has
 * not pushed the connection's lifecycle yet. */
export function summaryOf(row: SessionRow): ConnectionSummary | null {
  if (
    typeof row.name !== "string" ||
    typeof row.host !== "string" ||
    typeof row.username !== "string" ||
    (row.authentication !== "password" && row.authentication !== "key")
  ) {
    return null;
  }
  return {
    name: row.name,
    host: row.host,
    port: typeof row.port === "number" ? row.port : 22,
    username: row.username,
    authentication: row.authentication,
    defaultRemotePath: typeof row.defaultRemotePath === "string" ? row.defaultRemotePath : "/",
  };
}
