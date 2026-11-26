<script lang="ts">
  import { basicSetup } from "codemirror";
  import { EditorView, keymap } from "@codemirror/view";
  import { EditorState, Prec } from "@codemirror/state";
  import type { Extension } from "@codemirror/state";
  import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
  import { tags } from "@lezer/highlight";
  import { json } from "@codemirror/lang-json";
  import { xml } from "@codemirror/lang-xml";
  import { yaml } from "@codemirror/legacy-modes/mode/yaml";
  import { properties } from "@codemirror/legacy-modes/mode/properties";
  import { shell } from "@codemirror/legacy-modes/mode/shell";
  import { standardSQL } from "@codemirror/legacy-modes/mode/sql";
  // legacy-modes ships no standalone java mode; it lives in the clike family.
  import { java } from "@codemirror/legacy-modes/mode/clike";
  import { python } from "@codemirror/legacy-modes/mode/python";
  import { FileText, RefreshCw, Save, Settings, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { t } from "../../lib/i18n";
  import type { EncodingChoice } from "../../services/editor/constants";
  import { dbxSyntaxHighlight } from "@shared/editorTheme";
  import { diffLines } from "../../lib/lineDiff";
  import type { DiffRow } from "../../lib/lineDiff";
  import {
    activate,
    close,
    convertLineEndings,
    editorSettings,
    editorState,
    fetchRemoteForCompare,
    reload,
    reloadEditorSettings,
    resolveConflict,
    save,
    setEncodingChoice,
    setText,
  } from "../../stores/editor.svelte";
  import type { EditorDocView } from "../../stores/editor.svelte";
  import EditorSettingsModal from "./EditorSettings.svelte";

  const ENCODINGS: EncodingChoice[] = ["auto", "utf-8", "utf-16le", "utf-16be", "latin-1"];
  const ENCODING_LABEL: Record<EncodingChoice, string> = {
    auto: "",
    "utf-8": "UTF-8",
    "utf-16le": "UTF-16LE",
    "utf-16be": "UTF-16BE",
    "latin-1": "Latin-1",
  };
  /** DOM rows rendered in the compare view; beyond this the dialog truncates. */
  const DIFF_RENDER_MAX = 4000;

  let editorHost = $state<HTMLElement | undefined>(undefined);
  let view: EditorView | undefined;
  /** Bumped when settings change so the active view rebuilds with the new font. */
  let viewEpoch = $state(0);
  let settingsOpen = $state(false);
  let pending = $state<{ kind: "close" | "reload"; id: string } | null>(null);
  type CompareState = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; rows: DiffRow[]; truncated: boolean } | null;
  let compareState = $state<CompareState>(null);

  const activeDoc = $derived(editorState.docs.find((doc) => doc.id === editorState.activeId));

  // Language routing by extension, static imports only: the build is one
  // self-contained HTML file, so @codemirror/language-data's wholesale
  // dynamic imports would all be inlined anyway.
  function languageFor(name: string): Extension {
    const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    switch (ext) {
      case "json":
        return json();
      case "xml":
      case "svg":
      case "xsd":
      case "xslt":
        return xml();
      case "yaml":
      case "yml":
        return StreamLanguage.define(yaml);
      case "properties":
      case "ini":
      case "conf":
      case "cfg":
      case "env":
        return StreamLanguage.define(properties);
      case "sh":
      case "bash":
        return StreamLanguage.define(shell);
      case "sql":
        return StreamLanguage.define(standardSQL);
      case "java":
        return StreamLanguage.define(java);
      case "py":
        return StreamLanguage.define(python);
      default:
        return [];
    }
  }

  function buildEditorState(doc: EditorDocView): EditorState {
    const settings = editorSettings();
    return EditorState.create({
      doc: doc.draft,
      extensions: [
        basicSetup,
        languageFor(doc.name),
        // One line so M5 can wire the host appearance channel in place of the fixed scheme.
        dbxSyntaxHighlight("dark", { HighlightStyle, syntaxHighlighting, tags }) as Extension,
        EditorView.theme({
          "&": {
            fontFamily: `${settings.fontFamily}, monospace`,
            fontSize: `${settings.fontSize}px`,
            backgroundColor: "var(--background)",
            color: "var(--foreground)",
          },
        }),
        // CRITICAL: pins the line split to "\n" so lone \r characters stay
        // INSIDE line content (default CM splitting treats \r and \r\n as
        // breaks and would normalize them away); doc.toString() then
        // round-trips CRLF bytes byte-exactly (decision 5).
        EditorState.lineSeparator.of("\n"),
        Prec.high(
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                saveActive();
                return true;
              },
            },
          ]),
        ),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          void setText(doc.id, update.state.doc.toString());
        }),
      ],
    });
  }

  // One view for the ACTIVE doc: created on mount/tab switch, destroyed on leave.
  $effect(() => {
    const host = editorHost;
    const id = editorState.activeId;
    void viewEpoch;
    if (!host || !id) return;
    const doc = untrack(() => editorState.docs.find((entry) => entry.id === id));
    if (!doc) return;
    const created = new EditorView({ state: buildEditorState(doc), parent: host });
    view = created;
    return () => {
      if (view === created) view = undefined;
      created.destroy();
    };
  });

  // External drafts (convert buttons, reload) push into the view only when
  // they differ; user typing lands as the same text, so the loop stops here.
  $effect(() => {
    const doc = activeDoc;
    if (!doc) return;
    const draft = doc.draft;
    untrack(() => {
      if (view && view.state.doc.toString() !== draft) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draft } });
      }
    });
  });

  $effect(() => {
    if (!activeDoc?.conflict) compareState = null;
  });

  function saveActive(): void {
    const doc = activeDoc;
    if (!doc || doc.saving) return;
    void save(doc.id);
  }

  function requestClose(id: string): void {
    const doc = editorState.docs.find((entry) => entry.id === id);
    if (doc && doc.status !== "clean") pending = { kind: "close", id };
    else close(id);
  }

  // Decision 6: a dirty doc re-baselines only after confirmation.
  function requestReload(id: string): void {
    const doc = editorState.docs.find((entry) => entry.id === id);
    if (doc && doc.status !== "clean") pending = { kind: "reload", id };
    else void reload(id);
  }

  function runPending(): void {
    const p = pending;
    pending = null;
    if (!p) return;
    if (p.kind === "close") close(p.id);
    else void reload(p.id);
  }

  function onEncodingChange(choice: string): void {
    const doc = activeDoc;
    if (doc) void setEncodingChoice(doc.id, choice as EncodingChoice);
  }

  function autoEncodingLabel(doc: EditorDocView): string {
    return `${t("editor.encoding.auto")} (${ENCODING_LABEL[doc.encoding.encoding] ?? doc.encoding.encoding})`;
  }

  function openCompare(): void {
    const doc = activeDoc;
    if (!doc) return;
    compareState = { phase: "loading" };
    void fetchRemoteForCompare(doc.id).then((result) => {
      if (!result.ok) {
        compareState = { phase: "error", message: result.message };
        return;
      }
      const draft = activeDoc?.draft ?? "";
      const rows = diffLines(result.text, draft);
      compareState = { phase: "ready", rows, truncated: rows.length > DIFF_RENDER_MAX };
    });
  }

  function cancelConflict(): void {
    const doc = activeDoc;
    if (doc?.conflict) void resolveConflict(doc.id, "cancel");
  }

  function overwriteConflict(): void {
    const doc = activeDoc;
    if (doc?.conflict) void resolveConflict(doc.id, "overwrite");
  }

  function onSettingsDone(): void {
    settingsOpen = false;
    void reloadEditorSettings().then(() => {
      viewEpoch += 1;
    });
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    if (activeDoc?.conflict) cancelConflict();
    else if (settingsOpen) settingsOpen = false;
    else if (pending) pending = null;
  }

  const rowTint = (type: DiffRow["type"]): string =>
    type === "removed"
      ? "color-mix(in srgb, var(--destructive) 18%, transparent)"
      : type === "added"
        ? "color-mix(in srgb, var(--warning) 18%, transparent)"
        : "transparent";
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="grid gap-2" data-testid="editor-pane">
  {#if editorState.docs.length === 0}
    <div
      class="grid justify-items-center gap-2 rounded border p-10 text-center"
      style="border-color: var(--border)"
      data-testid="editor-empty"
    >
      <FileText size={28} class="opacity-50" />
      <p class="text-sm font-medium">{t("editor.empty.title")}</p>
      <p class="text-xs opacity-70">{t("editor.empty.hint")}</p>
      {#if editorState.busy}
        <p class="text-xs opacity-70" data-testid="editor-opening">{t("editor.opening")}</p>
      {/if}
      {#if editorState.error}
        <p class="text-xs" style="color: var(--destructive)" data-testid="editor-error">{editorState.error}</p>
      {/if}
    </div>
  {:else}
    <div class="flex flex-wrap items-center gap-1" role="tablist" aria-label={t("editor.tab.editor")}>
      {#each editorState.docs as doc (doc.id)}
        <div
          class="flex items-center gap-1 rounded pl-2 text-xs"
          role="tab"
          aria-selected={doc.id === editorState.activeId}
          style="background: {doc.id === editorState.activeId ? "var(--primary)" : "var(--muted)"}; color: {doc.id === editorState.activeId ? "var(--primary-foreground)" : "inherit"}"
          data-testid="editor-tab-{doc.id}"
          title={doc.path}
        >
          <button class="flex items-center gap-1 py-1 hover:opacity-90" onclick={() => activate(doc.id)}>
            {#if doc.status !== "clean"}
              <span title={t("editor.tab.unsaved")} style="color: var(--warning)" data-testid="editor-dirty-{doc.id}">●</span>
            {/if}
            {doc.name}
          </button>
          <button class="rounded p-1 hover:opacity-80" aria-label={t("editor.tab.close")} onclick={() => requestClose(doc.id)}>
            <X size={12} />
          </button>
        </div>
      {/each}
    </div>

    {#if activeDoc}
      <div class="flex flex-wrap items-center gap-2">
        <button
          class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
          style="background: var(--primary); color: var(--primary-foreground)"
          data-testid="editor-save"
          disabled={activeDoc.saving}
          onclick={saveActive}
        >
          <Save size={14} />
          {t("editor.toolbar.save")}
        </button>
        <button
          class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          data-testid="editor-reload"
          onclick={() => requestReload(activeDoc.id)}
        >
          <RefreshCw size={14} />
          {t("editor.toolbar.reload")}
        </button>
        <label class="flex items-center gap-1 text-xs">
          <span class="opacity-70">{t("editor.encoding.label")}</span>
          <select
            class="px-2 py-1 text-xs"
            data-testid="editor-encoding"
            value={activeDoc.encodingChoice}
            onchange={(event) => onEncodingChange(event.currentTarget.value)}
          >
            {#each ENCODINGS as choice (choice)}
              <option value={choice}>{choice === "auto" ? autoEncodingLabel(activeDoc) : choice}</option>
            {/each}
          </select>
        </label>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          data-testid="editor-convert-crlf"
          onclick={() => convertLineEndings(activeDoc.id, "crlf")}
        >
          {t("editor.toolbar.crlf")}
        </button>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          data-testid="editor-convert-lf"
          onclick={() => convertLineEndings(activeDoc.id, "lf")}
        >
          {t("editor.toolbar.lf")}
        </button>
        <button
          class="rounded p-1.5 hover:opacity-80"
          style="background: var(--accent); color: var(--accent-foreground)"
          data-testid="editor-settings-open"
          aria-label={t("editor.toolbar.settings")}
          title={t("editor.toolbar.settings")}
          onclick={() => (settingsOpen = true)}
        >
          <Settings size={14} />
        </button>
      </div>

      {#if editorState.error || activeDoc.error}
        <p class="text-xs" style="color: var(--destructive)" data-testid="editor-error">{editorState.error || activeDoc.error}</p>
      {/if}

      <div
        bind:this={editorHost}
        class="overflow-auto rounded border"
        style="border-color: var(--border); min-height: 24rem; max-height: 32rem"
        data-testid="editor-host"
      ></div>
    {/if}
  {/if}
</div>

{#if activeDoc?.conflict}
  <!-- Backdrop click and Escape both cancel; the keyboard path is the window-level Escape handler. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    role="dialog"
    aria-modal="true"
    aria-label={t("editor.conflict.title")}
    tabindex="-1"
    data-testid="conflict-dialog"
    onclick={(event) => {
      if (event.target === event.currentTarget) cancelConflict();
    }}
  >
    <div
      class="grid max-w-2xl gap-2 rounded-lg border p-4 shadow-lg"
      style="background: var(--card, var(--background, #1e1e20)); border-color: var(--border); min-width: 320px"
    >
      <p class="text-sm font-medium">{t("editor.conflict.title")}</p>
      <p class="text-xs opacity-90">{activeDoc.conflict.message}</p>

      {#if compareState?.phase === "loading"}
        <p class="text-xs opacity-70">{t("editor.compare.loading")}</p>
      {:else if compareState?.phase === "error"}
        <p class="text-xs" style="color: var(--destructive)">{t("editor.compare.failed")}: {compareState.message}</p>
      {:else if compareState?.phase === "ready"}
        <div class="overflow-auto rounded border" style="border-color: var(--border); max-height: 20rem">
          <div class="flex border-b text-xs font-medium" style="border-color: var(--border)">
            <span class="w-1/2 px-2 py-1">{t("editor.compare.remote")}</span>
            <span class="w-1/2 px-2 py-1">{t("editor.compare.draft")}</span>
          </div>
          {#each compareState.rows.slice(0, DIFF_RENDER_MAX) as row, index (index)}
            <div class="flex font-mono text-xs" style="background: {rowTint(row.type)}">
              <span class="w-1/2 px-2 whitespace-pre-wrap break-all">
                <span class="mr-1 inline-block w-8 text-right opacity-50 select-none">{row.left?.number ?? ""}</span>{row.left?.text ?? ""}
              </span>
              <span class="w-1/2 px-2 whitespace-pre-wrap break-all">
                <span class="mr-1 inline-block w-8 text-right opacity-50 select-none">{row.right?.number ?? ""}</span>{row.right?.text ?? ""}
              </span>
            </div>
          {/each}
        </div>
        {#if compareState.truncated}
          <p class="text-xs opacity-70">{t("editor.compare.truncated")}</p>
        {/if}
      {/if}

      <div class="mt-1 flex justify-end gap-2">
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--primary); color: var(--primary-foreground)"
          data-testid="conflict-cancel"
          onclick={cancelConflict}
        >
          {t("editor.conflict.cancel")}
        </button>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          data-testid="conflict-compare"
          onclick={openCompare}
        >
          {t("editor.conflict.compare")}
        </button>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--destructive, #dc2626); color: #fff"
          data-testid="conflict-overwrite"
          onclick={overwriteConflict}
        >
          {t("editor.conflict.overwrite")}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if pending}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    data-testid="editor-confirm-dialog"
    onclick={(event) => {
      if (event.target === event.currentTarget) pending = null;
    }}
  >
    <div
      class="grid gap-2 rounded-lg border p-4 shadow-lg"
      style="background: var(--card, var(--background, #1e1e20)); border-color: var(--border); min-width: 300px"
    >
      <p class="text-sm font-medium">{t(pending.kind === "close" ? "editor.close.title" : "editor.reload.title")}</p>
      <p class="text-xs opacity-90">{t(pending.kind === "close" ? "editor.close.message" : "editor.reload.message")}</p>
      <div class="mt-1 flex justify-end gap-2">
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--primary); color: var(--primary-foreground)"
          data-testid="editor-confirm-cancel"
          onclick={() => (pending = null)}
        >
          {t("editor.cancel")}
        </button>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--destructive, #dc2626); color: #fff"
          data-testid="editor-confirm-proceed"
          onclick={runPending}
        >
          {t(pending.kind === "close" ? "editor.close.confirm" : "editor.reload.confirm")}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if settingsOpen}
  <EditorSettingsModal ondone={onSettingsDone} onclose={() => (settingsOpen = false)} />
{/if}
