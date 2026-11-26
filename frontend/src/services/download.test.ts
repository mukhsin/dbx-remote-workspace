import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_SAVE_MAX_BYTES,
  SIDECAR_SAVE_MAX_BYTES,
  cancelDownload,
  resetDownload,
  saveDownload,
} from "./download";
import {
  resetLocalFs,
  type LocalCapabilities,
  type PickedDirectoryHandle,
  type PickedFile,
  type PickedFileHandle,
  type PickedWritable,
} from "./localFs";
import { TRANSFER_CHUNK_SIZE } from "./transfer/constants";
import type { DbxPluginApi, DbxPluginFileTransferApi } from "../lib/types";

type InvokeStub = (method: string, params?: unknown) => Promise<unknown>;

function installWindow(): Record<string, unknown> {
  const win: Record<string, unknown> = {};
  (globalThis as { window?: unknown }).window = win;
  return win;
}

function setSearch(search: string | undefined): void {
  const holder = globalThis as { location?: unknown };
  if (search === undefined) delete holder.location;
  else holder.location = { search };
}

function installBridge(
  win: Record<string, unknown>,
  invoke: InvokeStub,
  members: { fileTransfer?: DbxPluginFileTransferApi; saveFile?: NonNullable<DbxPluginApi["saveFile"]> } = {},
): void {
  win.dbxPlugin = { ready: Promise.resolve({}), invoke, ...members };
}

