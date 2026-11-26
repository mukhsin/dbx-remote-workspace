import { SessionState } from "../lib/types";
import type { ConnectionSummary, HostContext, SessionRow } from "../lib/types";
import * as api from "../services/connection";

export const connection = $state({
  connectionId: "",
  /** Workbench context from the host; null until resolved at boot. */
  context: null as HostContext | null,
  /** True when the workbench was opened without a saved connection. */
  notLinked: false,
  /** Non-secret profile summary; null until the host pushes the lifecycle. */
  summary: null as ConnectionSummary | null,
  state: SessionState.Closed,
  error: "",
  busy: false,
  initialized: false,
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyRow(row: SessionRow | undefined): void {
  if (!row) return;
  connection.summary = api.summaryOf(row);
  connection.state = row.state;
  if (row.error) connection.error = row.error;
}

/** Boot: learn which saved connection this workbench belongs to, mirror
 * its current session state, and dial immediately — the workbench opens
 * straight onto the dual-pane browser and the saved profile is the only
 * dial target, so a manual connect screen adds nothing. A failure lands
 * in connection.error (shown with a retry button); no silent empty state.
 * Runs once; later clicks go through connect(). */
export async function init(): Promise<void> {
  if (connection.initialized) return;
  connection.initialized = true;
  try {
    const context = await api.hostContext();
    connection.context = context;
    const id = context.connectionId?.trim();
    if (!id) {
      connection.notLinked = true;
      return;
    }
    connection.connectionId = id;
    applyRow(api.rowFor(await api.status(id), id));
    if (connection.state !== SessionState.Connected) await connect();
  } catch (error) {
    connection.error = errorMessage(error);
    connection.state = SessionState.Failed;
  }
}

async function resolveConnectionId(): Promise<string> {
  if (connection.connectionId) return connection.connectionId;
  const context = connection.context ?? (await api.hostContext());
  connection.context = context;
  const id = context.connectionId?.trim();
  if (!id) {
    connection.notLinked = true;
    throw new Error("No connection id from the host context");
  }
  connection.connectionId = id;
  return id;
}

export async function connect(): Promise<void> {
  if (connection.busy || connection.state === SessionState.Connecting) return;
  connection.busy = true;
  connection.state = SessionState.Connecting;
  connection.error = "";
  try {
    const connectionId = await resolveConnectionId();
    // The UI never sends credentials: when the host has not pushed the saved
    // connection yet, ask it to (that carries the secrets) before dialing.
    if (connection.context?.connectionPreconnected !== true) {
      await api.pushHostConnection(connectionId);
    }
    applyRow(await api.connect(connectionId));
  } catch (error) {
    connection.state = SessionState.Failed;
    connection.error = errorMessage(error);
  } finally {
    connection.busy = false;
  }
}

export async function disconnect(): Promise<void> {
  if (connection.busy) return;
  connection.busy = true;
  connection.error = "";
  try {
    if (connection.connectionId) await api.disconnect(connection.connectionId);
    connection.state = SessionState.Closed;
  } catch (error) {
    connection.state = SessionState.Failed;
    connection.error = errorMessage(error);
  } finally {
    connection.busy = false;
  }
}
