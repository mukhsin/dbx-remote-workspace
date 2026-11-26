/**
 * Binds the tail transport to the plugin bridge, mirroring
 * services/transfer/host.ts: line frames arrive on logs/tail/<streamId> via
 * onBinary, control events (reset/rotated/eof/error) on logs/tail/event via
 * onEvent. A missing binary capability fails loudly like the transfer
 * adapter does.
 */

import { pluginApi } from "../rpc";
import type { TailControl } from "./types";

export interface TailTransport {
  /** Resolves once tail/start answered with the stream id. */
  start(connectionId: string, file: string, lastN?: number): Promise<string>;
  stop(streamId: string): Promise<void>;
  /**
   * Subscribes frame + control delivery BEFORE tail/start is called, so the
   * sidecar's initial frames cannot race the subscription. Frames for an
   * unset stream queue and flush on setStream; returns the unbind.
   */
  listen(binding: { onLines(payload: Uint8Array): void; onControl(control: TailControl): void }): {
    setStream(streamId: string): void;
    unbind(): void;
  };
}

export function pluginTailTransport(): TailTransport {
  const api = pluginApi();
  const onEvent = api.onEvent?.bind(api);
  const onBinary = api.onBinary?.bind(api);
  if (!onEvent || !onBinary) {
    throw new Error("Plugin bridge lacks tail support (onEvent/onBinary)");
  }
  return {
    async start(connectionId, file, lastN) {
      const result = await api.invoke<{ streamId: string }>("logs/tail/start", {
        connectionId,
        file,
        ...(lastN !== undefined ? { lastN } : {}),
      });
      return result.streamId;
    },
    stop: async (streamId) => {
      await api.invoke("logs/tail/stop", { streamId });
    },
    listen(binding) {
      let streamId = "";
      const queued: Array<{ channel: string; data: Uint8Array }> = [];
      const queuedControls: TailControl[] = [];
      const deliver = (channel: string, data: Uint8Array | string): void => {
        if (channel !== `logs/tail/${streamId}`) return;
        const bytes = typeof data === "string" ? decodeBase64(data) : data;
        if (bytes) binding.onLines(bytes);
      };
      const offEvent = onEvent((event) => {
        if (event.method !== "logs/tail/event") return;
        const control = event.params as unknown as TailControl;
        if (streamId === "") {
          queuedControls.push(control);
          return;
        }
        if (control.streamId !== undefined && control.streamId !== streamId) return;
        binding.onControl(control);
      });
      const offBinary = onBinary((event) => {
        if (typeof event.channel !== "string" || !event.channel.startsWith("logs/tail/")) return;
        if (streamId === "") {
          queued.push({ channel: event.channel, data: event.data as Uint8Array });
          return;
        }
        deliver(event.channel, event.data as Uint8Array | string);
      });
      return {
        setStream(id: string): void {
          streamId = id;
          for (const control of queuedControls.splice(0)) {
            if (control.streamId !== undefined && control.streamId !== streamId) continue;
            binding.onControl(control);
          }
          for (const item of queued.splice(0)) deliver(item.channel, item.data);
        },
        unbind(): void {
          offEvent();
          offBinary();
        },
      };
    },
  };
}

/** Old bridges deliver binary events as base64 strings (transfer/host.ts). */
function decodeBase64(value: string): Uint8Array | undefined {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return undefined;
  }
}
