import { SessionState } from "../lib/types";
import type { ConnectionProfile, SessionRow } from "../lib/types";
import * as api from "../services/connection";
import { pluginApi } from "../services/rpc";

export const connection = $state({
  connectionId: "",
  profile: {
    displayName: "Remote Workspace",
    host: "",
    port: 22,
    username: "",
    authMethod: "password",
    password: "",
    keyContent: "",
    passphrase: "",
    defaultRemotePath: "/",
  } as ConnectionProfile,
  state: SessionState.Closed,
  error: "",
  errorKey: "" as "" | "form.required",
  busy: false,
});

export function validate(): boolean {
  return connection.profile.host.trim() !== "" && connection.profile.username.trim() !== "";
}

async function resolveConnectionId(): Promise<string> {
  if (connection.connectionId) return connection.connectionId;
  const context = (await pluginApi().ready) as { connectionId?: string };
  const id = context?.connectionId?.trim();
  if (!id) throw new Error("No connection id from the host context");
  connection.connectionId = id;
  return id;
}

export async function connect(): Promise<void> {
  if (connection.busy || connection.state === SessionState.Connecting) return;
  if (!validate()) {
    connection.state = SessionState.Failed;
    connection.error = "";
    connection.errorKey = "form.required";
    return;
  }
  connection.busy = true;
  connection.state = SessionState.Connecting;
  connection.error = "";
  connection.errorKey = "";
  try {
    const connectionId = await resolveConnectionId();
    await api.storeProfile(connection.profile, connectionId);
    await api.connect(connectionId);
    const result = await api.status(connectionId);
    const row: SessionRow | undefined = api.rowFor(result, connectionId);
    connection.state = row?.state ?? SessionState.Connected;
    if (row?.error) connection.error = row.error;
  } catch (error) {
    connection.state = SessionState.Failed;
    connection.error = error instanceof Error ? error.message : String(error);
  } finally {
    connection.busy = false;
  }
}

export async function disconnect(): Promise<void> {
  if (connection.busy) return;
  connection.busy = true;
  connection.error = "";
  connection.errorKey = "";
  try {
    if (connection.connectionId) await api.disconnect(connection.connectionId);
    connection.state = SessionState.Closed;
  } catch (error) {
    connection.state = SessionState.Failed;
    connection.error = error instanceof Error ? error.message : String(error);
  } finally {
    connection.busy = false;
  }
}
