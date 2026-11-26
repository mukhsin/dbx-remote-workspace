/**
 * In-browser mock remote SFTP backend for ?mock=1: the sftp/* browsing RPCs
 * plus the chunked transfer lanes, driving the REAL transfer engine in
 * ui/src/services/transfer/engine.ts through the same window.dbxPlugin
 * surface the sidecar uses. The transfer-lane behavior mirrors the landed
 * backend (see e2e/evidence/m2-scenarios.log): frames spool with acks during
 * staging, `sftp/upload/finish` returns early while a background push walks
 * the staged bytes onto a `.dbx-upload-<taskId>.part` staging file and one
 * atomic rename lands the target; cancel removes the staging file (the
 * sidecar behaviors proven by e2e S6/S8),
 * and inline `sftp/write` rejects payloads over the 1 MiB cap so the queue
 * lane policy is actually exercised.
 */

import { TRANSFER_CHUNK_SIZE, usesInlineWrite } from "../services/transfer/constants";
import { encodeUploadFrame, readU64BE } from "../services/transfer/frame";
import { bytesToBase64 } from "../services/sftp";
import { MockFsTree } from "./mockFsTree";

export interface MockHostEvent {
  method: string;
  params: Record<string, unknown>;
}

export interface MockBinaryEvent {
  channel: string;
  data: Uint8Array;
}

const HOME = "/home/e2e";
/** Push cadence: one 256 KiB piece per tick, so a cancel mid-push is observable.
 * ?pushdelay=N (ms per piece, default 25) follows the existing ?slow=N fixture knob. */
const PUSH_DELAY_MS = Math.max(0, Number(new URLSearchParams(location.search).get("pushdelay")) || 25);
const DOWNLOAD_CHUNK_SIZE = TRANSFER_CHUNK_SIZE;

interface UploadTask {
  taskId: string;
  connectionId: string;
  remotePath: string;
  fileName: string;
  size: number;
  chunks: Uint8Array[];
  stagedBytes: number;
  pushedBytes: number;
  phase: "staging" | "uploading";
  cancelled: boolean;
  finished: boolean;
}

