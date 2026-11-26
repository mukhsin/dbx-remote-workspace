/**
 * Host OS file-drop routing, vendored from jinpy666/dbx-plugin-ssh
 * (frontend/src/lib/hostFileDrop.ts). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified from original: the terminal lane is cut (M2 has no terminal pane;
 * the only drop target is the file browser), so the terminalInteraction
 * dependency and the "terminal" target are gone. A desktop host hands OS-level
 * drops to the plugin as already-open handles (bridge filedrop); without files,
 * without a connection, or on a read-only target we ignore the drop instead of
 * creating upload tasks the user never asked for.
 */
export type HostFileDropTarget =
  | { kind: "sftp" }
  | { kind: "ignore" };

export function planHostFileDrop(input: {
  files: number;
  connected: boolean;
  canWrite: boolean;
}): HostFileDropTarget {
  if (!input.files || !input.connected || !input.canWrite) return { kind: "ignore" };
  return { kind: "sftp" };
}
