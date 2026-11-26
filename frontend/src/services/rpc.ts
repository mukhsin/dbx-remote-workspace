import type { DbxPluginApi } from "../lib/types";

declare global {
  interface Window {
    dbxPlugin?: DbxPluginApi;
  }
}

/** The host may inject `window.dbxPlugin` after first paint (the `dbx-plugin-init`
 * event); the reference plugin waits for exactly that with a timeout cap. */
const BRIDGE_TIMEOUT_MS = 5_000;

export function pluginApi(): DbxPluginApi {
  const api = window.dbxPlugin;
  if (!api || typeof api.invoke !== "function") {
    throw new Error("DBX plugin bridge not available (enable ?mock=1 outside DBX)");
  }
  return api;
}

/** Resolve as soon as the bridge exists, or reject after a short cap so the
 * failure stays visible instead of hanging the workbench forever. */
export function waitForPluginApi(timeoutMs = BRIDGE_TIMEOUT_MS): Promise<DbxPluginApi> {
  const existing = window.dbxPlugin;
  if (existing && typeof existing.invoke === "function") return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      document.removeEventListener("dbx-plugin-init", onInit);
      reject(new Error("DBX plugin bridge not available (enable ?mock=1 outside DBX)"));
    }, timeoutMs);
    const onInit = () => {
      const api = window.dbxPlugin;
      if (api && typeof api.invoke === "function") {
        clearTimeout(timer);
        document.removeEventListener("dbx-plugin-init", onInit);
        resolve(api);
      }
    };
    document.addEventListener("dbx-plugin-init", onInit);
  });
}

export function invoke<T = unknown>(method: string, params?: unknown): Promise<T> {
  return pluginApi().invoke<T>(method, params);
}
