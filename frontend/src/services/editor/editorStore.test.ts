import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../sftp";
import { CONFLICT_HASH_MAX_BYTES } from "./conflict";
import { EditorStore } from "./editorStore";
import type { EditorDoc, SaveTransport } from "./editorStore";

const MIB = 1024 * 1024;
const encoder = new TextEncoder();

/**
 * Mutable remote stand-in: open/save/refine all read through the same
 * `bytes`+`modifiedAt`, so `replace`/`touch` simulate a peer editing between
 * two calls, and the write spies double as the S14 "remote unchanged" proof.
 */
function fakeRemote(initial: Uint8Array) {
  let bytes = initial;
  let modifiedAt = 1_000;
  let statError: string | null = null;
  let writeError: string | null = null;
  let writeGate: Promise<void> | null = null;
  const calls = { inline: 0, chunked: 0, notify: 0, reads: 0 };
  const transport: SaveTransport = {
    async stat() {
      if (statError) throw new Error(statError);
      return { size: bytes.byteLength, kind: "file", modifiedAt };
    },
    async read(_path, offset, maxBytes) {
      calls.reads += 1;
      const end = Math.min(offset + maxBytes, bytes.byteLength);
      const slice = offset >= end ? new Uint8Array(0) : bytes.subarray(offset, end);
      return { dataBase64: bytesToBase64(slice), truncated: end < bytes.byteLength };
    },
    async writeInline(_path, next) {
      calls.inline += 1;
      if (writeGate) await writeGate;
      if (writeError) throw new Error(writeError);
      bytes = Uint8Array.from(next);
      modifiedAt += 1;
    },
    async writeChunked(_path, next) {
      calls.chunked += 1;
      bytes = Uint8Array.from(next);
      modifiedAt += 1;
    },
    notifyChange() {
      calls.notify += 1;
    },
  };
  let changes = 0;
  const store = new EditorStore(transport, () => {
    changes += 1;
  });
  return {
    store,
    calls,
    changes: () => changes,
    remoteBytes: () => bytes,
    touch: () => {
      modifiedAt += 1;
    },
    replace: (next: Uint8Array) => {
      bytes = next;
      modifiedAt += 1;
    },
    failStat: (message: string) => {
      statError = message;
    },
    failWrite: (message: string) => {
      writeError = message;
    },
    holdWrites: (gate: Promise<void>) => {
      writeGate = gate;
    },
  };
}

async function openDoc(store: EditorStore, path = "/etc/app.conf"): Promise<EditorDoc> {
  const opened = await store.open("conn-1", path);
  if (!opened.ok) throw new Error(`fixture open failed: ${opened.message}`);
  return opened.doc;
}

describe("open and edit state", () => {
  it("opens clean with a captured baseline", async () => {
    const { store, calls } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    expect(doc.id).toBe("1");
    expect(doc.name).toBe("app.conf");
    expect(doc.connectionId).toBe("conn-1");
    expect(doc.status).toBe("clean");
    expect(doc.baseline).toEqual({ size: 6, modifiedAt: 1_000 });
    expect(doc.draft).toBe("hello\n");
    expect(doc.conflict).toBeNull();
    expect(doc.saving).toBe(false);
    expect(calls.notify).toBe(0);
  });

  it("setText marks dirty, reverting marks clean, onChange fires", async () => {
    const { store, changes } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    const before = changes();
    store.setText(doc.id, "hello\nworld\n");
    expect(doc.status).toBe("dirty");
    expect(changes()).toBeGreaterThan(before);
    store.setText(doc.id, "hello\n");
    expect(doc.status).toBe("clean");
  });

  it("open rejections surface as values with the original reason", async () => {
    const { store } = fakeRemote(encoder.encode("text but wrong extension"));
    const opened = await store.open("conn-1", "/opt/app/payload.exe");
    expect(opened).toMatchObject({ ok: false, reason: "binary-extension" });
    expect(store.docs()).toHaveLength(0);
  });
});

