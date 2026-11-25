/**
 * Vendored from jinpy666/dbx-plugin-ssh (shared/frontend/binaryEvent.ts).
 * MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: header comment translated to English; code unchanged.
 */

export interface BridgeBinaryEvent {
  channel: string;
  /** Current host bridge: zero-copy bytes transferred with the message. */
  data?: Uint8Array;
  /** Legacy host bridge (Host API 1.0): base64-encoded payload. */
  dataBase64?: string;
}

export function bridgeBinaryBytes(
  event: BridgeBinaryEvent,
  decodeBase64: (value: string) => Uint8Array,
): Uint8Array {
  if (event.data instanceof Uint8Array) return event.data;
  return decodeBase64(event.dataBase64 ?? "");
}
