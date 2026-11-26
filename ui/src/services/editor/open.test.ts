import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../sftp";
import { INLINE_MAX_BYTES, SNIFF_BYTES } from "./constants";
import { openRemoteFile } from "./open";
import type { EditorTransport } from "./open";

const MIB = 1024 * 1024;

/**
 * Mirrors the backend read semantics (operations.rs take(max+1)): the slice
 * clamps to the real content, truncated = bytes exist beyond the window.
 * `statSize` can lie to simulate the file changing mid-open.
 */
function fakeTransport(content: Uint8Array, stat: { size?: number; kind?: string } = {}) {
  const reads: Array<{ offset: number; maxBytes: number }> = [];
  const transport: EditorTransport & { reads: typeof reads } = {
    reads,
    async stat() {
      return { size: stat.size ?? content.byteLength, kind: stat.kind ?? "file", modifiedAt: 1730000000 };
    },
    async read(_path, offset, maxBytes) {
      reads.push({ offset, maxBytes });
      const end = Math.min(offset + maxBytes, content.byteLength);
      const slice = offset >= end ? new Uint8Array(0) : content.subarray(offset, end);
      return { dataBase64: bytesToBase64(slice), truncated: offset + slice.byteLength < content.byteLength };
    },
  };
  return transport;
}

describe("open guards", () => {
  it("rejects non-files before any read", async () => {
    const transport = fakeTransport(new Uint8Array(0), { kind: "directory" });
    const result = await openRemoteFile(transport, "/srv/data");
    expect(result).toMatchObject({ ok: false, reason: "not-file" });
    expect(transport.reads).toHaveLength(0);
  });

  it("rejects oversized files with size, limit, and a raw-download pointer (S16)", async () => {
    const transport = fakeTransport(new Uint8Array(0), { size: 6 * MIB });
    const result = await openRemoteFile(transport, "/var/log/big.log");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("too-large");
      expect(result.message).toContain("6.0 MB");
      expect(result.message).toContain("5.0 MB");
      expect(result.message).toMatch(/raw download/i);
      expect(result.message).toMatch(/log viewer/i);
    }
    expect(transport.reads).toHaveLength(0);
  });

  it("honors a custom edit cap", async () => {
    const transport = fakeTransport(new Uint8Array(2 * MIB), { size: 2 * MIB });
    const result = await openRemoteFile(transport, "/data.txt", { editMaxBytes: MIB });
    expect(result).toMatchObject({ ok: false, reason: "too-large" });
    expect(transport.reads).toHaveLength(0);
  });

  it("rejects known binary extensions before fetching bytes (S16)", async () => {
    const transport = fakeTransport(new TextEncoder().encode("not actually binary"));
    const result = await openRemoteFile(transport, "/opt/app/payload.exe");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("binary-extension");
      expect(result.message).toMatch(/binary file type/i);
    }
    expect(transport.reads).toHaveLength(0);
  });

  it("rejects binary content the sniff catches (S16)", async () => {
    const transport = fakeTransport(new TextEncoder().encode("settings\n\0\0garbage"));
    const result = await openRemoteFile(transport, "/etc/data.dat");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("binary-content");
      expect(result.message).toMatch(/binary data/i);
    }
    expect(transport.reads).toHaveLength(1);
  });

  it("rejects BOM-less utf-16 as binary content (no text marker)", async () => {
    const transport = fakeTransport(Uint8Array.from([0x68, 0x00, 0x69, 0x00]));
    const result = await openRemoteFile(transport, "/etc/data.dat");
    expect(result).toMatchObject({ ok: false, reason: "binary-content" });
  });
});

describe("open happy paths", () => {
  it("opens a small file in a single sniff read", async () => {
    const content = new TextEncoder().encode("key=value\r\n");
    const transport = fakeTransport(content);
    const result = await openRemoteFile(transport, "/etc/app.conf");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe("key=value\r\n");
      expect(result.encoding).toEqual({ encoding: "utf-8", bom: false });
      expect(result.bytes).toEqual(content);
    }
    expect(transport.reads).toEqual([{ offset: 0, maxBytes: SNIFF_BYTES }]);
  });

  it("assembles a 2 MiB file from pages under the wire clamp (S13)", async () => {
    const content = new Uint8Array(2 * MIB);
    for (let index = 0; index < content.length; index += 1) content[index] = 0x61 + (index % 26);
    const transport = fakeTransport(content);
    const result = await openRemoteFile(transport, "/home/e2e/mid.txt");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(2 * MIB);
      expect(result.bytes).toEqual(content);
      expect(result.encoding.encoding).toBe("utf-8");
    }
    expect(transport.reads.map((read) => read.offset)).toEqual([0, SNIFF_BYTES, SNIFF_BYTES + MIB]);
    expect(transport.reads.every((read) => read.maxBytes <= INLINE_MAX_BYTES)).toBe(true);
    expect(transport.reads[2].maxBytes).toBe(2 * MIB - (SNIFF_BYTES + MIB));
  });

  it("only sniffs the first 8 KiB, like the reference", async () => {
    // A NUL just past the sniff window does not block the open.
    const content = new Uint8Array(SNIFF_BYTES + 64).fill(0x61);
    content[SNIFF_BYTES + 10] = 0;
    const transport = fakeTransport(content);
    const result = await openRemoteFile(transport, "/tmp/late-null.dat");
    expect(result.ok).toBe(true);
  });

  it("opens a BOM'd utf-16 file decoded correctly (S15)", async () => {
    const transport = fakeTransport(Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]));
    const result = await openRemoteFile(transport, "/win/notes.txt");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe("hi");
      expect(result.encoding).toEqual({ encoding: "utf-16le", bom: true });
    }
  });
});

describe("open read-mismatch", () => {
  it("rejects when the file shrank below stat size", async () => {
    const transport = fakeTransport(new Uint8Array(MIB).fill(0x61), { size: 2 * MIB });
    const result = await openRemoteFile(transport, "/etc/app.conf");
    expect(result).toMatchObject({ ok: false, reason: "read-mismatch" });
  });

  it("rejects when the final page reports truncated (file grew past stat size)", async () => {
    const transport = fakeTransport(new Uint8Array(3 * MIB).fill(0x61), { size: 2 * MIB });
    const result = await openRemoteFile(transport, "/etc/app.conf");
    expect(result).toMatchObject({ ok: false, reason: "read-mismatch" });
  });

  it("rejects when a page returns no bytes at all", async () => {
    const transport = fakeTransport(new Uint8Array(SNIFF_BYTES + MIB).fill(0x61), { size: SNIFF_BYTES + MIB + 512 });
    const result = await openRemoteFile(transport, "/etc/app.conf");
    expect(result).toMatchObject({ ok: false, reason: "read-mismatch" });
  });
});