describe("save happy paths", () => {
  it("an unchanged remote saves via the inline lane and re-baselines", async () => {
    const { store, calls, remoteBytes } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: true, lane: "inline" });
    expect(calls.inline).toBe(1);
    expect(calls.chunked).toBe(0);
    expect(calls.notify).toBe(1);
    expect(doc.status).toBe("clean");
    expect(doc.baselineText).toBe("hello\n");
    expect(doc.baseline).toEqual({ size: 6, modifiedAt: 1_001 });
    expect(Array.from(remoteBytes())).toEqual(Array.from(encoder.encode("hello\n")));
  });

  it("a draft above 1 MiB routes through the chunked lane", async () => {
    const { store, calls } = fakeRemote(encoder.encode("small\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "a".repeat(MIB + 1));
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: true, lane: "chunked" });
    expect(calls.chunked).toBe(1);
    expect(calls.inline).toBe(0);
    expect(doc.baseline.size).toBe(MIB + 1);
  });

  it("an mtime-only touch on a small file refines to same and writes", async () => {
    const { store, calls, touch } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    const readsAfterOpen = calls.reads;
    touch();
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: true, lane: "inline" });
    expect(calls.inline).toBe(1);
    // Exactly one refinement read past the open flow.
    expect(calls.reads).toBe(readsAfterOpen + 1);
    expect(doc.status).toBe("clean");
    expect(doc.conflict).toBeNull();
  });

  it("a latin-1 fixture saves byte-identical with the auto choice", async () => {
    // Raw 0xE9 invalidates UTF-8 (TextEncoder alone cannot produce latin-1);
    // the replacement share stays under the sniff's 10% binary threshold.
    const original = Uint8Array.from([...encoder.encode("config value: cl"), 0xe9, ...encoder.encode(" = true\n")]);
    const { store, remoteBytes } = fakeRemote(original);
    const doc = await openDoc(store);
    expect(doc.encoding).toEqual({ encoding: "latin-1", bom: false });
    expect(doc.draft).toBe("config value: clé = true\n");
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: true, lane: "inline" });
    expect(Array.from(remoteBytes())).toEqual(Array.from(original));
  });
});

describe("conflict refusal (S14)", () => {
  it("refuses a stale save with a content-changed verdict and never writes", async () => {
    const { store, calls, remoteBytes, replace } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "my local edit\n");
    replace(encoder.encode("someone else edited\n"));
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: false, conflicted: true });
    expect(doc.status).toBe("stale");
    expect(doc.conflict?.verdict).toBe("content-changed");
    expect(doc.conflict?.message).toMatch(/changed on the server/);
    expect(calls.inline + calls.chunked).toBe(0);
    expect(Array.from(remoteBytes())).toEqual(Array.from(encoder.encode("someone else edited\n")));
  });

  it("a failed save-time stat yields an undeterminable conflict, not a write", async () => {
    const { store, calls, failStat } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "edited\n");
    failStat("sftp channel closed");
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: false, conflicted: true });
    expect(doc.conflict?.verdict).toBe("undeterminable");
    expect(doc.conflict?.message).toMatch(/could not be confirmed/);
    expect(calls.inline + calls.chunked).toBe(0);
  });

  it("mtime noise above the 256 KiB cap conflicts without a refinement read", async () => {
    const { store, calls, touch } = fakeRemote(encoder.encode("a".repeat(CONFLICT_HASH_MAX_BYTES + 1)));
    const doc = await openDoc(store);
    const readsAfterOpen = calls.reads;
    touch();
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: false, conflicted: true });
    expect(doc.conflict?.verdict).toBe("content-changed");
    expect(calls.reads).toBe(readsAfterOpen);
    expect(calls.inline + calls.chunked).toBe(0);
  });
});

