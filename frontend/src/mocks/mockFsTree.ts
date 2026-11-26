/**
 * Shared in-memory FS tree for the ?mock=1 host. One implementation backs the
 * mock remote SFTP tree and the mock local desktop tree; the adapters in
 * mockSftp.ts / mockLocalFs.ts shape it onto their wire contracts.
 */

import type { SftpEntry, SftpEntryKind } from "../lib/types";

type MockNode =
  | { kind: "directory"; modifiedAt: number; permissions: string }
  | { kind: "file"; modifiedAt: number; permissions: string; bytes: Uint8Array }
  | { kind: "symlink"; modifiedAt: number; permissions: string; target: string };

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "/";
}

/** Names that still carry %XX escapes are the U6 lossy wire names. */
function isLossyName(name: string): boolean {
  return /%[0-9A-Fa-f]{2}/.test(name);
}

function bytesOf(pattern: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = pattern;
  return bytes;
}

export class MockFsTree {
  readonly #nodes = new Map<string, MockNode>();

  constructor(home: string) {
    this.#nodes.set("/", { kind: "directory", modifiedAt: 1_700_000_000, permissions: "0755" });
    this.#nodes.set("/tmp", { kind: "directory", modifiedAt: 1_700_000_100, permissions: "0755" });
    this.#seedTree(home);
  }

