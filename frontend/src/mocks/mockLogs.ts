/**
 * In-browser mock logs/* lane for ?mock=1, serving one synthetic Log4j-shaped
 * fixture (timestamped entries, stack-trace continuations, a JSON payload
 * message, a multiline XML block) through the real RPC contract of
 * backend/src/main.rs: logs/open, logs/search (envelope + filter), logs/tail
 * start/stop with binary line frames + control events, and chunked export.
 *
 * Smoke scope only: the payload formatter mirrors the JSON shape, other
 * payloads stay raw continuations; parser fidelity belongs to the real
 * sidecar and the U8 e2e run.
 */

import type { MockBinaryEvent, MockHostEvent } from "./mockSftp";

const FIXTURE_PATH_SUFFIXES = [".log", ".out"];

const CONTENT = [
  "2026-11-26 08:59:59,100 DEBUG com.app.Start (Start.java:42) - bootstrapping service",
  "\tat java.base/java.lang.Thread.run(Thread.java:833)",
  "\tat com.app.Start.init(Start.java:50)",
  "2026-11-26 09:00:01,200 INFO com.app.Http (Http.java:88) - listening on :8443",
  "2026-11-26 09:00:05,300 ERROR com.app.Db (Db.java:201) - AdapterException: connection refused",
  "\tat com.app.Db.connect(Db.java:210)",
  "\tat com.app.DbPool.lambda$1(DbPool.java:77)",
  "2026-11-26 09:00:07,400 WARN com.app.Auth (Auth.java:59) - token refresh failed, retrying",
  '2026-11-26 09:01:12,000 ERROR com.app.Svc (Svc.java:310) - Request Message={"applicationId":"APP-77","custInfo":{"name":"Budi","tier":"gold"},"amount":150000}',
  "2026-11-26 09:02:00,500 DEBUG com.app.Svc (Svc.java:318) - request =",
  '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">',
  "  <soap:Body><payment><id>TRX-1</id></payment></soap:Body>",
  "</soap:Envelope>",
  '2026-11-26 09:03:33,900 ERROR com.app.Db (Db.java:201) - ORA-01400: cannot insert NULL into ("LEDGER"."TXN"."ID")',
  "2026-11-26 09:04:01,100 INFO com.app.Http (Http.java:91) - health check ok",
].join("\n");

interface MockEntry {
  no: number;
  ts: string;
  level: string;
  message: string;
  payload?: string;
  raw: string;
}

// Log4j layout: date,ms LEVEL logger (location) - message; the location
// group stays optional so plain `LEVEL logger - message` also matches.
const ENTRY_LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),(\d{3}) (\w+) \S+ (?:\([^)]*\) )?- (.*)$/;

function parseEntries(): MockEntry[] {
  const lines = CONTENT.split("\n");
  const entries: MockEntry[] = [];
  let current: MockEntry | undefined;
  for (const line of lines) {
    const match = ENTRY_LINE.exec(line);
    if (match) {
      current = {
        no: entries.length + 1,
        ts: `${match[1].replace(" ", "T")}.${match[2]}`,
        level: match[3],
        message: match[4],
        raw: line,
      };
      const json = /(\{.*\})/.exec(match[4]);
      if (json) {
        try {
          current.payload = JSON.stringify(JSON.parse(json[1]), null, 2);
        } catch {
          // Not JSON after all; stays message text.
        }
      }
      entries.push(current);
    } else if (current) {
      current.raw += `\n${line}`;
    }
  }
  return entries;
}

/** Live-tail append cadence for the smoke: one synthetic line per second. */
const APPEND_DELAY_MS = 1000;
const APPEND_LIMIT = 30;

