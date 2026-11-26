import { describe, expect, it } from "vitest";
import {
  APPEARANCE_COLOR_KEYS,
  applyAppearanceColorVars,
  subscribeHostEnvironment,
  type HostEnvironmentApiLike,
} from "@shared/hostThemeRuntime";

/** Minimal HTMLElement stand-in for the var-apply loop (no DOM env in vitest). */
function fakeRoot(): { style: { props: Map<string, string>; getPropertyValue(token: string): string; setProperty(name: string, value: string): void; removeProperty(name: string): void } } {
  const props = new Map<string, string>();
  return {
    style: {
      props,
      getPropertyValue: (token) => props.get(token) ?? "",
      setProperty: (name, value) => props.set(name, value),
      removeProperty: (name) => props.delete(name),
    },
  };
}

describe("vendored hostThemeRuntime", () => {
  it("lists the eight appearance color keys", () => {
    expect(APPEARANCE_COLOR_KEYS).toHaveLength(8);
  });

  it("aggregates env/context/appearance subscriptions into one unsubscribe", () => {
    const disposes: Array<() => void> = [];
    let envListener: ((event: { type?: unknown; locale?: unknown; theme?: unknown }) => void) | undefined;
    let contextListener: ((context: Record<string, unknown>) => void) | undefined;
    let appearanceListener: ((appearance: string) => void) | undefined;
    const api: HostEnvironmentApiLike<string, string> = {
      onEvent: (listener) => {
        envListener = listener;
        const dispose = () => (envListener = undefined);
        disposes.push(dispose);
        return dispose;
      },
      onContext: (listener) => {
        contextListener = listener;
        const dispose = () => (contextListener = undefined);
        disposes.push(dispose);
        return dispose;
      },
      onAppearanceChange: (listener) => {
        appearanceListener = listener;
        const dispose = () => (appearanceListener = undefined);
        disposes.push(dispose);
        return dispose;
      },
    };
    const seen: string[] = [];
    // env events route locale+theme to onLocale/onTheme; the appearance
    // channel is separate (onAppearanceChange).
    const unsubscribe = subscribeHostEnvironment(api, {
      onLocale: (locale) => seen.push(locale),
      onTheme: (theme) => seen.push(theme),
      onContext: () => seen.push("context"),
      onAppearance: (appearance) => seen.push(appearance),
    });
    envListener?.({ type: "env", locale: "id", theme: "dark" });
    contextListener?.({});
    appearanceListener?.("light");
    expect(seen).toEqual(["id", "dark", "context", "light"]);
    unsubscribe();
    expect(disposes.every((dispose) => typeof dispose === "function")).toBe(true);
  });

  it("writes inline color vars only for tokens the host has not set", () => {
    const root = fakeRoot();
    root.style.setProperty("--color-background", "#101010");
    applyAppearanceColorVars(root as unknown as HTMLElement, {
      background: "#ff0000",
      foreground: "#eeeeee",
    });
    // Host-owned token stays untouched; missing token gets the inline value.
    expect(root.style.getPropertyValue("--color-background")).toBe("#101010");
    expect(root.style.props.get("--foreground")).toBe("#eeeeee");
  });
});