function capabilitiesResponder(
  capabilities: LocalCapabilities | Error,
  handlers: Record<string, (params?: unknown) => unknown> = {},
): InvokeStub {
  return async (method, params) => {
    if (method === "local/capabilities") {
      if (capabilities instanceof Error) throw capabilities;
      return capabilities;
    }
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected invoke: ${method}`);
    return handler(params);
  };
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

function patternedBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 7 + 13) & 0xff;
  return bytes;
}

/** The ladder reads byteLength only; shadowing it keeps 512 MiB out of the
 * test heap while still driving the real cap comparison. */
function declaredSize(bytes: Uint8Array, size: number): Uint8Array {
  return Object.defineProperty(bytes, "byteLength", { value: size });
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---- picker fakes (browser lane): the smallest FS Access surface saveFile uses

class FakeWritable {
  constructor(private readonly file: FakeFile) {}
  async write(data: Uint8Array): Promise<void> {
    this.file.bytes = data;
  }
  async close(): Promise<void> {}
}

class FakeFile implements PickedFileHandle {
  readonly kind = "file" as const;
  readonly lastModified = 1_700_000_000_000;
  constructor(
    readonly name: string,
    public bytes: Uint8Array,
  ) {}
  async getFile(): Promise<PickedFile> {
    const copy = new ArrayBuffer(this.bytes.byteLength);
    new Uint8Array(copy).set(this.bytes);
    return { size: copy.byteLength, lastModified: this.lastModified, arrayBuffer: async () => copy };
  }
  async createWritable(): Promise<PickedWritable> {
    return new FakeWritable(this);
  }
}

class FakeDir implements PickedDirectoryHandle {
  readonly kind = "directory" as const;
  readonly #children = new Map<string, FakeDir | FakeFile>();
  constructor(readonly name: string) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<PickedDirectoryHandle> {
    const found = this.#children.get(name);
    if (found?.kind === "directory") return found;
    if (options?.create) {
      const created = new FakeDir(name);
      this.#children.set(name, created);
      return created;
    }
    throw new Error(`no such directory: ${name}`);
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<PickedFileHandle> {
    const found = this.#children.get(name);
    if (found) return found as PickedFileHandle;
    if (options?.create) {
      const created = new FakeFile(name, new Uint8Array());
      this.#children.set(name, created);
      return created;
    }
    throw new Error(`no such file: ${name}`);
  }
  async removeEntry(name: string): Promise<void> {
    this.#children.delete(name);
  }
  async *values(): AsyncGenerator<FakeDir | FakeFile> {
    yield* this.#children.values();
  }
}

function installPicker(win: Record<string, unknown>): FakeDir {
  const root = new FakeDir("picked");
  (win as { showDirectoryPicker?: () => Promise<PickedDirectoryHandle> }).showDirectoryPicker =
    async () => root;
  return root;
}

// ---- fileTransfer bridge fake enforcing the real contract: writes must
// carry the offset the bridge expects, and the consumer drives the loop from
// the returned {nextOffset}.

interface WriteRecord {
  offset: number;
  bytes: Uint8Array;
  /** The bridge's transfer list only accepts standalone ArrayBuffers. */
  standalone: boolean;
}

interface WriteGate {
  hold: Promise<void>;
  release: () => void;
  markArrived: () => void;
  arrived: Promise<void>;
}

function writeGate(): WriteGate {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markArrived!: () => void;
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });
  return { hold, release, markArrived, arrived };
}

function fakeBridge(
  options: { stalledNextOffset?: boolean; gate?: WriteGate } = {},
): {
  bridge: DbxPluginFileTransferApi;
  writes: WriteRecord[];
  state: { finishCalls: number; cancelCalls: number };
  controls: { beginSaveReturns: { handleId: string; chunkBytes: number } | null };
} {
  const writes: WriteRecord[] = [];
  const state = { finishCalls: 0, cancelCalls: 0 };
  const controls: { beginSaveReturns: { handleId: string; chunkBytes: number } | null } = {
    beginSaveReturns: { handleId: "handle-1", chunkBytes: TRANSFER_CHUNK_SIZE },
  };
  const bridge: DbxPluginFileTransferApi = {
    beginSave: async () => controls.beginSaveReturns,
    write: async (handleId, offset, data) => {
      const expected = writes.reduce((sum, write) => sum + write.bytes.byteLength, 0);
      if (handleId !== "handle-1") throw new Error(`bridge rejected write for unknown handle ${handleId}`);
      if (offset !== expected) {
        throw new Error(`bridge rejected offset ${offset}: expected ${expected}`);
      }
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      writes.push({ offset, bytes: bytes.slice(), standalone: data instanceof ArrayBuffer });
      if (options.gate) {
        options.gate.markArrived();
        await options.gate.hold;
      }
      return {
        written: bytes.byteLength,
        nextOffset: options.stalledNextOffset ? offset : offset + bytes.byteLength,
      };
    },
    finish: async () => {
      state.finishCalls += 1;
    },
    cancel: async () => {
      state.cancelCalls += 1;
    },
  };
  return { bridge, writes, state, controls };
}

function concatWrites(writes: WriteRecord[]): Uint8Array {
  const out = new Uint8Array(writes.reduce((sum, write) => sum + write.bytes.byteLength, 0));
  let offset = 0;
  for (const write of writes) {
    out.set(write.bytes, offset);
    offset += write.bytes.byteLength;
  }
  return out;
}

afterEach(() => {
  resetLocalFs();
  resetDownload();
  delete (globalThis as { window?: unknown }).window;
  setSearch(undefined);
});

describe("sink selection", () => {
  it("a small download with a local sink takes the sidecar", async () => {
    const captured: { name: string; bytes: Uint8Array } = { name: "", bytes: new Uint8Array() };
    installBridge(
      installWindow(),
      capabilitiesResponder({ canSaveLocal: true, downloadsDir: "/dl" }, {
        "local/saveFile": (params) => {
          const save = params as { name: string; dataBase64: string };
          captured.name = save.name;
          captured.bytes = decodeBase64(save.dataBase64);
          return { path: `/dl/${save.name}`, success: true };
        },
      }),
    );
    const payload = bytesOf("sidecar bytes");
    const outcome = await saveDownload("note.bin", payload);
    expect(outcome).toEqual({ sink: "sidecar", path: "/dl/note.bin" });
    expect(captured.name).toBe("note.bin");
    expect(captured.bytes).toEqual(payload);
  });

  it("exactly the 4 MiB sidecar cap stays on the sidecar, bridges notwithstanding", async () => {
    const bridge = fakeBridge();
    installBridge(
      installWindow(),
      capabilitiesResponder({ canSaveLocal: true, downloadsDir: "/dl" }, {
        "local/saveFile": () => ({ path: "/dl/at-cap.bin", success: true }),
      }),
      { fileTransfer: bridge.bridge, saveFile: async () => ({ path: "/x" }) },
    );
    const outcome = await saveDownload("at-cap.bin", declaredSize(new Uint8Array(8), SIDECAR_SAVE_MAX_BYTES));
    expect(outcome.sink).toBe("sidecar");
  });

  it("one byte over the sidecar cap drops to the fileTransfer bridge", async () => {
    const bridge = fakeBridge();
    installBridge(
      installWindow(),
      capabilitiesResponder({ canSaveLocal: true, downloadsDir: "/dl" }),
      { fileTransfer: bridge.bridge },
    );
    const payload = patternedBytes(SIDECAR_SAVE_MAX_BYTES + 1);
    const outcome = await saveDownload("big.bin", payload);
    expect(outcome).toEqual({ sink: "fileTransfer" });
    expect(concatWrites(bridge.writes)).toEqual(payload);
    expect(bridge.state.finishCalls).toBe(1);
  });

  it("the bridge lane wins over host saveFile", async () => {
    let hostCalls = 0;
    const bridge = fakeBridge();
    installBridge(
      installWindow(),
      capabilitiesResponder({ canSaveLocal: true, downloadsDir: "/dl" }),
      {
        fileTransfer: bridge.bridge,
        saveFile: async () => {
          hostCalls += 1;
          return { path: "/x" };
        },
      },
    );
    const outcome = await saveDownload("big.bin", patternedBytes(SIDECAR_SAVE_MAX_BYTES + 1));
    expect(outcome.sink).toBe("fileTransfer");
    expect(hostCalls).toBe(0);
  });

  it("without a bridge member, host saveFile takes the lane", async () => {
    const received: { options?: unknown; bytes: Uint8Array } = { bytes: new Uint8Array() };
    installBridge(
      installWindow(),
      capabilitiesResponder({ canSaveLocal: true, downloadsDir: "/dl" }),
      {
        saveFile: async (options, data) => {
          received.options = options;
          received.bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
          return { path: "/chosen/report.bin" };
        },
      },
    );
    const payload = bytesOf("host bytes");
    const outcome = await saveDownload("report.bin", declaredSize(payload, SIDECAR_SAVE_MAX_BYTES + 1));
    expect(outcome).toEqual({ sink: "hostSave", path: "/chosen/report.bin" });
    expect(received.options).toEqual({ fileName: "report.bin", contentType: "application/octet-stream" });
    expect(received.bytes).toEqual(payload);
  });

  it("a null host save is a cancelled save, not a success", async () => {
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      saveFile: async () => null,
    });
    await expect(saveDownload("x.bin", bytesOf("x"))).rejects.toThrow(/cancelled/i);
  });

  it("a failed capabilities probe still uses the bridge", async () => {
    const bridge = fakeBridge();
    installBridge(installWindow(), async () => Promise.reject(new Error("no bridge")), {
      fileTransfer: bridge.bridge,
    });
    const outcome = await saveDownload("probe-fail.bin", bytesOf("payload"));
    expect(outcome.sink).toBe("fileTransfer");
  });

  it("no host members at all falls to the browser filesystem", async () => {
    const win = installWindow();
    const root = installPicker(win);
    installBridge(win, capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }));
    const payload = bytesOf("browser bytes");
    const outcome = await saveDownload("local.bin", payload);
    expect(outcome.sink).toBe("browser");
    const handle = await root.getFileHandle("local.bin");
    const saved = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    expect(saved).toEqual(payload);
  });
});

describe("host save caps", () => {
  it("over 512 MiB the hostSave lane rejects before calling the host", async () => {
    let hostCalls = 0;
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      saveFile: async () => {
        hostCalls += 1;
        return { path: "/x" };
      },
    });
    const huge = declaredSize(new Uint8Array(8), HOST_SAVE_MAX_BYTES + 1);
    await expect(saveDownload("huge.bin", huge)).rejects.toThrow(/512 MiB/);
    expect(hostCalls).toBe(0);
  });

  it("over 512 MiB the browser lane rejects before touching the picker", async () => {
    const win = installWindow();
    let picks = 0;
    (win as { showDirectoryPicker?: () => Promise<PickedDirectoryHandle> }).showDirectoryPicker =
      async () => {
        picks += 1;
        return new FakeDir("picked");
      };
    installBridge(win, capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }));
    const huge = declaredSize(new Uint8Array(8), HOST_SAVE_MAX_BYTES + 1);
    await expect(saveDownload("huge.bin", huge)).rejects.toThrow(/512 MiB/);
    expect(picks).toBe(0);
  });
});

describe("fileTransfer chunking", () => {
  it("writes 256 KiB slices and consumes the returned nextOffset", async () => {
    const bridge = fakeBridge();
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      fileTransfer: bridge.bridge,
    });
    const payload = patternedBytes(2 * TRANSFER_CHUNK_SIZE + 5);
    const outcome = await saveDownload("sliced.bin", payload);
    expect(outcome).toEqual({ sink: "fileTransfer" });
    expect(bridge.writes.map((write) => write.offset)).toEqual([
      0,
      TRANSFER_CHUNK_SIZE,
      2 * TRANSFER_CHUNK_SIZE,
    ]);
    expect(bridge.writes.map((write) => write.bytes.byteLength)).toEqual([
      TRANSFER_CHUNK_SIZE,
      TRANSFER_CHUNK_SIZE,
      5,
    ]);
    expect(concatWrites(bridge.writes)).toEqual(payload);
    expect(bridge.writes.every((write) => write.standalone)).toBe(true);
    expect(bridge.state.finishCalls).toBe(1);
    expect(bridge.state.cancelCalls).toBe(0);
  });

  it("a bridge returning a wrong nextOffset fails the transfer", async () => {
    const bridge = fakeBridge({ stalledNextOffset: true });
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      fileTransfer: bridge.bridge,
    });
    await expect(
      saveDownload("stalled.bin", patternedBytes(2 * TRANSFER_CHUNK_SIZE + 5)),
    ).rejects.toThrow(/offset/);
    // The stale offset the bridge returned sent the loop back to offset 0,
    // which the bridge's own contract rejected; nothing finished.
    expect(bridge.writes).toHaveLength(1);
    expect(bridge.state.finishCalls).toBe(0);
  });

  it("beginSave null (user dismissed the host dialog) aborts the download", async () => {
    const bridge = fakeBridge();
    bridge.controls.beginSaveReturns = null;
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      fileTransfer: bridge.bridge,
    });
    await expect(saveDownload("x.bin", bytesOf("x"))).rejects.toThrow(/cancelled/i);
    expect(bridge.state.finishCalls).toBe(0);
    expect(bridge.state.cancelCalls).toBe(0);
  });

  it("cancelDownload aborts the write loop and cancels the host handle", async () => {
    const gate = writeGate();
    const bridge = fakeBridge({ gate });
    installBridge(installWindow(), capabilitiesResponder({ canSaveLocal: false, downloadsDir: "" }), {
      fileTransfer: bridge.bridge,
    });
    const pending = saveDownload("cancel.bin", patternedBytes(2 * TRANSFER_CHUNK_SIZE + 5));
    await gate.arrived;
    cancelDownload();
    expect(bridge.state.cancelCalls).toBeGreaterThanOrEqual(1);
    gate.release();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(bridge.state.finishCalls).toBe(0);
  });
});

describe("mock host bridge contract", () => {
  it("rejects writes whose offset does not match the handle's nextOffset", async () => {
    setSearch("?mock=1");
    vi.resetModules();
    const host = await import("../mocks/mockDbxHost");
    installWindow();
    host.installMockHost();
    const bridge = window.dbxPlugin!.fileTransfer!;
    const target = await bridge.beginSave({ name: "w.bin" });
    if (!target) throw new Error("mock beginSave returned null");
    const four = bytesOf("abcd");
    await expect(bridge.write(target.handleId, 0, four.buffer as ArrayBuffer)).resolves.toEqual({
      written: 4,
      nextOffset: 4,
    });
    await expect(bridge.write(target.handleId, 0, four.buffer as ArrayBuffer)).rejects.toThrow(/does not match/);
  });

  it("mock saveFile rejects over the host cap and lands small files in the tree", async () => {
    setSearch("?mock=1&sink=savefile");
    vi.resetModules();
    const host = await import("../mocks/mockDbxHost");
    installWindow();
    host.installMockHost();
    const api = window.dbxPlugin!;
    const huge = declaredSize(new Uint8Array(8), HOST_SAVE_MAX_BYTES + 1);
    await expect(api.saveFile!({ fileName: "big.bin" }, huge)).rejects.toThrow(/limit/);
    const small = await api.saveFile!({ fileName: "small.bin" }, bytesOf("tiny"));
    const local = host.mockLocalFsState();
    expect(small).toEqual({ path: `${local.HOME}/small.bin` });
    const read = local.tree.read(`${local.HOME}/small.bin`, 0, 16);
    expect(new TextDecoder().decode(read.bytes)).toBe("tiny");
  });
});

describe("three-lane smoke against the mock host", () => {
  // Over the 4 MiB sidecar cap, so the forced lane is the one that runs on
  // every variant regardless of the mock's canSaveLocal answer.
  const payload = patternedBytes(SIDECAR_SAVE_MAX_BYTES + 2 * TRANSFER_CHUNK_SIZE);

  it.each([
    ["filetransfer", "fileTransfer"],
    ["savefile", "hostSave"],
    ["none", "browser"],
  ] as const)("sink=%s downloads identical bytes through the %s lane", async (flag, expectedSink) => {
    setSearch(`?mock=1&sink=${flag}`);
    vi.resetModules();
    const host = await import("../mocks/mockDbxHost");
    const win = installWindow();
    const root = installPicker(win);
    host.installMockHost();
    resetLocalFs();
    resetDownload();

    const name = `smoke-${flag}.bin`;
    const outcome = await saveDownload(name, payload);
    expect(outcome.sink).toBe(expectedSink);

    if (expectedSink === "browser") {
      const handle = await root.getFileHandle(name);
      const saved = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      expect(saved).toEqual(payload);
      return;
    }
    const local = host.mockLocalFsState();
    if (expectedSink === "hostSave") {
      expect(outcome.path).toBe(`${local.HOME}/${name}`);
    }
    const read = local.tree.read(`${local.HOME}/${name}`, 0, payload.byteLength);
    expect(read.bytes).toEqual(payload);
    expect(read.truncated).toBe(false);
  });
});
