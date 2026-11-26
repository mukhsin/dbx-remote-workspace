/**
 * Live tail buffer for the log explorer: decoded frames flow in, the list
 * renders out. Restart detection doubles as dedup on reset: within one run
 * the backend only emits strictly increasing offsets (tail.rs emits each
 * line once), so a frame at or below the high-water mark means the stream
 * restarted (rotation or truncation) and the stale buffer must go before
 * the new lines land — even when the rotated control event is still in
 * flight on the JSON channel and arrives after the first frames.
 *
 * Pause keeps the stream alive and spools incoming lines into a bounded
 * pending queue flushed on resume (FR-4.1); past the cap the oldest pending
 * line drops and the skip counter grows, so a paused session can't balloon.
 * Framework-free core, mutated in place like the editor store core.
 */

import { MAX_TAIL_LINES } from "./constants";
import type { TailLine } from "./types";

/** Pending queue bound while paused; tail lines are short but not free. */
const MAX_PENDING_LINES = 2000;

export class TailBuffer {
  readonly lines: TailLine[] = [];
  /** Lines that arrived while paused; flushed into `lines` on resume. */
  private readonly pending: TailLine[] = [];
  /** Highest offset of the current run; restart sentinel. */
  private highWater = -1;
  /** Oldest pending lines dropped because the pause queue filled. */
  skipped = 0;
  /** Oldest live lines dropped because the buffer hit MAX_TAIL_LINES. */
  dropped = 0;
  paused = false;

  get pendingLength(): number {
    return this.pending.length;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) {
      for (const line of this.pending.splice(0)) this.pushLive(line);
    }
  }

  clear(): void {
    this.lines.length = 0;
    this.pending.length = 0;
    this.highWater = -1;
    this.skipped = 0;
    this.dropped = 0;
  }

  /** Drops the whole run (restart/rotation) and arms a fresh high-water mark. */
  restart(): void {
    this.clear();
  }

  append(lines: TailLine[]): void {
    for (const line of lines) this.appendOne(line);
  }

  private appendOne(line: TailLine): void {
    if (this.highWater >= 0 && line.offset <= this.highWater) this.restart();
    this.highWater = Math.max(this.highWater, line.offset);
    if (this.paused) this.pushPending(line);
    else this.pushLive(line);
  }

  private pushLive(line: TailLine): void {
    this.lines.push(line);
    if (this.lines.length > MAX_TAIL_LINES) {
      this.lines.splice(0, this.lines.length - MAX_TAIL_LINES);
      this.dropped += 1;
    }
  }

  private pushPending(line: TailLine): void {
    if (this.pending.length >= MAX_PENDING_LINES) {
      this.pending.shift();
      this.skipped += 1;
    }
    this.pending.push(line);
  }
}
