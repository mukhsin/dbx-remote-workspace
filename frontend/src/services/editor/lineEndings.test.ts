import { describe, expect, it } from "vitest";
import { toCrlf, toLf } from "./lineEndings";

describe("toCrlf", () => {
  it("rounds every LF and CRLF up to CRLF", () => {
    expect(toCrlf("a\nb\r\nc")).toBe("a\r\nb\r\nc");
  });

  it("leaves lone CR characters untouched", () => {
    expect(toCrlf("a\rb\nc")).toBe("a\rb\r\nc");
  });

  it("keeps text without newlines unchanged", () => {
    expect(toCrlf("plain")).toBe("plain");
    expect(toCrlf("")).toBe("");
  });
});

describe("toLf", () => {
  it("rounds every CRLF and lone-LF mix down to LF", () => {
    expect(toLf("a\r\nb\nc\rd\r\n")).toBe("a\nb\nc\rd\n");
  });

  it("leaves lone CR characters untouched", () => {
    expect(toLf("a\rb")).toBe("a\rb");
  });

  it("keeps text without newlines unchanged", () => {
    expect(toLf("plain")).toBe("plain");
    expect(toLf("")).toBe("");
  });
});

describe("mixed content round trip", () => {
  const mixed = "lf\n\r\ncrlf\rmixed-cr\r\nend";

  it("toCrlf then toLf collapses to LF and keeps lone CR", () => {
    expect(toLf(toCrlf(mixed))).toBe("lf\n\ncrlf\rmixed-cr\nend");
  });

  it("toLf then toCrlf lands on uniform CRLF with lone CR kept", () => {
    expect(toCrlf(toLf(mixed))).toBe("lf\r\n\r\ncrlf\rmixed-cr\r\nend");
  });
});
