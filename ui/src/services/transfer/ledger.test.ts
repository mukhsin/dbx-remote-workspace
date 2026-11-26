import { describe, expect, it } from "vitest";
import {
  compareTransferTasks,
  isTerminalStatus,
  mergeTransferProgress,
  normalizeTransferPhase,
  normalizeTransferStatus,
  sortTransferTasks,
  transferCancelReason,
  transferPercent,
} from "./ledger";

describe("mergeTransferProgress", () => {
  it("routing staging bytes keeps the push counter untouched", () => {
    let state = mergeTransferProgress(undefined, { size: 100, phase: "staging", transferred: 40 });
    expect(state).toMatchObject({ staged: 40, transferred: 0, size: 100, phase: "staging" });
    state = mergeTransferProgress(state, { phase: "uploading", transferred: 10 });
    expect(state).toMatchObject({ staged: 40, transferred: 10, size: 100, phase: "uploading" });
  });

  it("is monotonic within the uploading phase", () => {
    let state = mergeTransferProgress(undefined, { phase: "uploading", size: 100, transferred: 50 });
    state = mergeTransferProgress(state, { phase: "uploading", transferred: 30 });
    expect(state.transferred).toBe(50);
    state = mergeTransferProgress(state, { phase: "uploading", transferred: 70 });
    expect(state.transferred).toBe(70);
  });

  it("a phase switch resets the counter once", () => {
    let state = mergeTransferProgress(undefined, { phase: "uploading", size: 100, transferred: 50 });
    state = mergeTransferProgress(state, { phase: "staging", transferred: 20 });
    expect(state).toMatchObject({ transferred: 50, staged: 20 });
    state = mergeTransferProgress(state, { phase: "uploading", transferred: 5 });
    expect(state.transferred).toBe(5);
  });

  it("a phase-less completed event snaps transferred to size", () => {
    const state = mergeTransferProgress({ transferred: 30, size: 100 }, { status: "completed", size: 100 });
    expect(state.transferred).toBe(100);
  });

  it("garbage counters fall back to the previous state", () => {
    const state = mergeTransferProgress({ transferred: 30, size: 100 }, { transferred: -5, size: "big" });
    expect(state).toMatchObject({ transferred: 30, size: 100 });
  });
});

describe("status and phase normalization", () => {
  it("unknown statuses fall back", () => {
    expect(normalizeTransferStatus("completed")).toBe("completed");
    expect(normalizeTransferStatus("weird", "running")).toBe("running");
    expect(normalizeTransferStatus(undefined, "queued")).toBe("queued");
  });

  it("terminal detection covers completed, cancelled and failed", () => {
    expect(isTerminalStatus("completed")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("running")).toBe(false);
    expect(isTerminalStatus("queued")).toBe(false);
  });

  it("only M2 phases survive", () => {
    expect(normalizeTransferPhase("staging")).toBe("staging");
    expect(normalizeTransferPhase("uploading")).toBe("uploading");
    expect(normalizeTransferPhase("compressing")).toBeUndefined();
  });
});

describe("transferCancelReason", () => {
  it("maps error codes to backend reason slugs", () => {
    expect(transferCancelReason(Object.assign(new Error("x"), { code: "transfer-cancelled" }))).toBe("user");
    expect(transferCancelReason(Object.assign(new Error("x"), { code: "upload-read-failed" }))).toBe("local-read-error");
    expect(transferCancelReason(Object.assign(new Error("x"), { code: "upload-append-failed" }))).toBe("append-failed");
    expect(transferCancelReason(new Error("x"))).toBe("client-error");
  });
});

describe("transferPercent", () => {
  it("handles normal, zero-size and overflowing inputs", () => {
    expect(transferPercent({ size: 200, transferred: 100, status: "running" })).toBe(50);
    expect(transferPercent({ size: 0, transferred: 0, status: "completed" })).toBe(100);
    expect(transferPercent({ size: 0, transferred: 0, status: "running" })).toBe(0);
    expect(transferPercent({ size: 10, transferred: 99, status: "running" })).toBe(100);
  });
});

describe("sortTransferTasks", () => {
  it("live rows first ascending, terminal rows after descending", () => {
    const rows = [
      { taskId: "old-done", status: "completed", joinedAt: 1 },
      { taskId: "b-run", status: "running", joinedAt: 30 },
      { taskId: "new-done", status: "failed", joinedAt: 40 },
      { taskId: "a-run", status: "running", joinedAt: 20 },
    ];
    expect(sortTransferTasks(rows).map((row) => row.taskId)).toEqual(["a-run", "b-run", "new-done", "old-done"]);
  });

  it("taskId breaks ties", () => {
    expect(compareTransferTasks({ taskId: "a", status: "running" }, { taskId: "b", status: "running" })).toBeLessThan(0);
    expect(compareTransferTasks({ taskId: "a", status: "running" }, { taskId: "a", status: "running" })).toBe(0);
  });
});
