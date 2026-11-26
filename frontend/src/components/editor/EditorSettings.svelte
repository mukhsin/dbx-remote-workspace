<script lang="ts">
  import { t } from "../../lib/i18n";
  import type { EncodingChoice } from "../../services/editor/constants";
  import {
    EDITOR_SETTINGS_DEFAULTS,
    loadEditorSettings,
    saveEditorSettings,
  } from "../../lib/editorSettings";

  let { ondone, onclose }: { ondone: () => void; onclose: () => void } = $props();

  const ENCODINGS: EncodingChoice[] = ["auto", "utf-8", "utf-16le", "utf-16be", "latin-1"];

  let encoding = $state<EncodingChoice>(EDITOR_SETTINGS_DEFAULTS.encoding);
  let fontFamily = $state(EDITOR_SETTINGS_DEFAULTS.fontFamily);
  let fontSize = $state(EDITOR_SETTINGS_DEFAULTS.fontSize);
  let editMaxMb = $state(EDITOR_SETTINGS_DEFAULTS.editMaxBytes / (1024 * 1024));

  // Async at first mount; a load failure leaves the defaults silently.
  $effect(() => {
    loadEditorSettings()
      .then((loaded) => {
        encoding = loaded.encoding;
        fontFamily = loaded.fontFamily;
        fontSize = loaded.fontSize;
        editMaxMb = loaded.editMaxBytes / (1024 * 1024);
      })
      .catch(() => undefined);
  });

  function done(): void {
    const size = Number(fontSize);
    const mb = Number(editMaxMb);
    saveEditorSettings({
      encoding,
      // A cleared font field falls back to the FR-3.11 default.
      fontFamily: fontFamily.trim() || EDITOR_SETTINGS_DEFAULTS.fontFamily,
      fontSize: Number.isFinite(size) ? Math.round(Math.min(64, Math.max(6, size))) : EDITOR_SETTINGS_DEFAULTS.fontSize,
      editMaxBytes: Number.isFinite(mb) ? Math.round(Math.min(256, Math.max(1, mb))) * 1024 * 1024 : EDITOR_SETTINGS_DEFAULTS.editMaxBytes,
    });
    ondone();
  }
</script>

<svelte:window onkeydown={(event) => { if (event.key === "Escape") onclose(); }} />

<!-- Backdrop click and Escape both cancel; the keyboard path is the window-level Escape handler. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
  role="dialog"
  aria-modal="true"
  aria-label={t("editor.settings.title")}
  tabindex="-1"
  data-testid="editor-settings-dialog"
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
>
  <div
    class="grid gap-3 rounded-lg border p-4 shadow-lg"
    style="background: var(--card, var(--background, #1e1e20)); border-color: var(--border); min-width: 320px"
  >
    <p class="text-sm font-medium">{t("editor.settings.title")}</p>

    <label class="grid gap-1 text-xs">
      <span class="opacity-80">{t("editor.settings.encoding")}</span>
      <select class="px-2 py-1.5 text-xs" bind:value={encoding} data-testid="editor-settings-encoding">
        {#each ENCODINGS as choice (choice)}
          <option value={choice}>{choice}</option>
        {/each}
      </select>
    </label>

    <label class="grid gap-1 text-xs">
      <span class="opacity-80">{t("editor.settings.fontFamily")}</span>
      <input class="px-2 py-1.5 text-xs" bind:value={fontFamily} spellcheck="false" data-testid="editor-settings-font" />
    </label>

    <label class="grid gap-1 text-xs">
      <span class="opacity-80">{t("editor.settings.fontSize")}</span>
      <input class="px-2 py-1.5 text-xs" type="number" min="6" max="64" bind:value={fontSize} data-testid="editor-settings-font-size" />
    </label>

    <label class="grid gap-1 text-xs">
      <span class="opacity-80">{t("editor.settings.editMaxBytes")}</span>
      <input class="px-2 py-1.5 text-xs" type="number" min="1" max="256" bind:value={editMaxMb} data-testid="editor-settings-max-size" />
    </label>

    <div class="mt-1 flex justify-end gap-2">
      <button
        class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
        style="background: var(--primary); color: var(--primary-foreground)"
        data-testid="editor-settings-cancel"
        onclick={onclose}
      >
        {t("editor.cancel")}
      </button>
      <button
        class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
        style="background: var(--accent); color: var(--accent-foreground)"
        data-testid="editor-settings-done"
        onclick={done}
      >
        {t("editor.settings.done")}
      </button>
    </div>
  </div>
</div>
