/**
 * Svelte 5 store over the editor service core, mirroring the
 * stores/transfer.svelte.ts pattern: a $state singleton plus functions.
 * The core is framework-free and mutates EditorDoc in place, so the mirror
 * keeps plain snapshots (docs is reassigned on every onChange) instead of
 * exposing class instances to $state proxying.
 */

import { EditorStore, sftpSaveTransport } from "../services/editor/editorStore";
import type { EditorDoc, EditorOpenResult, EditorStatus, SaveResult } from "../services/editor/editorStore";
import type { DetectedEncoding, EncodingChoice } from "../services/editor/constants";
import { toCrlf, toLf } from "../services/editor/lineEndings";
import { EDITOR_SETTINGS_DEFAULTS, loadEditorSettings } from "../lib/editorSettings";
import type { EditorSettings } from "../lib/editorSettings";
import type { SftpEntry } from "../lib/types";
import { connection } from "./connection.svelte";
import { refreshPane } from "./browser.svelte";
import { enqueueUpload } from "./transfer.svelte";

export interface EditorDocView {
  id: string;
  path: string;
  name: string;
  draft: string;
  encoding: DetectedEncoding;
  encodingChoice: EncodingChoice;
  status: EditorStatus;
  conflict: { verdict: "content-changed" | "undeterminable"; message: string } | null;
  saving: boolean;
  error: string | null;
}

export const editorState = $state({
  docs: [] as EditorDocView[],
  activeId: "",
  /** An open/reload is in flight. */
  busy: false,
  /** Last open/reload failure message; cleared by the next successful one. */
  error: "",
});

let store: EditorStore | undefined;
let boundConnectionId = "";
let storeReady: Promise<EditorStore> | undefined;
let settings: EditorSettings = { ...EDITOR_SETTINGS_DEFAULTS };

function toView(doc: EditorDoc): EditorDocView {
  return {
    id: doc.id,
    path: doc.path,
    name: doc.name,
    draft: doc.draft,
    encoding: doc.encoding,
    encodingChoice: doc.encodingChoice,
    status: doc.status,
    conflict: doc.conflict,
    saving: doc.saving,
    error: doc.error,
  };
}

function sync(): void {
  editorState.docs = (store?.docs() ?? []).map(toView);
}

/**
 * The store binds one connection's transport; a new connection id drops the
 * old docs (their paths belong to the old session). First construction
 * awaits the persisted settings so the edit cap and default encoding apply
 * from the very first open.
 */
async function storeOf(): Promise<EditorStore> {
  const id = connection.connectionId;
  if (store && boundConnectionId === id) return store;
  if (boundConnectionId !== id) {
    store = undefined;
    storeReady = undefined;
    boundConnectionId = id;
    editorState.docs = [];
    editorState.activeId = "";
    editorState.error = "";
  }
  storeReady ??= loadEditorSettings().then((loaded) => {
    settings = loaded;
    const transport = sftpSaveTransport(id, {
      writeChunked: (path, bytes, name) =>
        enqueueUpload({
          connectionId: id,
          fileName: name,
          remotePath: path,
          size: bytes.byteLength,
          async readChunk(offset, length) {
            return bytes.subarray(offset, offset + length);
          },
        }),
      notifyChange: () => void refreshPane("remote"),
    });
    store = new EditorStore(transport, sync, { editMaxBytes: settings.editMaxBytes });
    sync();
    return store;
  });
  return storeReady;
}

/** Persisted settings as currently known (defaults until first load). */
export function editorSettings(): EditorSettings {
  return settings;
}

/** Re-reads persisted settings (settings modal Done); returns the fresh values. */
export async function reloadEditorSettings(): Promise<EditorSettings> {
  settings = await loadEditorSettings();
  return settings;
}

function viewDoc(id: string): EditorDocView | undefined {
  return editorState.docs.find((doc) => doc.id === id);
}

export function activate(id: string): void {
  if (viewDoc(id)) editorState.activeId = id;
}

export async function openFile(entry: SftpEntry): Promise<void> {
  const existing = editorState.docs.find((doc) => doc.path === entry.uri);
  if (existing) {
    editorState.activeId = existing.id;
    return;
  }
  editorState.busy = true;
  editorState.error = "";
  try {
    const core = await storeOf();
    const result = await core.open(connection.connectionId, entry.uri);
    if (!result.ok) {
      editorState.error = result.message;
      return;
    }
    if (settings.encoding !== "auto") core.setEncodingChoice(result.doc.id, settings.encoding);
    editorState.activeId = result.doc.id;
  } finally {
    editorState.busy = false;
  }
}

export async function setText(id: string, text: string): Promise<void> {
  (await storeOf()).setText(id, text);
}

export async function setEncodingChoice(id: string, choice: EncodingChoice): Promise<void> {
  (await storeOf()).setEncodingChoice(id, choice);
}

export async function save(id: string): Promise<SaveResult | null> {
  return (await storeOf()).save(id);
}

export async function resolveConflict(id: string, action: "overwrite" | "cancel"): Promise<void> {
  await (await storeOf()).resolveConflict(id, action);
}

export function fetchRemoteForCompare(id: string): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  return storeOf().then((core) => core.fetchRemote(id));
}

export async function reload(id: string): Promise<EditorOpenResult> {
  editorState.error = "";
  const result = await (await storeOf()).reload(id);
  if (!result.ok) editorState.error = result.message;
  return result;
}

export function close(id: string): void {
  const index = editorState.docs.findIndex((doc) => doc.id === id);
  if (index === -1) return;
  store?.close(id);
  sync();
  if (editorState.activeId === id) {
    editorState.activeId = editorState.docs[Math.min(index, editorState.docs.length - 1)]?.id ?? "";
  }
}

export function convertLineEndings(id: string, to: "crlf" | "lf"): void {
  void setText(id, to === "crlf" ? toCrlf(viewDoc(id)?.draft ?? "") : toLf(viewDoc(id)?.draft ?? ""));
}
