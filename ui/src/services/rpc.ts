import type { DbxPluginApi } from "../lib/types";

declare global {
  interface Window {
    dbxPlugin?: DbxPluginApi;
  }
}

export function pluginApi(): DbxPluginApi {
  const api = window.dbxPlugin;
  if (!api || typeof api.invoke !== "function") {
    throw new Error("DBX plugin bridge not available (enable ?mock=1 outside DBX)");
  }
  return api;
}

export function invoke<T = unknown>(method: string, params?: unknown): Promise<T> {
  return pluginApi().invoke<T>(method, params);
}