export function createMockLogs() {
  const eventListeners = new Set<(event: MockHostEvent) => void>();
  const binaryListeners = new Set<(event: MockBinaryEvent) => void>();
  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const entries = parseEntries();

  const emit = (method: string, params: Record<string, unknown>): void => {
    for (const listener of [...eventListeners]) listener({ method, params });
  };
  const emitBinary = (channel: string, data: Uint8Array): void => {
    for (const listener of [...binaryListeners]) listener({ channel, data });
  };

  const frame = (offset: number, text: string): Uint8Array => {
    const bytes = new TextEncoder().encode(text);
    const out = new Uint8Array(8 + bytes.byteLength + 1);
    new DataView(out.buffer).setBigUint64(0, BigInt(offset), false);
    out.set(bytes, 8);
    out[out.byteLength - 1] = 0x0a;
    return out;
  };

  function matches(entry: MockEntry, filter: Record<string, unknown>): boolean {
    const results: boolean[] = [];
    const keyword = typeof filter.keyword === "string" ? filter.keyword.trim() : "";
    if (keyword !== "") {
      // Case-insensitive, matching the sidecar's keyword semantics.
      const message = entry.message.toLowerCase();
      results.push(keyword
        .split(/\s+/)
        .every((term) => message.includes(term.toLowerCase())));
    }
    if (typeof filter.regex === "string" && filter.regex.trim() !== "") {
      results.push(new RegExp(filter.regex).test(entry.message));
    }
    if (typeof filter.level === "string" && filter.level !== "") {
      results.push(entry.level === filter.level);
    }
    const timeOf = (value: unknown) => {
      const text = typeof value === "string" ? value.trim() : "";
      return text === "" ? undefined : new Date(text.replace(" ", "T")).getTime();
    };
    const from = timeOf(filter.timeFrom);
    if (from !== undefined) results.push(new Date(entry.ts).getTime() >= from);
    const to = timeOf(filter.timeTo);
    if (to !== undefined) results.push(new Date(entry.ts).getTime() <= to);
    const join = filter.join === "or" ? results.some((hit) => hit) : results.every((hit) => hit);
    return results.length === 0 ? true : join;
  }

  function continuationLines(list: MockEntry[]): number {
    return list.reduce((count, entry) => count + entry.raw.split("\n").length - 1, 0);
  }

  const invoke = async (method: string, payload?: unknown): Promise<unknown> => {
    const params = (payload ?? {}) as Record<string, unknown>;
    const file = typeof params.file === "string" ? params.file : "";
    if (!FIXTURE_PATH_SUFFIXES.some((suffix) => file.endsWith(suffix))) {
      throw new Error(`[mockLogs] file not found: ${file || "(none)"}`);
    }
    if (method === "logs/open") {
      return { parser: "log4j", entries: entries.length, continuationLines: continuationLines(entries) };
    }
    if (method === "logs/search") {
      const filter = (params.filter ?? {}) as Record<string, unknown>;
      const pageSize = Math.min(Math.max(1, Number(params.pageSize) || 100), 500);
      const page = Math.max(1, Number(params.page) || 1);
      const matched = entries.filter((entry) => matches(entry, filter));
      const sort = params.sort === "desc" ? [...matched].reverse() : matched;
      const slice = sort.slice((page - 1) * pageSize, page * pageSize);
      return {
        total: matched.length,
        page,
        pageSize,
        truncated: false,
        parser: "log4j",
        entries: slice.map((entry) => ({
          no: entry.no,
          ts: entry.ts,
          level: entry.level,
          message: entry.message,
          ...(entry.payload ? { payload: entry.payload } : {}),
          raw: entry.raw,
        })),
      };
    }
    if (method === "logs/tail/start") {
      const prefix = typeof params.connectionId === "string" ? params.connectionId : "mock";
      const id = `${prefix}:${file}:${Date.now()}`;
      emit("logs/tail/event", { streamId: id, type: "reset", fromLine: 1, toLine: entries.length, size: CONTENT.length });
      let offset = 0;
      for (const entry of entries) {
        emitBinary(`logs/tail/${id}`, frame(offset, entry.raw));
        offset += entry.raw.length + 1;
      }
      emit("logs/tail/event", { streamId: id, type: "eof", size: CONTENT.length });
      let appended = 0;
      const timer = setInterval(() => {
        appended += 1;
        if (appended > APPEND_LIMIT) {
          clearInterval(timer);
          timers.delete(id);
          return;
        }
        const line = `2026-11-26 09:05:${String(20 + appended).padStart(2, "0")},000 INFO com.app.Heart (Heart.java:7) - heartbeat ${appended}`;
        emitBinary(`logs/tail/${id}`, frame(offset, line));
        offset += line.length + 1;
        emit("logs/tail/event", { streamId: id, type: "eof", size: offset });
      }, APPEND_DELAY_MS);
      timers.set(id, timer);
      return { streamId: id };
    }
    if (method === "logs/tail/stop") {
      const timer = timers.get(String(params.streamId));
      if (timer) {
        clearInterval(timer);
        timers.delete(String(params.streamId));
        return { success: true };
      }
      throw new Error(`[mockLogs] tail stream was not found: ${params.streamId}`);
    }
    if (method === "logs/export") {
      const filter = (params.filter ?? {}) as Record<string, unknown>;
      const cursor = (params.cursor ?? {}) as { line?: number; offset?: number };
      const line = cursor.line ?? 0;
      const offset = cursor.offset ?? 0;
      const matched = entries.filter((entry) => matches(entry, filter));
      // Small chunks on purpose: the smoke sees the cursor echo loop over
      // several RPC round trips (the sidecar caps at 5000 lines / 1 MiB).
      const chunkSize = 3;
      const slice = matched.slice(line, line + chunkSize);
      const lines = slice.map((entry) => entry.raw + "\n");
      const bytes = lines.reduce((sum, text) => sum + text.length, 0);
      const nextLine = line + slice.length;
      return {
        lines,
        nextLine,
        nextOffset: offset + bytes,
        eof: nextLine >= matched.length,
      };
    }
    throw new Error(`[mockLogs] unimplemented method: ${method}`);
  };

  return {
    invoke,
    onEvent: (listener: (event: MockHostEvent) => void): (() => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onBinary: (listener: (event: MockBinaryEvent) => void): (() => void) => {
      binaryListeners.add(listener);
      return () => binaryListeners.delete(listener);
    },
  };
}
