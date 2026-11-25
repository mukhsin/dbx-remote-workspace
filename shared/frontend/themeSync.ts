/**
 * Vendored from jinpy666/dbx-plugin-ssh (shared/frontend/themeSync.ts).
 * MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: comments translated to English; code unchanged.
 *
 * Host theme tokens -> plugin CSS variable bridge.
 *
 * The host maintains the full --color-* / --radius-* / --font-* token set on
 * the plugin root node at two points: boot styles before first paint (host
 * pluginBootThemeCss) and the init/env message (SDK applyTheme writing
 * inline tokens). Plugin-namespace variables (--background etc.) previously
 * had to be written back by JS only after init, so between first paint and
 * init they fell back to the dark defaults baked into CSS, and light hosts
 * showed a wrong first paint. This bridge declares plugin variables as
 * var() references over host tokens and appends a <style> at the end of
 * <head> (later than the plugin's own sheets, so same-name declarations
 * lose to the bridge): first paint already matches the host theme, and host
 * theme changes follow automatically. When the host provides no tokens
 * (Host API 1.0, mock mode), variables fall back to shared dark defaults.
 */

// [plugin variable, host token, fallback when token is missing]. Fallbacks
// match the shared dark defaults across the reference plugins.
const THEME_BRIDGE_VARS = [
  ["--background", "--color-background", "#131416"],
  ["--foreground", "--color-foreground", "#d7d7db"],
  ["--muted", "--color-muted", "#2a2a2d"],
  ["--muted-foreground", "--color-muted-foreground", "#97989d"],
  ["--accent", "--color-accent", "#2e2f33"],
  ["--accent-foreground", "--color-accent-foreground", "#dddde2"],
  ["--border", "--color-border", "rgb(110 110 114 / 28%)"],
  ["--destructive", "--color-destructive", "#ef4444"],
  ["--primary", "--color-primary", "#3b82f6"],
  ["--primary-foreground", "--color-primary-foreground", "#fff"],
  ["--popover", "--color-popover", "color-mix(in srgb, var(--background) 94%, var(--foreground))"],
  ["--success", "--color-success", "rgb(74 222 128)"],
  ["--success-bg", "--color-success-bg", "color-mix(in srgb, var(--success) 14%, transparent)"],
  ["--warning", "--color-warning", "rgb(251 191 36)"],
  ["--warning-bg", "--color-warning-bg", "color-mix(in srgb, var(--warning) 14%, transparent)"],
  ["--info", "--color-info", "rgb(96 165 250)"],
  ["--radius", "--radius-md", "6px"],
  ["--ui-font-family", "--font-sans", 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'],
  ["--mono-font-family", "--font-mono", "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace"],
  ["--terminal-font-family", "--font-mono", "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace"],
] as const;

export const THEME_BRIDGE_STYLE_ID = "dbx-host-theme-bridge";

/** Build the token bridge CSS; `overrides` can replace fallbacks per plugin variable. */
export function themeBridgeCss(overrides?: Partial<Record<string, string>>): string {
  const declarations = THEME_BRIDGE_VARS.map(([pluginVar, token, fallback]) => {
    const value = overrides?.[pluginVar] ?? fallback;
    return `${pluginVar}:var(${token},${value})`;
  });
  // Status colors fall back to the DBX light defaults when Host API 1.0 /
  // mock provides no --color-* tokens and the host declares itself light.
  // Both selectors match both the host SDK's data-dbx-theme and a plugin
  // applyAppearance's data-theme, whichever arrives first.
  const scheme = ':root[data-dbx-theme="light"],:root[data-theme="light"]{color-scheme:light}:root[data-dbx-theme="dark"],:root[data-theme="dark"]{color-scheme:dark}';
  const lightStatus = ':root[data-dbx-theme="light"],:root[data-theme="light"]{--success:var(--color-success,rgb(22 163 74));--warning:var(--color-warning,rgb(217 119 6));--info:var(--color-info,rgb(37 99 235))}';
  const darkOverlay = ':root[data-dbx-theme="dark"],:root[data-theme="dark"]{--overlay:color-mix(in srgb, var(--background) 70%, transparent)}';
  return `:root{${declarations.join(";")};--overlay:rgb(0 0 0 / 40%)}${scheme}${lightStatus}${darkOverlay}`;
}

/** Install the token bridge style into the current document (idempotent, updates the existing node). */
export function installHostThemeBridge(overrides?: Partial<Record<string, string>>): void {
  if (typeof document === "undefined") return;
  const css = themeBridgeCss(overrides);
  let element = document.getElementById(THEME_BRIDGE_STYLE_ID);
  if (!element) {
    element = document.createElement("style");
    element.id = THEME_BRIDGE_STYLE_ID;
    document.head.appendChild(element);
  }
  element.textContent = css;
}
