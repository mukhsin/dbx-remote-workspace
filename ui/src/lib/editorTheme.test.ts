import { describe, expect, it } from "vitest";
import { EDITOR_TOKEN_COLORS, resolveSyntaxTag, syntaxTokenSpecs } from "@shared/editorTheme";

/** Fake @lezer/highlight tag set: members are objects, modifiers are functions. */
const fakeTags: Record<string, unknown> = {
  keyword: { name: "keyword" },
  variableName: { name: "variableName" },
  constant: (inner: unknown) => ({ name: "constant", inner }),
};

describe("vendored editorTheme", () => {
  it("produces colored specs for both schemes and skips null palette entries", () => {
    for (const scheme of ["light", "dark"] as const) {
      const specs = syntaxTokenSpecs(scheme);
      expect(specs.length).toBeGreaterThan(0);
      expect(specs.every((spec) => typeof spec.color === "string" && spec.color.length > 0)).toBe(true);
    }
    // Light-mode `variable` is null (follows the default foreground): no spec.
    expect(syntaxTokenSpecs("light").some((spec) => spec.tag === "variableName")).toBe(false);
    expect(syntaxTokenSpecs("dark").some((spec) => spec.tag === "variableName")).toBe(true);
  });

  it("resolves plain members and modifier(tag) expressions", () => {
    expect(resolveSyntaxTag(fakeTags, "keyword")).toBe(fakeTags.keyword);
    expect(resolveSyntaxTag(fakeTags, "constant(variableName)")).toEqual({ name: "constant", inner: fakeTags.variableName });
    expect(resolveSyntaxTag(fakeTags, "missing")).toBeUndefined();
  });

  it("keeps the palette table complete", () => {
    expect(Object.keys(EDITOR_TOKEN_COLORS.light).sort()).toEqual(Object.keys(EDITOR_TOKEN_COLORS.dark).sort());
  });
});