  /** A small realistic tree under the home directory. */
  #seedTree(home: string): void {
    const dir = (path: string): void => {
      this.#nodes.set(path, { kind: "directory", modifiedAt: 1_700_000_200, permissions: "0755" });
    };
    const file = (path: string, text: string): void => {
      this.#nodes.set(path, { kind: "file", modifiedAt: 1_700_000_300, permissions: "0644", bytes: new TextEncoder().encode(text) });
    };
    dir(home);
    dir(`${home}/projects`);
    file(`${home}/projects/main.rs`, "fn main() {\n    println!(\"hello from the mock tree\");\n}\n");
    file(`${home}/projects/todo.txt`, "- [ ] ship M2\n");
    file(`${home}/readme.txt`, "Mock remote tree for ?mock=1 smoke runs.\n");
    this.#nodes.set(`${home}/data.bin`, { kind: "file", modifiedAt: 1_700_000_400, permissions: "0644", bytes: bytesOf(0xa5, 1536 * 1024) });
    // U6 contract: escaped wire names list as-is with lossy=true.
    this.#nodes.set(`${home}/%E9%9B%A3.txt`, { kind: "file", modifiedAt: 1_700_000_500, permissions: "0644", bytes: bytesOf(0x3c, 64) });
    this.#nodes.set(`${home}/link-to-projects`, { kind: "symlink", modifiedAt: 1_700_000_600, permissions: "0777", target: `${home}/projects` });
  }

  normalize(path: string): string {
    let value = (path ?? "").trim() || "/";
    if (!value.startsWith("/")) value = `/${value}`;
    const out: string[] = [];
    for (const segment of value.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        out.pop();
        continue;
      }
      out.push(segment);
    }
    return `/${out.join("/")}`.replace(/\/+$/, "") || "/";
  }

  has(path: string): boolean {
    return this.#nodes.has(this.normalize(path));
  }

  /** Follows one symlink hop; a symlink pointing at a file reads as that file. */
  #resolve(path: string): { path: string; node: MockNode } {
    const normalized = this.normalize(path);
    const node = this.#nodes.get(normalized);
    if (!node) throw new Error(`No such file or directory: ${normalized}`);
    if (node.kind === "symlink") {
      const target = this.#nodes.get(node.target);
      if (!target) throw new Error(`Broken symlink: ${normalized}`);
      return { path: node.target, node: target };
    }
    return { path: normalized, node };
  }

  stat(path: string): SftpEntry {
    const normalized = this.normalize(path);
    const node = this.#nodes.get(normalized);
    if (!node) throw new Error(`No such file or directory: ${normalized}`);
    return this.entry(normalized, node);
  }

  #entry(path: string, node: MockNode): SftpEntry {
    const kind: SftpEntryKind = node.kind;
    const name = basename(path);
    const entry: SftpEntry = { name, uri: path, kind, modifiedAt: node.modifiedAt, permissions: node.permissions };
    if (node.kind === "file") entry.size = node.bytes.byteLength;
    if (isLossyName(name)) entry.lossy = true;
    return entry;
  }

  entry(path: string, node?: MockNode): SftpEntry {
    return this.#entry(this.normalize(path), node ?? this.#resolve(path).node);
  }

  list(path: string): SftpEntry[] {
    const normalized = this.normalize(path);
    const node = this.#nodes.get(normalized);
    if (!node) throw new Error(`No such file or directory: ${normalized}`);
    if (node.kind === "symlink") {
      return this.list(node.target);
    }
    if (node.kind !== "directory") throw new Error(`Not a directory: ${normalized}`);
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const children: SftpEntry[] = [];
    for (const [child, childNode] of this.#nodes) {
      if (child === normalized || !child.startsWith(prefix)) continue;
      if (child.slice(prefix.length).includes("/")) continue;
      children.push(this.#entry(child, childNode));
    }
    // The backend contract is dirs-first, then case-insensitive names.
    return children.sort((left, right) => {
      const leftDir = left.kind === "directory" ? 0 : 1;
      const rightDir = right.kind === "directory" ? 0 : 1;
      return leftDir - rightDir || left.name.toLowerCase().localeCompare(right.name.toLowerCase());
    });
  }

  mkdir(path: string): void {
    const normalized = this.normalize(path);
    if (this.#nodes.has(normalized)) throw new Error(`Path already exists: ${normalized}`);
    const parent = this.normalize(normalized.replace(/\/[^/]*$/, "") || "/");
    const parentNode = this.#nodes.get(parent);
    if (!parentNode || parentNode.kind === "file") throw new Error(`No such directory: ${parent}`);
    this.#nodes.set(normalized, { kind: "directory", modifiedAt: Math.floor(Date.now() / 1000), permissions: "0755" });
  }

  rename(sourcePath: string, targetPath: string): void {
    const source = this.normalize(sourcePath);
    const target = this.normalize(targetPath);
    const node = this.#nodes.get(source);
    if (!node) throw new Error(`No such file or directory: ${source}`);
    if (this.#nodes.has(target)) throw new Error(`Target already exists: ${target}`);
    if (source === "/" || target === "/" || target.startsWith(`${source}/`)) throw new Error(`Cannot rename into itself: ${target}`);
    this.#nodes.delete(source);
    this.#nodes.set(target, node);
    // Symlinks under a renamed directory retarget by prefix (mock-only subtlety).
    for (const [path, candidate] of [...this.#nodes]) {
      if (candidate.kind === "symlink" && candidate.target.startsWith(`${source}/`)) {
        this.#nodes.set(path, { ...candidate, target: `${target}${candidate.target.slice(source.length)}` });
      }
    }
  }

  delete(path: string, recursive: boolean): void {
    const normalized = this.normalize(path);
    const node = this.#nodes.get(normalized);
    if (!node) throw new Error(`No such file or directory: ${normalized}`);
    if (normalized === "/") throw new Error("Refusing to delete the root");
    const prefix = `${normalized}/`;
    const descendants = [...this.#nodes.keys()].filter((key) => key.startsWith(prefix));
    if (node.kind === "directory" && descendants.length > 0 && !recursive) {
      throw new Error(`Directory not empty: ${normalized}`);
    }
    this.#nodes.delete(normalized);
    for (const descendant of descendants) this.#nodes.delete(descendant);
  }

  read(path: string, offset: number, maxBytes: number): { bytes: Uint8Array; truncated: boolean; total: number } {
    const { node } = this.#resolve(path);
    if (node.kind !== "file") throw new Error(`Not a regular file: ${this.normalize(path)}`);
    const slice = node.bytes.slice(offset, offset + maxBytes);
    return { bytes: slice, truncated: offset + slice.byteLength < node.bytes.byteLength, total: node.bytes.byteLength };
  }

  /** Overwrites or creates a file; the parent directory must exist. */
  write(path: string, bytes: Uint8Array): void {
    const normalized = this.normalize(path);
    const parent = this.normalize(normalized.replace(/\/[^/]*$/, "") || "/");
    const parentNode = this.#nodes.get(parent);
    if (!parentNode || parentNode.kind === "file") throw new Error(`No such directory: ${parent}`);
    const existing = this.#nodes.get(normalized);
    if (existing && existing.kind === "directory") throw new Error(`Is a directory: ${normalized}`);
    this.#nodes.set(normalized, { kind: "file", modifiedAt: Math.floor(Date.now() / 1000), permissions: "0644", bytes });
  }

  /** Appends bytes to a file, creating it when missing (the upload push lane). */
  append(path: string, bytes: Uint8Array): void {
    const normalized = this.normalize(path);
    const existing = this.#nodes.get(normalized);
    if (existing && existing.kind === "file") {
      const merged = new Uint8Array(existing.bytes.byteLength + bytes.byteLength);
      merged.set(existing.bytes, 0);
      merged.set(bytes, existing.bytes.byteLength);
      this.#nodes.set(normalized, { ...existing, bytes: merged, modifiedAt: Math.floor(Date.now() / 1000) });
      return;
    }
    this.write(normalized, bytes);
  }

  /** Total bytes of every stored file (mock store caps compare against this). */
  totalBytes(): number {
    let total = 0;
    for (const node of this.#nodes.values()) {
      if (node.kind === "file") total += node.bytes.byteLength;
    }
    return total;
  }
}
