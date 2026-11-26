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

/** Chunked host-side save lane (the fileTransfer bridge member), shaped
 * after the reference plugin's env.d.ts declaration: beginSave opens a host
 * handle (null = the user dismissed the native save dialog), write consumes
 * the returned {nextOffset}, finish seals the file, cancel discards it. */
export interface DbxPluginFileTransferApi {
  beginSave(options: { name: string; contentType?: string; size?: number }): Promise<{
    handleId: string;
    chunkBytes: number;
  } | null>;
  write(
    handleId: string,
    offset: number,
    data: Uint8Array | ArrayBuffer | string,
  ): Promise<{ written: number; nextOffset: number }>;
  finish(handleId: string): Promise<void>;
  cancel(handleId: string): Promise<void>;
}

export interface DbxPluginApi {
  ready: Promise<unknown>;
  invoke<T = unknown>(method: string, params?: unknown): Promise<T>;
  /** Binary channel send (transfer frames); requires the host.binary capability. */
  sendBinary?(channel: string, data: Uint8Array | ArrayBuffer | string): Promise<void>;
  /** Backend JSON events, e.g. sftp/transfer/progress. Returns an unsubscribe. */
  onEvent?(listener: (event: { method: string; params: Record<string, unknown> }) => void): () => void;
  /** Backend binary events, e.g. sftp/download/<taskId>. Returns an unsubscribe. */
  onBinary?(listener: (event: { channel: string; data?: Uint8Array; dataBase64?: string }) => void): () => void;
  /** Host file-transfer bridge when the host provides it: the chunked save
   * lane downloads ride. Optional, feature-detected at call time. */
  fileTransfer?: DbxPluginFileTransferApi;
  /** Host single-shot save when the host provides it (native dialog on
   * desktop); null = the user cancelled. Optional, feature-detected. */
  saveFile?(
    options: { fileName: string; contentType?: string },
    data: Uint8Array | ArrayBuffer | string,
  ): Promise<{ path: string } | null>;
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

/** One `sftp/list` / `sftp/stat` entry on the wire (backend sftp/metadata.rs). */
export type SftpEntryKind = "directory" | "file" | "symlink";

export interface SftpEntry {
  name: string;
  /** Full absolute remote path; the handle every operation targets. */
  uri: string;
  kind: SftpEntryKind;
  size?: number;
  modifiedAt?: number;
  permissions?: string;
  contentType?: string;
  /** Shown name is not the server's name (U6: %XX escapes or lossy decode); render as-is. */
  lossy?: boolean;
}

export interface SftpHomeResult {
  path: string;
}

export interface SftpListResult {
  entries: SftpEntry[];
}

export interface SftpReadResult {
  dataBase64: string;
  truncated: boolean;
}
