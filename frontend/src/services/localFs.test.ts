import { afterEach, describe, expect, it } from "vitest";
import {
  createBrowserLocalFs,
  probeLocalCapabilities,
  resetLocalFs,
  resolveLocalFs,
  type LocalCapabilities,
  type PickedDirectoryHandle,
  type PickedFile,
  type PickedFileHandle,
  type PickedWritable,
} from "./localFs";

type InvokeStub = (method: string, params?: unknown) => Promise<unknown>;

function installWindow(): Record<string, unknown> {
  const win: Record<string, unknown> = {};
  (globalThis as { window?: unknown }).window = win;
  return win;
}

function installBridge(win: Record<string, unknown>, invoke: InvokeStub): void {
  win.dbxPlugin = { ready: Promise.resolve({}), invoke };
}

function capabilitiesResponder(
  calls: { count: number },
  capabilities: LocalCapabilities | Error,
  handlers: Record<string, (params?: unknown) => unknown> = {},
): InvokeStub {
  return async (method, params) => {
    if (method === "local/capabilities") {
      calls.count += 1;
      if (capabilities instanceof Error) throw capabilities;
      return capabilities;
    }
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected invoke: ${method}`);
    return handler(params);
  };
}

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
  get size(): number {
    return this.#children.size;
  }
  add<T extends FakeDir | FakeFile>(node: T): T {
    this.#children.set(node.name, node);
    return node;
  }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<PickedDirectoryHandle> {
    const found = this.#children.get(name);
    if (found?.kind === "directory") return found;
    if (options?.create) return this.add(new FakeDir(name));
    throw new Error(`no such directory: ${name}`);
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<PickedFileHandle> {
    const found = this.#children.get(name);
    if (found?.kind === "file") return found;
    // A directory under that name rejects like Chrome's TypeMismatchError;
    // create:true must never shadow a directory with a file.
    if (found) throw new Error(`name is a directory: ${name}`);
    if (options?.create) return this.add(new FakeFile(name, new Uint8Array()));
    throw new Error(`no such file: ${name}`);
  }
  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    const found = this.#children.get(name);
    if (!found) throw new Error(`nothing named ${name}`);
    if (found instanceof FakeDir && !options?.recursive && found.size > 0) {
      throw new Error(`not empty: ${name}`);
    }
    this.#children.delete(name);
  }
  async *values(): AsyncGenerator<FakeDir | FakeFile> {
    yield* this.#children.values();
  }
}

function installPicker(win: Record<string, unknown>, root: FakeDir): void {
  (win as { showDirectoryPicker?: () => Promise<PickedDirectoryHandle> }).showDirectoryPicker =
    async () => root;
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("probeLocalCapabilities", () => {
  afterEach(() => {
    resetLocalFs();
    delete (globalThis as { window?: unknown }).window;
  });

  it("resolves the sidecar answer", async () => {
    installBridge(
      installWindow(),
      capabilitiesResponder({ count: 0 }, { canSaveLocal: true, downloadsDir: "/Users/mock/Downloads" }),
    );
    await expect(probeLocalCapabilities()).resolves.toEqual({
      canSaveLocal: true,
      downloadsDir: "/Users/mock/Downloads",
    });
  });

  it("a failed probe resolves undefined so the browser lane wins", async () => {
    installBridge(installWindow(), async () => Promise.reject(new Error("no bridge")));
    await expect(probeLocalCapabilities()).resolves.toBeUndefined();
  });
});

describe("resolveLocalFs", () => {
  afterEach(() => {
    resetLocalFs();
    delete (globalThis as { window?: unknown }).window;
  });

  it("canSaveLocal true picks the host implementation (invoke-backed)", async () => {
    const calls = { count: 0 };
    installBridge(
      installWindow(),
      capabilitiesResponder({ count: 0 }, { canSaveLocal: true, downloadsDir: "/dl" }, {
        "local/home": () => ({ path: "/Users/mock" }),
      }),
    );
    const fs = await resolveLocalFs();
    await expect(fs.home()).resolves.toBe("/Users/mock");
  });

  it("canSaveLocal false picks the browser implementation (home is the pseudo-root)", async () => {
    installBridge(installWindow(), capabilitiesResponder({ count: 0 }, { canSaveLocal: false, downloadsDir: "" }));
    const fs = await resolveLocalFs();
    await expect(fs.home()).resolves.toBe("/");
  });

  it("a probe failure picks the browser implementation", async () => {
    installBridge(installWindow(), async () => Promise.reject(new Error("bridge gone")));
    const fs = await resolveLocalFs();
    await expect(fs.home()).resolves.toBe("/");
  });

  it("one probe serves every resolve", async () => {
    const calls = { count: 0 };
    installBridge(installWindow(), capabilitiesResponder(calls, { canSaveLocal: true, downloadsDir: "/dl" }));
    await resolveLocalFs();
    await resolveLocalFs();
    expect(calls.count).toBe(1);
  });
});

describe("createBrowserLocalFs", () => {
  let win: Record<string, unknown>;
  let root: FakeDir;

  const freshRoot = (): void => {
    root = new FakeDir("picked");
    installPicker(win, root);
  };

  afterEach(() => {
    resetLocalFs();
    delete (globalThis as { window?: unknown }).window;
  });

  it("home is always the pseudo-root, even with no picker", async () => {
    win = installWindow();
    const fs = createBrowserLocalFs();
    await expect(fs.home()).resolves.toBe("/");
    await expect(fs.list("/")).rejects.toThrow("local browse is not available in this browser");
  });

  it("lists the picked tree dirs-first with pseudo-path uris", async () => {
    win = installWindow();
    freshRoot();
    root.add(new FakeDir("zed-dir")).add(new FakeFile("deep.txt", bytesOf("d")));
    root.add(new FakeFile("a-file.txt", bytesOf("abcdef")));
    root.add(new FakeDir("b-dir"));

    const entries = await createBrowserLocalFs().list("/");
    expect(entries.map((entry) => entry.name)).toEqual(["b-dir", "zed-dir", "a-file.txt"]);
    expect(entries.map((entry) => entry.uri)).toEqual(["/b-dir", "/zed-dir", "/a-file.txt"]);
    expect(entries[0].kind).toBe("directory");
    const file = entries[2];
    expect(file.kind).toBe("file");
    expect(file.size).toBe(6);
    expect(file.modifiedAt).toBe(1_700_000_000);

    const nested = await createBrowserLocalFs().list("/zed-dir");
    expect(nested.map((entry) => entry.name)).toEqual(["deep.txt"]);
    expect(nested[0].uri).toBe("/zed-dir/deep.txt");
  });

  it("read returns the requested slice of a listed file", async () => {
    win = installWindow();
    freshRoot();
    const fs = createBrowserLocalFs();
    await fs.saveFile("note.txt", bytesOf("hello world"));

    await expect(fs.read("/note.txt", 6, 5)).resolves.toEqual(bytesOf("world"));
    await expect(fs.read("/note.txt", 0, 999)).resolves.toEqual(bytesOf("hello world"));
    await expect(fs.read("/note.txt", 99, 5)).resolves.toHaveLength(0);
    await expect(fs.read("/", 0, 1)).rejects.toThrow("Cannot read the picked root directory");
  });

  it("mkdir creates nested directories in the picked tree", async () => {
    win = installWindow();
    freshRoot();
    const fs = createBrowserLocalFs();
    await fs.mkdir("/photos/2024");
    const photos = await fs.list("/photos");
    expect(photos.map((entry) => entry.name)).toEqual(["2024"]);
    expect(photos[0].kind).toBe("directory");
  });

  it("saveFile writes into the picked root and uniquifies collisions", async () => {
    win = installWindow();
    freshRoot();
    const fs = createBrowserLocalFs();
    const first = await fs.saveFile("note.txt", bytesOf("hello"));
    expect(first).toBe("/note.txt");
    const second = await fs.saveFile("note.txt", bytesOf("again"));
    expect(second).toBe("/note (1).txt");

    const handle = await root.getFileHandle("note.txt");
    const saved = new TextDecoder().decode(await (await handle.getFile()).arrayBuffer());
    expect(saved).toBe("hello");
    const duplicate = await root.getFileHandle("note (1).txt");
    const duplicateBytes = new TextDecoder().decode(await (await duplicate.getFile()).arrayBuffer());
    expect(duplicateBytes).toBe("again");
  });

  it("rename moves a file, keeps bytes, and refuses directories and existing targets", async () => {
    win = installWindow();
    freshRoot();
    const fs = createBrowserLocalFs();
    await fs.saveFile("a.txt", bytesOf("payload"));
    await fs.mkdir("/sub");

    await fs.rename("/a.txt", "/renamed.txt");
    const names = (await fs.list("/")).map((entry) => entry.name);
    expect(names).toContain("renamed.txt");
    expect(names).not.toContain("a.txt");
    const moved = await root.getFileHandle("renamed.txt");
    await expect((await moved.getFile()).arrayBuffer()).resolves.toEqual(bytesOf("payload").buffer);

    await expect(fs.rename("/sub", "/sub2")).rejects.toThrow("directory rename");
    await expect(fs.rename("/renamed.txt", "/sub")).rejects.toThrow("Target already exists");
    expect(await root.getFileHandle("renamed.txt")).toBeDefined();
  });

  it("delete removes files, recursive trees, and refuses a non-empty dir without recursive", async () => {
    win = installWindow();
    freshRoot();
    const fs = createBrowserLocalFs();
    await fs.saveFile("a.txt", bytesOf("x"));
    await fs.mkdir("/tree/inner");

    await fs.delete("/a.txt", false);
    await fs.delete("/tree", true);
    const names = (await fs.list("/")).map((entry) => entry.name);
    expect(names).toEqual([]);

    await fs.mkdir("/tree2/inner");
    await expect(fs.delete("/tree2", false)).rejects.toThrow("not empty");
    expect((await fs.list("/")).map((entry) => entry.name)).toEqual(["tree2"]);
  });
});
