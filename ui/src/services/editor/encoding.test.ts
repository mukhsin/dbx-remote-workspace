import { describe, expect, it } from "vitest";
import { decodeEditorBytes, encodeEditorText } from "./encoding";

const encoder = new TextEncoder();

/** Independent utf-16 fixture builder (not the code under test). */
function utf16Bytes(text: string, littleEndian: boolean, bom: boolean): Uint8Array {
  const bytes = new Uint8Array(text.length * 2 + (bom ? 2 : 0));
  let at = 0;
  if (bom) {
    bytes[at++] = littleEndian ? 0xff : 0xfe;
    bytes[at++] = littleEndian ? 0xfe : 0xff;
  }
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const high = (unit >>> 8) & 0xff;
    const low = unit & 0xff;
    bytes[at++] = littleEndian ? low : high;
    bytes[at++] = littleEndian ? high : low;
  }
  return bytes;
}

function roundTrip(bytes: Uint8Array): Uint8Array {
  const { text, encoding } = decodeEditorBytes(bytes);
  return encodeEditorText(text, "auto", encoding);
}

describe("decode -> encode(auto) is byte-exact per fixture class", () => {
  const fixtures: Array<[string, Uint8Array]> = [
    ["utf-8 ascii with CRLF/LF", encoder.encode("hello world\r\nsecond line\n")],
    ["utf-8 multibyte", encoder.encode("héllo — γγ𝒜 mix\r\n")],
    ["utf-8 with BOM", Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode("data = 1\r\n")])],
    ["utf-16le with BOM", utf16Bytes("key=value crlf\r\nlf\nmixed\r\r", true, true)],
    ["utf-16be with BOM", utf16Bytes("bésmut\n", false, true)],
    ["utf-16le without BOM (ascii payload)", utf16Bytes("plain", true, false)],
    ["utf-16le without BOM (high bytes)", Uint8Array.from([0xe9, 0x00, 0xe9, 0x00])],
    ["latin-1 high bytes", Uint8Array.from([0x48, 0x69, 0x20, 0xe9, 0xff, 0x80, 0xae, 0x0d, 0x0a, 0x0a])],
    ["mixed line endings incl. lone CR", encoder.encode("a\r\nb\nc\r\rd\r\r\n")],
    ["empty file", new Uint8Array(0)],
  ];
  for (const [label, bytes] of fixtures) {
    it(`round-trips ${label}`, () => {
      expect(roundTrip(bytes)).toEqual(bytes);
    });
  }
});

describe("BOM detection", () => {
  it("utf-8 BOM -> utf-8 bom=true, text starts past the BOM", () => {
    const { text, encoding } = decodeEditorBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode("data")]));
    expect(encoding).toEqual({ encoding: "utf-8", bom: true });
    expect(text.charCodeAt(0)).toBe("d".charCodeAt(0));
  });

  it("FF FE -> utf-16le bom=true", () => {
    const { text, encoding } = decodeEditorBytes(Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]));
    expect(encoding).toEqual({ encoding: "utf-16le", bom: true });
    expect(text).toBe("hi");
  });

  it("FE FF -> utf-16be bom=true", () => {
    const { text, encoding } = decodeEditorBytes(Uint8Array.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]));
    expect(encoding).toEqual({ encoding: "utf-16be", bom: true });
    expect(text).toBe("hi");
  });

  it("valid utf-8 without BOM -> bom=false", () => {
    expect(decodeEditorBytes(encoder.encode("plain\n")).encoding).toEqual({ encoding: "utf-8", bom: false });
  });

  it("bytes the strict utf-8 probe rejects -> latin-1", () => {
    const { text, encoding } = decodeEditorBytes(Uint8Array.from([0xc0, 0xaf]));
    expect(encoding).toEqual({ encoding: "latin-1", bom: false });
    expect(text).toBe("À¯");
  });

  it("maps every latin-1 byte to U+00nn", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, byte) => byte);
    const { text, encoding } = decodeEditorBytes(bytes);
    expect(encoding.encoding).toBe("latin-1");
    for (let byte = 0; byte < 256; byte += 1) expect(text.charCodeAt(byte)).toBe(byte);
  });
});

describe("explicit encoding choices", () => {
  const utf8Detected = { encoding: "utf-8" as const, bom: false };

  it("explicit utf-8 replays a detected BOM", () => {
    const source = Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode("x")]);
    const { text, encoding } = decodeEditorBytes(source);
    expect(encodeEditorText(text, "utf-8", encoding)).toEqual(source);
  });

  it("explicit utf-8 keeps BOM-less files BOM-less", () => {
    expect(Array.from(encodeEditorText("x", "utf-8", utf8Detected))).toEqual([0x78]);
  });

  it("explicit utf-16le always writes a BOM", () => {
    const bytes = encodeEditorText("hi", "utf-16le", utf8Detected);
    expect(Array.from(bytes)).toEqual([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
  });

  it("explicit utf-16be writes FE FF and big-endian units", () => {
    const bytes = encodeEditorText("é", "utf-16be", utf8Detected);
    expect(Array.from(bytes)).toEqual([0xfe, 0xff, 0x00, 0xe9]);
  });

  it("explicit latin-1 is byte-per-byte and never writes a BOM", () => {
    expect(Array.from(encodeEditorText("é\r\n", "latin-1", utf8Detected))).toEqual([0xe9, 0x0d, 0x0a]);
  });

  it("latin-1 rejects characters above U+00FF", () => {
    expect(() => encodeEditorText("a€b", "latin-1", utf8Detected)).toThrow("character U+20AC is not representable in Latin-1");
  });

  it("utf-16 carries surrogate pairs through decode and encode", () => {
    const encoded = encodeEditorText("𝒜x", "utf-16le", utf8Detected);
    const { text, encoding } = decodeEditorBytes(encoded);
    expect(text).toBe("𝒜x");
    expect(encoding).toEqual({ encoding: "utf-16le", bom: true });
    expect(encodeEditorText(text, "auto", encoding)).toEqual(encoded);
  });

  it('"auto" uses the detected codec, not utf-8', () => {
    const latin = Uint8Array.from([0xe9]);
    const { encoding } = decodeEditorBytes(latin);
    expect(encodeEditorText("é", "auto", encoding)).toEqual(latin);
  });
});
