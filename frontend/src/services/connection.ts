import { invoke } from "./rpc";
import type { ConnectionProfile, PingResult, SessionRow, StatusResult } from "../lib/types";

export function ping(): Promise<PingResult> {
  return invoke<PingResult>("ping", {});
}

/**
 * The backend takes profiles from the host lifecycle payload
 * (connection/connect), never from workbench RPC params: the manifest binds
 * credentials as secrets, so only the host is allowed to carry them.
 */
export function lifecyclePayload(profile: ConnectionProfile, connectionId: string) {
  return {
    connection: {
      id: connectionId,
      name: profile.displayName,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      external_config: {
        auth_method: profile.authMethod,
        default_remote_path: profile.defaultRemotePath,
      },
      connection_secrets: {
        password: profile.password,
        key_content: profile.keyContent,
        passphrase: profile.passphrase,
      },
    },
  };
}

export function testConnection(profile: ConnectionProfile, connectionId: string): Promise<{ success: boolean; message?: string }> {
  return invoke("connection/test", lifecyclePayload(profile, connectionId));
}

export function storeProfile(profile: ConnectionProfile, connectionId: string): Promise<{ success: boolean }> {
  return invoke("connection/connect", lifecyclePayload(profile, connectionId));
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
