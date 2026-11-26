import { afterEach, describe, expect, it, vi } from "vitest";
import { usesInlineWrite } from "./constants";
import { TransferEngine } from "./engine";
import type { TransferHostEvent, TransferTransport, UploadRequest } from "./types";

class FakeTransport implements TransferTransport {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly frames: Array<{ channel: string; data: Uint8Array }> = [];
  readonly listeners = new Set<(event: TransferHostEvent) => void>();
  readonly replies = new Map<string, (params: Record<string, unknown>) => unknown>();

  invoke<T = unknown>(method: string, params?: unknown): Promise<T> {
    const typed = (params ?? {}) as Record<string, unknown>;
    this.calls.push({ method, params: typed });
    const reply = this.replies.get(method);
    if (!reply) return Promise.reject(new Error(`fake transport: no reply scripted for ${method}`));
    return Promise.resolve(reply(typed) as T);
  }

  sendBinary(channel: string, data: Uint8Array): Promise<void> {
    this.frames.push({ channel, data });
    return Promise.resolve();
  }

  onEvent(listener: (event: TransferHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: TransferHostEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  emitProgress(params: Record<string, unknown>): void {
    this.emit({ kind: "event", method: "sftp/transfer/progress", params });
  }

  emitBinary(channel: string, data: Uint8Array): void {
    this.emit({ kind: "binary", channel, data });
  }

  ack(taskId: string, nextOffset: number): void {
    this.emit({ kind: "event", method: "sftp/upload/ack", params: { taskId, offset: 0, length: nextOffset, nextOffset } });
  }

  callsOf(method: string): Array<Record<string, unknown>> {
    return this.calls.filter((call) => call.method === method).map((call) => call.params);
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0);

function downloadFrame(offset: number, length: number): Uint8Array {
  const payload = new Uint8Array(8 + length).fill(0xcd);
  new DataView(payload.buffer).setBigUint64(0, BigInt(offset), false);
  return payload;
}

function source(bytes: Uint8Array): UploadRequest["readChunk"] {
  return async (offset, length) => bytes.slice(offset, offset + length);
}

describe("upload state machine", () => {
  it("moves queued -> running -> completed on the terminal progress event", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.replies.set("sftp/upload/start", () => ({ taskId: "task-1", chunkSize: 256 * 1024 }));
    t.replies.set("sftp/upload/finish", () => ({ accepted: 10 }));
    t.replies.set("sftp/transfer/cancel", () => ({ success: true }));
    t.replies.set("sftp/transfer/status", () => ({ taskId: "task-1", status: "running", transferred: 0 }));
    const engine = new TransferEngine(t);
    const bytes = new Uint8Array(10).fill(1);
    const run = engine.enqueueUpload({ connectionId: "c1", fileName: "a.bin", remotePath: "/r/a.bin", size: bytes.length, readChunk: source(bytes) });
    expect(engine.tasks().map((task) => task.status)).toEqual(["queued"]);
    await flush();
    expect(engine.task("pending-upload-1")).toBeUndefined();
    expect(engine.task("task-1")?.status).toBe("running");
    expect(t.frames).toHaveLength(1);
    expect(Array.from(t.frames[0]!.data)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, ...bytes]);
    t.ack("task-1", 10);
    await flush();
    expect(t.callsOf("sftp/upload/finish")).toEqual([{ taskId: "task-1" }]);
    t.emitProgress({ taskId: "task-1", connectionId: "c1", direction: "upload", fileName: "a.bin", size: 10, transferred: 10, phase: "uploading", status: "completed" });
    await expect(run).resolves.toBeUndefined();
    expect(engine.task("task-1")?.status).toBe("completed");
    expect(engine.task("task-1")?.transferred).toBe(10);
  });

  it("re-sends the chunk on the ack-loss ladder and repeats the last rung", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.replies.set("sftp/upload/start", () => ({ taskId: "task-1", chunkSize: 256 * 1024 }));
    t.replies.set("sftp/upload/finish", () => ({ accepted: 10 }));
    t.replies.set("sftp/transfer/cancel", () => ({ success: true }));
    t.replies.set("sftp/transfer/status", () => ({ taskId: "task-1", status: "running", transferred: 0 }));
    const engine = new TransferEngine(t);
    const bytes = new Uint8Array(10).fill(2);
    const run = engine.enqueueUpload({ connectionId: "c1", fileName: "a.bin", remotePath: "/r/a.bin", size: bytes.length, readChunk: source(bytes) });
    await flush();
    expect(t.frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(engine.task("task-1")?.ackLagging).toBe(true);
    expect(t.callsOf("sftp/transfer/status")).toHaveLength(1);
    expect(t.frames).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(t.frames).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.frames).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.frames).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.frames).toHaveLength(6);
    t.ack("task-1", 10);
    await flush();
    expect(engine.task("task-1")?.ackLagging).toBeUndefined();
    t.emitProgress({ taskId: "task-1", connectionId: "c1", direction: "upload", fileName: "a.bin", size: 10, transferred: 10, phase: "uploading", status: "completed" });
    await expect(run).resolves.toBeUndefined();
  });

  it("completes through the watchdog when the terminal event is lost", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.replies.set("sftp/upload/start", () => ({ taskId: "task-1", chunkSize: 256 * 1024 }));
    t.replies.set("sftp/upload/finish", () => ({ accepted: 10 }));
    t.replies.set("sftp/transfer/status", () => ({ taskId: "task-1", status: "completed", transferred: 10 }));
    const engine = new TransferEngine(t);
    const bytes = new Uint8Array(10).fill(3);
    const run = engine.enqueueUpload({ connectionId: "c1", fileName: "a.bin", remotePath: "/r/a.bin", size: bytes.length, readChunk: source(bytes) });
    await flush();
    t.ack("task-1", 10);
    await flush();
    expect(t.callsOf("sftp/transfer/status")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(run).resolves.toBeUndefined();
    expect(engine.task("task-1")?.status).toBe("completed");
    expect(engine.task("task-1")?.transferred).toBe(10);
    expect(t.callsOf("sftp/transfer/status")).toHaveLength(1);
  });

  it("cancel mid-upload: terminal cancelled, no further frames", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.replies.set("sftp/upload/start", () => ({ taskId: "task-1", chunkSize: 10 }));
    t.replies.set("sftp/upload/finish", () => ({ accepted: 20 }));
    t.replies.set("sftp/transfer/cancel", () => ({ success: true }));
    t.replies.set("sftp/transfer/status", () => ({ taskId: "task-1", status: "cancelled", transferred: 10 }));
    const engine = new TransferEngine(t);
    const bytes = new Uint8Array(20).fill(4);
    const run = engine.enqueueUpload({ connectionId: "c1", fileName: "a.bin", remotePath: "/r/a.bin", size: bytes.length, readChunk: source(bytes) });
    await flush();
    t.ack("task-1", 10);
    await flush();
    expect(t.frames).toHaveLength(2);
    const outcome = run.catch((error) => error);
    await expect(engine.cancelTransfer("task-1")).resolves.toBeUndefined();
    await flush();
    const cancels = t.callsOf("sftp/transfer/cancel");
    expect(cancels.length).toBeGreaterThanOrEqual(1);
    expect(cancels.every((params) => params.reason === "user")).toBe(true);
    t.emitProgress({ taskId: "task-1", connectionId: "c1", direction: "upload", fileName: "a.bin", size: 20, transferred: 10, status: "cancelled" });
    await flush();
    expect(engine.task("task-1")?.status).toBe("cancelled");
    await expect(outcome).resolves.toMatchObject({ code: "transfer-cancelled" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.frames).toHaveLength(2);
  });
});