interface DownloadTask {
  taskId: string;
  connectionId: string;
  remotePath: string;
  fileName: string;
  size: number;
  cancelled: boolean;
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createMockSftp() {
  const tree = new MockFsTree(HOME);
  const eventListeners = new Set<(event: MockHostEvent) => void>();
  const binaryListeners = new Set<(event: MockBinaryEvent) => void>();
  const uploads = new Map<string, UploadTask>();
  const downloads = new Map<string, DownloadTask>();
  let taskSeq = 0;

  const emit = (method: string, params: Record<string, unknown>): void => {
    for (const listener of [...eventListeners]) listener({ method, params });
  };
  const emitBinary = (channel: string, data: Uint8Array): void => {
    for (const listener of [...binaryListeners]) listener({ channel, data });
  };

  const emitUploadProgress = (task: UploadTask, transferred: number, status?: string): void => {
    emit("sftp/transfer/progress", {
      taskId: task.taskId,
      connectionId: task.connectionId,
      direction: "upload",
      fileName: task.fileName,
      size: task.size,
      transferred,
      phase: task.phase,
      ...(status ? { status } : {}),
    });
  };

  /** Background push after `sftp/upload/finish`: staged bytes walk onto a
   * `.dbx-upload-<taskId>.part` staging file piece by piece, then one
   * atomic rename lands the target — mirroring the sidecar's proven
   * behavior (S6: no `.part` left after completion; S8: cancel removes the
   * staging file, the target never appears). */
  const pushUpload = (task: UploadTask): void => {
    const staged = new Uint8Array(task.stagedBytes);
    let at = 0;
    for (const chunk of task.chunks) {
      staged.set(chunk, at);
      at += chunk.byteLength;
    }
    const parent = task.remotePath.slice(0, task.remotePath.lastIndexOf("/")) || "/";
    const stagingPath = `${parent}/.dbx-upload-${task.taskId}.part`;
    tree.write(stagingPath, new Uint8Array(0));
    const step = (): void => {
      if (task.cancelled) {
        try {
          tree.delete(stagingPath, false);
        } catch {
          // The cancel handler already removed it (S8 immediate cleanup).
        }
        return;
      }
      if (task.pushedBytes >= staged.byteLength) {
        try {
          tree.rename(stagingPath, task.remotePath);
        } catch (error) {
          console.error(`[mock] staging commit failed for ${task.taskId}: ${String(error)}`);
          return;
        }
        emitUploadProgress(task, staged.byteLength, "completed");
        return;
      }
      const piece = staged.subarray(task.pushedBytes, Math.min(task.pushedBytes + TRANSFER_CHUNK_SIZE, staged.byteLength));
      tree.append(stagingPath, piece);
      task.pushedBytes += piece.byteLength;
      emitUploadProgress(task, task.pushedBytes);
      setTimeout(step, PUSH_DELAY_MS);
    };
    step();
  };

  const invoke = async (method: string, payload?: unknown): Promise<unknown> => {
    const params = (payload ?? {}) as Record<string, unknown>;

    if (method === "sftp/home") return { path: HOME };
    if (method === "sftp/list") return { entries: tree.list(String(params.path ?? "/")) };
    if (method === "sftp/stat") return tree.stat(String(params.path ?? "/"));
    if (method === "sftp/mkdir") {
      tree.mkdir(String(params.path ?? ""));
      return { success: true };
    }
    if (method === "sftp/rename") {
      tree.rename(String(params.sourcePath ?? ""), String(params.targetPath ?? ""));
      return { success: true };
    }
    if (method === "sftp/delete") {
      tree.delete(String(params.path ?? ""), params.recursive === true);
      return { success: true };
    }
    if (method === "sftp/read") {
      const result = tree.read(String(params.path ?? ""), Number(params.offset ?? 0), Number(params.maxBytes ?? 256 * 1024));
      return { dataBase64: bytesToBase64(result.bytes), truncated: result.truncated };
    }
    if (method === "sftp/write") {
      const bytes = base64ToBytes(String(params.dataBase64 ?? ""));
      if (!usesInlineWrite(bytes.byteLength)) {
        throw new Error("Inline sftp/write exceeds the 1 MiB cap; use the transfer queue");
      }
      tree.write(String(params.path ?? ""), bytes);
      return { success: true };
    }

    if (method === "sftp/upload/start") {
      const taskId = `mock-up-${++taskSeq}`;
      const remotePath = String(params.remotePath ?? "");
      uploads.set(taskId, {
        taskId,
        connectionId: String(params.connectionId ?? ""),
        remotePath,
        fileName: remotePath.split("/").filter(Boolean).pop() ?? remotePath,
        size: Number(params.size ?? 0),
        chunks: [],
        stagedBytes: 0,
        pushedBytes: 0,
        phase: "staging",
        cancelled: false,
        finished: false,
      });
      return { taskId, chunkSize: TRANSFER_CHUNK_SIZE };
    }
    if (method === "sftp/upload/finish") {
      const task = uploads.get(String(params.taskId ?? ""));
      if (!task) throw new Error(`Unknown upload task: ${String(params.taskId ?? "")}`);
      task.finished = true;
      task.phase = "uploading";
      setTimeout(() => {
        if (!task.cancelled) pushUpload(task);
      }, 0);
      return { accepted: task.stagedBytes };
    }
    if (method === "sftp/download/start") {
      const remotePath = String(params.remotePath ?? "");
      const stat = tree.stat(remotePath);
      if (stat.kind !== "file") throw new Error(`Not a regular file: ${remotePath}`);
      const offset = Number(params.offset ?? 0);
      const taskId = `mock-down-${++taskSeq}`;
      downloads.set(taskId, {
        taskId,
        connectionId: String(params.connectionId ?? ""),
        remotePath,
        fileName: stat.name,
        size: (stat.size ?? 0) - offset,
        cancelled: false,
      });
      return { taskId, fileName: stat.name, size: (stat.size ?? 0) - offset };
    }
    if (method === "sftp/download/next") {
      const task = downloads.get(String(params.taskId ?? ""));
      if (!task) throw new Error(`Unknown download task: ${String(params.taskId ?? "")}`);
      if (task.cancelled) throw new Error("Task cancelled");
      const offset = Number(params.offset ?? 0);
      const { bytes } = tree.read(task.remotePath, offset, Math.min(DOWNLOAD_CHUNK_SIZE, task.size));
      emitBinary(`sftp/download/${task.taskId}`, encodeUploadFrame(offset, bytes));
      return {
        taskId: task.taskId,
        offset,
        length: bytes.byteLength,
        eof: offset + bytes.byteLength >= task.size,
        fileName: task.fileName,
      };
    }
    if (method === "sftp/download/finish") {
      downloads.delete(String(params.taskId ?? ""));
      return { success: true };
    }

    if (method === "sftp/transfer/status") {
      const taskId = String(params.taskId ?? "");
      const upload = uploads.get(taskId);
      if (upload) {
        return { status: upload.cancelled ? "cancelled" : "running", transferred: upload.pushedBytes, phase: upload.phase };
      }
      const download = downloads.get(taskId);
      if (download) {
        return { status: download.cancelled ? "cancelled" : "running", transferred: 0 };
      }
      throw new Error(`Unknown task: ${taskId}`);
    }
    if (method === "sftp/transfer/cancel") {
      const taskId = String(params.taskId ?? "");
      const upload = uploads.get(taskId);
      if (upload && !upload.cancelled) {
        upload.cancelled = true;
        // The sidecar's cancel removes the remote staging file immediately
        // (registry cancel, S8 evidence); the push loop's guard is a
        // backstop, not the cleanup.
        const parent = upload.remotePath.slice(0, upload.remotePath.lastIndexOf("/")) || "/";
        try {
          tree.delete(`${parent}/.dbx-upload-${taskId}.part`, false);
        } catch {
          // Staging file never created (cancel before the push) is fine.
        }
        emitUploadProgress(upload, upload.pushedBytes, "cancelled");
      }
      const download = downloads.get(taskId);
      if (download && !download.cancelled) {
        download.cancelled = true;
        emit("sftp/transfer/progress", {
          taskId,
          connectionId: download.connectionId,
          direction: "download",
          fileName: download.fileName,
          size: download.size,
          transferred: 0,
          status: "cancelled",
        });
      }
      return { success: true };
    }

    throw new Error(`[mockSftp] unimplemented method: ${method}`);
  };

  const sendBinary = (channel: string, data: Uint8Array): Promise<void> => {
    const prefix = "sftp/upload/";
    if (!channel.startsWith(prefix)) {
      throw new Error(`[mockSftp] unknown binary channel: ${channel}`);
    }
    const task = uploads.get(channel.slice(prefix.length));
    if (!task || task.cancelled) {
      emit("sftp/upload/error", { taskId: channel.slice(prefix.length), error: "Unknown or cancelled upload task" });
      return Promise.resolve();
    }
    const offset = readU64BE(data, 0);
    const chunk = data.slice(8);
    if (offset !== task.stagedBytes) {
      emit("sftp/upload/error", { taskId: task.taskId, error: `Unexpected frame offset ${offset} (expected ${task.stagedBytes})` });
      return Promise.resolve();
    }
    task.chunks.push(chunk);
    task.stagedBytes += chunk.byteLength;
    emit("sftp/upload/ack", { taskId: task.taskId, offset, length: chunk.byteLength, nextOffset: task.stagedBytes });
    emitUploadProgress(task, task.stagedBytes);
    return Promise.resolve();
  };

  const onEvent = (listener: (event: MockHostEvent) => void): (() => void) => {
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  };

  const onBinary = (listener: (event: MockBinaryEvent) => void): (() => void) => {
    binaryListeners.add(listener);
    return () => binaryListeners.delete(listener);
  };

  return { invoke, sendBinary, onEvent, onBinary, tree, HOME };
}
