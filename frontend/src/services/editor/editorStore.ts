/**
 * Editor store core: one tab = one baseline + one draft (docs/PLAN_M3.md
 * decision 6). Framework-free like the transfer engine — a thin .svelte.ts
 * wrapper will mirror this state for the UI unit, so no runes here. The save
 * path never writes without a "same" baseline verdict or an explicit
 * overwrite (E2E S14, REQUIREMENTS FR-3.7): a refused save leaves the remote
 * bytes untouched and parks the doc on "stale" with conflict-dialog data.
 */

import { sftpWrite } from "../sftp";
import type { BaselineSnapshot } from "./conflict";
import { CONFLICT_HASH_MAX_BYTES, classifyBaseline, classifyWithContent, needsContentCheck } from "./conflict";
import type { DetectedEncoding, EncodingChoice } from "./constants";
import { decodeEditorBytes } from "./encoding";
import { openRemoteFile, readRemotePaged, sftpEditorTransport } from "./open";
import type { OpenRejectionReason } from "./open";
import { encodeForSave } from "./save";
import type { SaveLane } from "./save";

/**
 * The slice of the write surface the store needs. Production binds
 * sftpSaveTransport (below); tests inject fakes. `notifyChange` fires only
 * after a successful write so the file browser can refresh.
 */
export interface SaveTransport {
  stat(path: string): Promise<{ size: number; kind: string; modifiedAt?: number | null }>;
  read(path: string, offset: number, maxBytes: number): Promise<{ dataBase64: string; truncated: boolean }>;
  writeInline(path: string, bytes: Uint8Array): Promise<void>;
  writeChunked(path: string, bytes: Uint8Array, name: string): Promise<void>;
  notifyChange(): void;
}

export function sftpSaveTransport(connectionId: string, opts: {
  writeChunked: (path: string, bytes: Uint8Array, name: string) => Promise<void>;
  notifyChange?: () => void;
}): SaveTransport {
  const editor = sftpEditorTransport(connectionId);
  return {
    stat: (path) => editor.stat(path),
    read: (path, offset, maxBytes) => editor.read(path, offset, maxBytes),
    writeInline: async (path, bytes) => {
      const result = await sftpWrite(connectionId, path, bytes);
      if (!result.success) throw new Error(`The server refused the write to "${path}".`);
    },
    writeChunked: opts.writeChunked,
    notifyChange: opts.notifyChange ?? (() => undefined),
  };
}

export type EditorStatus = "clean" | "dirty" | "stale";

export interface EditorDoc {
  id: string;
  connectionId: string;
  path: string;
  name: string;
  baselineText: string;
  draft: string;
  /** Baseline bytes; the content refinement and re-encode compare against these. */
  bytes: Uint8Array;
  encoding: DetectedEncoding;
  encodingChoice: EncodingChoice;
  baseline: BaselineSnapshot;
  status: EditorStatus;
  conflict: null | { verdict: "content-changed" | "undeterminable"; message: string };
  saving: boolean;
  error: string | null;
}

export type SaveResult =
  | { ok: true; lane: SaveLane }
  | { ok: false; conflicted: true }
  | { ok: false; error: string };

export type EditorOpenResult =
  | { ok: true; doc: EditorDoc }
  | { ok: false; reason: OpenRejectionReason | "missing"; message: string };

export class EditorStore {
  readonly #transport: SaveTransport;
  readonly #onChange: () => void;
  readonly #docs = new Map<string, EditorDoc>();
  /** FR-3.10 configurable edit cap; undefined falls back to the default. */
  readonly #editMaxBytes: number | undefined;
  #nextId = 0;

  constructor(transport: SaveTransport, onChange: () => void = () => undefined, options: { editMaxBytes?: number } = {}) {
    this.#transport = transport;
    this.#onChange = onChange;
    this.#editMaxBytes = options.editMaxBytes;
  }