describe("download pipeline", () => {
  function scriptedDownload(t: FakeTransport, size = 20): void {
    t.replies.set("sftp/download/start", () => ({ taskId: "dl-1", fileName: "f.bin", size }));
    t.replies.set("sftp/download/next", (params) => {
      const offset = Number(params.offset);
      return { taskId: "dl-1", offset, length: 10, eof: offset >= size - 10, fileName: "f.bin" };
    });
    t.replies.set("sftp/download/finish", () => ({ taskId: "dl-1" }));
    t.replies.set("sftp/transfer/cancel", () => ({ success: true }));
  }

  it("walks next/eof and assembles the bytes in order", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    scriptedDownload(t);
    const engine = new TransferEngine(t);
    const run = engine.enqueueDownload({ connectionId: "c1", fileName: "f.bin", remotePath: "/r/f.bin" });
    await flush();
    expect(engine.task("dl-1")?.status).toBe("running");
    t.emitBinary("sftp/download/dl-1", downloadFrame(0, 10));
    await flush();
    t.emitBinary("sftp/download/dl-1", downloadFrame(10, 10));
    const bytes = await run;
    expect(bytes.byteLength).toBe(20);
    expect(Array.from(bytes.slice(0, 1))).toEqual([0xcd]);
    expect(engine.task("dl-1")?.status).toBe("completed");
    expect(engine.task("dl-1")?.transferred).toBe(20);
    expect(t.callsOf("sftp/download/finish")).toEqual([{ taskId: "dl-1" }]);
  });

  it("refuses an offset gap: nothing spliced, the walk fails instead", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    scriptedDownload(t);
    const engine = new TransferEngine(t);
    const run = engine.enqueueDownload({ connectionId: "c1", fileName: "f.bin", remotePath: "/r/f.bin" });
    const outcome = run.catch((error) => error);
    await flush();
    t.emitBinary("sftp/download/dl-1", downloadFrame(4, 10));
    await flush();
    expect(engine.task("dl-1")?.transferred).toBe(0);
    expect(engine.task("dl-1")?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(((await outcome) as Error).message).toMatch(/timed out/);
    expect(engine.task("dl-1")?.transferred).toBe(0);
    expect(t.callsOf("sftp/transfer/cancel")).toEqual([{ taskId: "dl-1", reason: "client-error" }]);
    t.emitProgress({ taskId: "dl-1", connectionId: "c1", direction: "download", fileName: "f.bin", size: 20, transferred: 0, status: "failed", error: "offset mismatch" });
    await flush();
    expect(engine.task("dl-1")?.status).toBe("failed");
    expect(engine.task("dl-1")?.error).toBe("offset mismatch");
  });
});

describe("terminal retention ring", () => {
  it("caps the ledger at 200 terminal rows and sweeps them after 30s", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    const engine = new TransferEngine(t);
    for (let i = 0; i < 210; i += 1) {
      t.emitProgress({ taskId: `t-${i}`, connectionId: "c1", direction: "upload", fileName: `f-${i}`, size: 1, transferred: 1, status: "completed" });
    }
    expect(engine.tasks()).toHaveLength(200);
    expect(engine.task("t-0")).toBeUndefined();
    expect(engine.task("t-9")).toBeUndefined();
    expect(engine.task("t-10")).toBeDefined();
    expect(engine.task("t-209")).toBeDefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(engine.task("t-209")).toBeUndefined();
  });
});

describe("inline write policy", () => {
  it("keeps files at or under 1 MiB on the inline sftp/write lane", () => {
    expect(usesInlineWrite(0)).toBe(true);
    expect(usesInlineWrite(1024 * 1024)).toBe(true);
    expect(usesInlineWrite(1024 * 1024 + 1)).toBe(false);
    expect(usesInlineWrite(Number.NaN)).toBe(false);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