describe("conflict resolution", () => {
  it("resolveConflict overwrite then writes, clears the conflict, re-baselines", async () => {
    const { store, calls, remoteBytes, replace } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "my local edit\n");
    replace(encoder.encode("someone else edited\n"));
    await store.save(doc.id);
    await store.resolveConflict(doc.id, "overwrite");
    expect(calls.inline).toBe(1);
    expect(doc.status).toBe("clean");
    expect(doc.conflict).toBeNull();
    expect(doc.baselineText).toBe("my local edit\n");
    expect(Array.from(remoteBytes())).toEqual(Array.from(encoder.encode("my local edit\n")));
  });

  it("an explicit overwrite flag bypasses the conflict and writes", async () => {
    const { store, calls, replace } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "deliberate overwrite\n");
    replace(encoder.encode("someone else edited\n"));
    const result = await store.save(doc.id, { overwrite: true });
    expect(result).toEqual({ ok: true, lane: "inline" });
    expect(calls.inline).toBe(1);
    expect(doc.status).toBe("clean");
  });

  it("resolveConflict cancel keeps the draft stale without writing", async () => {
    const { store, calls, replace } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "my local edit\n");
    replace(encoder.encode("someone else edited\n"));
    await store.save(doc.id);
    await store.resolveConflict(doc.id, "cancel");
    expect(doc.conflict).toBeNull();
    expect(doc.draft).toBe("my local edit\n");
    expect(doc.status).toBe("stale");
    expect(calls.inline + calls.chunked).toBe(0);
    store.setText(doc.id, "my local edit v2\n");
    expect(doc.status).toBe("dirty");
  });
});

describe("failure handling", () => {
  it("a write failure lands in doc.error without crashing or mutating remote", async () => {
    const { store, remoteBytes, failWrite } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "edited\n");
    failWrite("disk quota exceeded");
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: false, error: "disk quota exceeded" });
    expect(doc.error).toBe("disk quota exceeded");
    expect(doc.status).toBe("dirty");
    expect(doc.saving).toBe(false);
    expect(Array.from(remoteBytes())).toEqual(Array.from(encoder.encode("hello\n")));
  });

  it("an encode failure lands in doc.error before any stat or write", async () => {
    const { store, calls } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setEncodingChoice(doc.id, "latin-1");
    store.setText(doc.id, "emoji \u{1F600}\n");
    const result = await store.save(doc.id);
    expect(result.ok).toBe(false);
    expect(doc.error).toMatch(/Latin-1/);
    expect(calls.inline + calls.chunked).toBe(0);
  });

  it("a second save while one is in flight is refused, not queued", async () => {
    const { store, calls, holdWrites } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    let release!: () => void;
    holdWrites(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const first = store.save(doc.id);
    const second = await store.save(doc.id);
    expect(second).toEqual({ ok: false, error: "A save is already in progress." });
    release();
    expect(await first).toEqual({ ok: true, lane: "inline" });
    expect(calls.inline).toBe(1);
  });
});

describe("reload and close", () => {
  it("reload re-baselines the same doc id and saves cleanly afterwards", async () => {
    const { store, replace } = fakeRemote(encoder.encode("v1\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "local edits\n");
    replace(encoder.encode("v2 from peer\n"));
    const reloaded = await store.reload(doc.id);
    if (!reloaded.ok) throw new Error(reloaded.message);
    expect(reloaded.doc.id).toBe(doc.id);
    expect(doc.baselineText).toBe("v2 from peer\n");
    expect(doc.draft).toBe("v2 from peer\n");
    expect(doc.status).toBe("clean");
    const result = await store.save(doc.id);
    expect(result).toEqual({ ok: true, lane: "inline" });
  });

  it("reload reports remote rejections instead of clobbering the doc", async () => {
    const { store } = fakeRemote(encoder.encode("hello\n"));
    const doc = await openDoc(store);
    store.setText(doc.id, "local edits\n");
    const reloaded = await store.reload("missing-id");
    expect(reloaded).toMatchObject({ ok: false, reason: "missing" });
    expect(doc.draft).toBe("local edits\n");
  });

  it("close drops the doc; docs() lists the rest", async () => {
    const { store } = fakeRemote(encoder.encode("a\n"));
    const docA = await openDoc(store, "/etc/a.conf");
    const openedB = await store.open("conn-1", "/etc/b.conf");
    if (!openedB.ok) throw new Error(openedB.message);
    expect(store.docs()).toHaveLength(2);
    store.close(docA.id);
    expect(store.docs()).toHaveLength(1);
    expect(store.doc(docA.id)).toBeUndefined();
    expect(store.doc(openedB.doc.id)?.path).toBe("/etc/b.conf");
  });
});