  async open(connectionId: string, path: string): Promise<EditorOpenResult> {
    const result = await openRemoteFile(this.#transport, path, this.#editMaxBytes === undefined ? {} : { editMaxBytes: this.#editMaxBytes });
    if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
    // Baseline is the stat openRemoteFile captured BEFORE its reads: any
    // peer change after that point differs at save time (decision 3).
    const doc: EditorDoc = {
      id: `${++this.#nextId}`,
      connectionId,
      path,
      name: fileName(path),
      baselineText: result.text,
      draft: result.text,
      bytes: result.bytes,
      encoding: result.encoding,
      encodingChoice: "auto",
      baseline: result.stat,
      status: "clean",
      conflict: null,
      saving: false,
      error: null,
    };
    this.#docs.set(doc.id, doc);
    this.#onChange();
    return { ok: true, doc };
  }

  setText(id: string, text: string): void {
    const doc = this.#docs.get(id);
    if (!doc) return;
    doc.draft = text;
    doc.status = text === doc.baselineText ? "clean" : "dirty";
    this.#onChange();
  }

  setEncodingChoice(id: string, choice: EncodingChoice): void {
    const doc = this.#docs.get(id);
    if (!doc) return;
    doc.encodingChoice = choice;
    this.#onChange();
  }

  async save(id: string, options: { overwrite?: boolean } = {}): Promise<SaveResult> {
    const doc = this.#docs.get(id);
    if (!doc) return { ok: false, error: "This document is no longer open." };
    if (doc.saving) return { ok: false, error: "A save is already in progress." };
    doc.saving = true;
    this.#onChange();
    try {
      let encoded: { lane: SaveLane; bytes: Uint8Array };
      try {
        encoded = encodeForSave(doc.draft, doc.encodingChoice, doc.encoding, this.#editMaxBytes);
      } catch (error) {
        doc.error = error instanceof Error ? error.message : String(error);
        return { ok: false, error: doc.error };
      }

      const current = await this.#transport.stat(doc.path).catch(() => null);
      const currentSnapshot: BaselineSnapshot | null = current
        ? { size: current.size, modifiedAt: current.modifiedAt ?? null }
        : null;
      let verdict = classifyBaseline(doc.baseline, currentSnapshot);
      if (verdict !== "same" && needsContentCheck(doc.bytes.byteLength) && currentSnapshot) {
        // Content refinement: equal bytes prove an mtime-only touch was noise
        // (the reference's sha256 branch). A failed or truncated read keeps
        // the stat verdict — refinement may only rescue, never upgrade.
        const remote = await readRemotePaged(this.#transport, doc.path, 0, CONFLICT_HASH_MAX_BYTES).catch(() => null);
        if (remote && !remote.truncated) {
          verdict = classifyWithContent(doc.bytes, remote.bytes);
        }
      }

      if (verdict !== "same" && options.overwrite !== true) {
        doc.status = "stale";
        doc.conflict = { verdict, message: conflictMessage(verdict, doc.name) };
        return { ok: false, conflicted: true };
      }

      if (encoded.lane === "inline") {
        await this.#transport.writeInline(doc.path, encoded.bytes);
      } else {
        await this.#transport.writeChunked(doc.path, encoded.bytes, doc.name);
      }

      const after = await this.#transport.stat(doc.path).catch(() => null);
      doc.baselineText = doc.draft;
      doc.bytes = encoded.bytes;
      doc.baseline = { size: encoded.bytes.byteLength, modifiedAt: after?.modifiedAt ?? null };
      doc.status = "clean";
      doc.conflict = null;
      doc.error = null;
      this.#transport.notifyChange();
      return { ok: true, lane: encoded.lane };
    } catch (error) {
      doc.error = error instanceof Error ? error.message : String(error);
      return { ok: false, error: doc.error };
    } finally {
      doc.saving = false;
      this.#onChange();
    }
  }

  async resolveConflict(id: string, action: "overwrite" | "cancel"): Promise<void> {
    const doc = this.#docs.get(id);
    if (!doc?.conflict) return;
    doc.conflict = null;
    if (action === "overwrite") {
      await this.save(id, { overwrite: true });
      return;
    }
    // Cancel keeps the draft and the stale status so the user edits or
    // reloads from an informed position; setText recomputes from here.
    this.#onChange();
  }

  /**
   * Current remote text for the conflict dialog's compare view, fetched at
   * compare time (the verdict itself only stats). Decodes with the doc's
   * detected encoding; read failures surface as values like open does.
   */
  async fetchRemote(id: string): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
    const doc = this.#docs.get(id);
    if (!doc) return { ok: false, message: "This document is no longer open." };
    try {
      const remote = await readRemotePaged(this.#transport, doc.path, 0, doc.bytes.byteLength);
      if (remote.truncated) return { ok: false, message: `The remote file grew past ${doc.bytes.byteLength} bytes while comparing.` };
      return { ok: true, text: decodeEditorBytes(remote.bytes).text };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async reload(id: string): Promise<EditorOpenResult> {
    const doc = this.#docs.get(id);
    if (!doc) return { ok: false, reason: "missing", message: "This document is no longer open." };
    const result = await openRemoteFile(this.#transport, doc.path, this.#editMaxBytes === undefined ? {} : { editMaxBytes: this.#editMaxBytes });
    if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
    doc.baselineText = result.text;
    doc.draft = result.text;
    doc.bytes = result.bytes;
    doc.encoding = result.encoding;
    // A reload re-baselines the file, not the user's encoding preference.
    doc.baseline = result.stat;
    doc.status = "clean";
    doc.conflict = null;
    doc.error = null;
    this.#onChange();
    return { ok: true, doc };
  }

  close(id: string): void {
    if (this.#docs.delete(id)) this.#onChange();
  }

  docs(): EditorDoc[] {
    return [...this.#docs.values()];
  }

  doc(id: string): EditorDoc | undefined {
    return this.#docs.get(id);
  }
}

function conflictMessage(verdict: "content-changed" | "undeterminable", name: string): string {
  if (verdict === "undeterminable") {
    return `The server state of "${name}" could not be confirmed before saving. Overwrite only if you are sure nobody else changed it.`;
  }
  return `"${name}" was changed on the server after you opened it. Saving would overwrite those changes.`;
}

function fileName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}
