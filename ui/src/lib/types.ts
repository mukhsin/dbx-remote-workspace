export enum SessionState {
  Connecting = "connecting",
  Connected = "connected",
  Failed = "failed",
  Closed = "closed",
}

export type AuthMethod = "password" | "key";

/** Mirrors the manifest's connection-provider form fields. */
export interface ConnectionProfile {
  displayName: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password: string;
  keyContent: string;
  passphrase: string;
  defaultRemotePath: string;
}

export interface DbxPluginApi {
  ready: Promise<unknown>;
  invoke<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface PingResult {
  plugin: string;
  version: string;
}

/** One row of the backend's ssh/status response. */
export interface SessionRow {
  connectionId: string;
  state: SessionState;
  error?: string;
  createdAt?: number;
}

export interface StatusResult {
  sessions: SessionRow[];
}
