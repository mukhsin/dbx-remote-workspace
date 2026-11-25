import { SessionState } from "../lib/types";
import type { ConnectionProfile } from "../lib/types";
import * as api from "../services/connection";

export const connection = $state({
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
  sessionId: null as string | null,
  errorKey: "" as "" | "form.required",
  error: "",
  busy: false,
});

export function validate(): boolean {
  return connection.profile.host.trim() !== "" && connection.profile.username.trim() !== "";
}

export async function connect(): Promise<void> {
  if (connection.busy || connection.state === SessionState.Connecting) return;
  if (!validate()) {
    connection.state = SessionState.Failed;
    connection.errorKey = "form.required";
    return;
  }
  connection.busy = true;
  connection.state = SessionState.Connecting;
  connection.error = "";
  connection.errorKey = "";
  try {
    const result = await api.connect(connection.profile);
    connection.sessionId = result.sessionId;
    const current = await api.status(result.sessionId);
    connection.state = current.state;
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
    if (connection.sessionId) await api.disconnect(connection.sessionId);
    connection.state = SessionState.Closed;
  } catch (error) {
    connection.state = SessionState.Failed;
    connection.error = error instanceof Error ? error.message : String(error);
  } finally {
    connection.sessionId = null;
    connection.busy = false;
  }
}
