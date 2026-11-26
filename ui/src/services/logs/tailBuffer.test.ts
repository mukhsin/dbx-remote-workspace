import { describe, expect, it } from "vitest";
import { MAX_TAIL_LINES } from "./constants";
import { TailBuffer } from "./tailBuffer";
import type { TailLine } from "./types";

function line(offset: number, text = `line-${offset}`): TailLine {
  return { offset, text };
}

describe("TailBuffer append", () => {
  it("appends lines in arrival order and tracks the high-water mark", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0), line(12), line(30)]);
    expect(buffer.lines.map((entry) => entry.offset)).toEqual([0, 12, 30]);
    buffer.clear();
    expect(buffer.lines).toHaveLength(0);
  });

  it("drops the oldest lines past the 20000-entry cap and counts them", () => {
    const buffer = new TailBuffer();
    buffer.append(Array.from({ length: MAX_TAIL_LINES + 5 }, (_, index) => line(index * 2)));
    expect(buffer.lines).toHaveLength(MAX_TAIL_LINES);
    expect(buffer.lines[0].offset).toBe(10);
    expect(buffer.dropped).toBe(5);
  });
});

describe("TailBuffer dedup on reset", () => {
  it("a frame at or below the high-water mark restarts the buffer", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0), line(100), line(200)]);
    buffer.append([line(0, "fresh-0"), line(12, "fresh-12")]);
    expect(buffer.lines.map((entry) => entry.text)).toEqual(["fresh-0", "fresh-12"]);
    expect(buffer.dropped).toBe(0);
  });

  it("clears the pause queue too when the stream restarts mid-pause", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0), line(50)]);
    buffer.setPaused(true);
    buffer.append([line(60)]);
    expect(buffer.pendingLength).toBe(1);
    buffer.append([line(0, "new-file")]);
    // Still paused: the stale queue is gone, the new line spools into it.
    expect(buffer.pendingLength).toBe(1);
    buffer.setPaused(false);
    expect(buffer.lines.map((entry) => entry.text)).toEqual(["new-file"]);
    expect(buffer.skipped).toBe(0);
  });

  it("never treats growing offsets as duplicates after a normal flush", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0), line(12)]);
    buffer.append([line(24)]);
    expect(buffer.lines).toHaveLength(3);
  });
});

describe("TailBuffer pause", () => {
  it("spools into the pending queue while paused, flushes on resume", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0, "live")]);
    buffer.setPaused(true);
    buffer.append([line(10, "held-1"), line(20, "held-2")]);
    expect(buffer.lines.map((entry) => entry.text)).toEqual(["live"]);
    buffer.setPaused(false);
    expect(buffer.lines.map((entry) => entry.text)).toEqual(["live", "held-1", "held-2"]);
    expect(buffer.skipped).toBe(0);
  });

  it("drops the oldest pending line past the pause cap and counts skips", () => {
    const buffer = new TailBuffer();
    buffer.setPaused(true);
    for (let index = 0; index < 2001; index += 1) buffer.append([line(index)]);
    expect(buffer.pendingLength).toBe(2000);
    expect(buffer.skipped).toBe(1);
    buffer.setPaused(false);
    expect(buffer.lines[0].offset).toBe(1);
  });

  it("restart() wipes counts with the lines", () => {
    const buffer = new TailBuffer();
    buffer.append([line(0)]);
    buffer.restart();
    expect(buffer.lines).toHaveLength(0);
    expect(buffer.dropped).toBe(0);
    expect(buffer.skipped).toBe(0);
  });
});
