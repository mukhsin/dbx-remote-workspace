/**
 * Editor settings persistence (FR-3.8/3.10/3.11) over the host storage
 * bridge. The workbench iframe has no usable localStorage in the host;
 * createPluginKvStore handles the channel tiers itself. Reads are sync from
 * the write-through cache after `ready`; every value is validated per key
 * and falls back to its default, so a corrupt store never breaks the editor.
 */

import { createPluginKvStore } from "@shared/pluginStorage";
import { DEFAULT_EDIT_MAX_BYTES } from "../services/editor/constants";
import type { EncodingChoice } from "../services/editor/constants";

export interface EditorSettings {
  encoding: EncodingChoice;
  fontFamily: string;
  fontSize: number;
  editMaxBytes: number;
}

export const EDITOR_SETTINGS_DEFAULTS: EditorSettings = {
  encoding: "auto",
  fontFamily: "Google Sans Code",
  fontSize: 13,
  editMaxBytes: DEFAULT_EDIT_MAX_BYTES,
};

const KEYS = ["editor.encoding", "editor.fontFamily", "editor.fontSize", "editor.editMaxBytes"];

const ENCODINGS: readonly EncodingChoice[] = ["auto", "utf-8", "utf-16le", "utf-16be", "latin-1"];

const store = createPluginKvStore(KEYS);

function encodingFrom(raw: string | null): EncodingChoice {
  return ENCODINGS.includes(raw as EncodingChoice) ? (raw as EncodingChoice) : EDITOR_SETTINGS_DEFAULTS.encoding;
}

function stringFrom(raw: string | null, fallback: string): string {
  return raw !== null && raw.trim() !== "" && raw.length <= 128 ? raw : fallback;
}

function numberFrom(raw: string | null, fallback: number, min: number, max: number): number {
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

export async function loadEditorSettings(): Promise<EditorSettings> {
  try {
    await store.ready;
  } catch {
    return { ...EDITOR_SETTINGS_DEFAULTS };
  }
  return {
    encoding: encodingFrom(store.getItem("editor.encoding")),
    fontFamily: stringFrom(store.getItem("editor.fontFamily"), EDITOR_SETTINGS_DEFAULTS.fontFamily),
    fontSize: numberFrom(store.getItem("editor.fontSize"), EDITOR_SETTINGS_DEFAULTS.fontSize, 6, 64),
    editMaxBytes: numberFrom(
      store.getItem("editor.editMaxBytes"),
      EDITOR_SETTINGS_DEFAULTS.editMaxBytes,
      64 * 1024,
      256 * 1024 * 1024,
    ),
  };
}

/** Invalid values are dropped (kept at defaults); writes go through the same store tiers. */
export function saveEditorSettings(partial: Partial<EditorSettings>): void {
  if (partial.encoding !== undefined && ENCODINGS.includes(partial.encoding)) {
    store.setItem("editor.encoding", partial.encoding);
  }
  if (partial.fontFamily !== undefined && partial.fontFamily.trim() !== "" && partial.fontFamily.length <= 128) {
    store.setItem("editor.fontFamily", partial.fontFamily);
  }
  if (partial.fontSize !== undefined && Number.isFinite(partial.fontSize) && partial.fontSize >= 6 && partial.fontSize <= 64) {
    store.setItem("editor.fontSize", String(partial.fontSize));
  }
  if (
    partial.editMaxBytes !== undefined &&
    Number.isFinite(partial.editMaxBytes) &&
    partial.editMaxBytes >= 64 * 1024 &&
    partial.editMaxBytes <= 256 * 1024 * 1024
  ) {
    store.setItem("editor.editMaxBytes", String(partial.editMaxBytes));
  }
}
