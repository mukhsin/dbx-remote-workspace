/**
 * Binds the transfer transport to the M1 plugin bridge (window.dbxPlugin),
 * following the same SDK surface jinpy666/dbx-plugin-ssh consumes
 * (frontend/src/env.d.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: our DbxPluginApi grew optional sendBinary/onEvent/
 * onBinary members; the adapter asserts them so a missing host binary
 * capability fails with a clear message instead of silently.
 */

import { pluginApi } from "../rpc";
import type { TransferHostEvent, TransferTransport } from "./types";

export function pluginTransport(): TransferTransport {
  const api = pluginApi();
  const sendBinary = api.sendBinary?.bind(api);
  const onEvent = api.onEvent?.bind(api);
  const onBinary = api.onBinary?.bind(api);
  if (!sendBinary || !onEvent || !onBinary) {
    throw new Error("Plugin bridge lacks transfer support (sendBinary/onEvent/onBinary)");
  }
  return {
    invoke: <T>(method: string, params?: unknown) => api.invoke<T>(method, params),
    sendBinary: (channel, data) => sendBinary(channel, data),
    onEvent(listener) {
      const offEvent = onEvent((event) => {
        listener({ kind: "event", method: event.method, params: event.params });
      });
      const offBinary = onBinary((event) => {
        const data = typeof event.data === "string" ? decodeBase64(event.data) : event.data;
        if (!data) return;
        listener({ kind: "binary", channel: event.channel, data });
      });
      return () => {
        offEvent();
        offBinary();
      };
    },
  };
}

/** Old bridges deliver binary events as base64 strings. */
function decodeBase64(value: string): Uint8Array | undefined {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}
