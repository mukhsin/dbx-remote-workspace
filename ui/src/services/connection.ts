import { invoke } from "./rpc";
import type { ConnectionProfile, PingResult, ConnectResult, StatusResult, SessionState } from "../lib/types";

export function ping(): Promise<PingResult> {
  return invoke<PingResult>("ping", {});
}

export function testConnection(profile: ConnectionProfile): Promise<{ ok: boolean; latencyMs: number }> {
  return invoke<{ ok: boolean; latencyMs: number }>("connection/test", {
    host: profile.host,
    port: profile.port,
    username: profile.username,
  });
}

export function connect(profile: ConnectionProfile): Promise<ConnectResult> {
  return invoke<ConnectResult>("ssh/connect", {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authMethod: profile.authMethod,
    password: profile.password,
    keyContent: profile.keyContent,
    passphrase: profile.passphrase,
  });
}

export function disconnect(sessionId: string): Promise<{ closed: boolean }> {
  return invoke<{ closed: boolean }>("ssh/disconnect", { sessionId });
}

export function status(sessionId: string): Promise<StatusResult> {
  return invoke<StatusResult>("ssh/status", { sessionId });
}
