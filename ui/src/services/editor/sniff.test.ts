import { describe, expect, it } from "vitest";
import { hasBinaryExtension, looksBinary } from "./sniff";

const encoder = new TextEncoder();

describe("looksBinary", () => {
  it("empty bytes are text", () => {
    expect(looksBinary(new Uint8Array(0))).toBe(false);
  });

  it("plain ascii text is not binary", () => {
    expect(looksBinary(encoder.encode("key=value\r\n# comment\n"))).toBe(false);
  });

  it("multibyte utf-8 is not binary", () => {
    expect(looksBinary(encoder.encode("héllo — γγ𝒜\r\n"))).toBe(false);
  });

  it("any NUL byte marks binary", () => {
    expect(looksBinary(encoder.encode("hello\0world"))).toBe(true);
    const padded = Uint8Array.from({ length: 8192 }, () => 0x61);
    padded[8191] = 0;
    expect(looksBinary(padded)).toBe(true);
  });

  it("a high share of invalid utf-8 (replacement chars) marks binary", () => {
    const bytes = Uint8Array.from({ length: 64 }, () => 0x80);
    expect(looksBinary(bytes)).toBe(true);
  });

  it("replacement/control ratio exactly at the threshold stays text (reference uses strict >)", () => {
    const text = "a".repeat(90) + "\u0001".repeat(10);
    expect(looksBinary(encoder.encode(text))).toBe(false);
  });

  it("controls above the threshold mark binary", () => {
    const text = "a".repeat(89) + "\u0001".repeat(11);
    expect(looksBinary(encoder.encode(text))).toBe(true);
  });

  it("ESC sequences and whitespace controls are allowed", () => {
    expect(looksBinary(encoder.encode("log line\x1b[0m\tvalue\n\r\x0b\x0c"))).toBe(false);
  });
});

describe("hasBinaryExtension", () => {
  it("flags known binary extensions case-insensitively", () => {
    expect(hasBinaryExtension("app.EXE")).toBe(true);
    expect(hasBinaryExtension("backup.tar.gz")).toBe(true);
    expect(hasBinaryExtension("libfoo.so")).toBe(true);
    expect(hasBinaryExtension("font.woff2")).toBe(true);
  });

  it("lets text extensions and extension-less names through", () => {
    expect(hasBinaryExtension("nginx.conf")).toBe(false);
    expect(hasBinaryExtension("Makefile")).toBe(false);
    expect(hasBinaryExtension(".gitignore")).toBe(false);
  });
});
