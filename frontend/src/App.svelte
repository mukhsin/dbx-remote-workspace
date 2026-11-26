<script lang="ts">
  import ConnectionCard from "./components/connection/ConnectionCard.svelte";
  import StatusLine from "./components/connection/StatusLine.svelte";
  import FileBrowser from "./components/browser/FileBrowser.svelte";
  import EditorPane from "./components/editor/EditorPane.svelte";
  import LogExplorer from "./components/logs/LogExplorer.svelte";
  import { t } from "./lib/i18n";
  import { connection, init } from "./stores/connection.svelte";
  import { SessionState } from "./lib/types";
  import { setRemoteFileOpener } from "./stores/browser.svelte";
  import { openFile } from "./stores/editor.svelte";

  const connected = $derived(connection.state === SessionState.Connected);

  let workbenchTab = $state<"files" | "logs" | "editor">("files");

  // FR-2.2: a double-clicked remote plain file opens in the editor (and
  // switches tabs) instead of downloading; the hook is module-level so this
  // stays installed across tab switches.
  // Boot once: resolve the host context and mirror the saved connection's
  // session state. init() guards re-entry itself.
  $effect(() => {
    void init();
  });

  $effect(() => {
    setRemoteFileOpener((entry) => {
      workbenchTab = "editor";
      void openFile(entry);
    });
  });
</script>

<main class="mx-auto w-full p-6" class:max-w-xl={!connected} class:max-w-5xl={connected}>
  <h1 class="mb-1 text-xl font-semibold">{t("app.title")}</h1>
  <p class="mb-6 text-sm opacity-60">{t("app.subtitle")}</p>
  <StatusLine />
  {#if connected}
    <div class="mt-4 flex items-center gap-1" role="tablist" aria-label={t("app.title")}>
      <button
        class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
        style="background: {workbenchTab === "files" ? "var(--primary)" : "var(--accent)"}; color: {workbenchTab === "files" ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
        role="tab"
        aria-selected={workbenchTab === "files"}
        data-testid="workbench-tab-files"
        onclick={() => (workbenchTab = "files")}
      >
        {t("editor.tab.files")}
      </button>
      <button
        class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
        style="background: {workbenchTab === "logs" ? "var(--primary)" : "var(--accent)"}; color: {workbenchTab === "logs" ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
        role="tab"
        aria-selected={workbenchTab === "logs"}
        data-testid="workbench-tab-logs"
        onclick={() => (workbenchTab = "logs")}
      >
        {t("editor.tab.logs")}
      </button>
      <button
        class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
        style="background: {workbenchTab === "editor" ? "var(--primary)" : "var(--accent)"}; color: {workbenchTab === "editor" ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
        role="tab"
        aria-selected={workbenchTab === "editor"}
        data-testid="workbench-tab-editor"
        onclick={() => (workbenchTab = "editor")}
      >
        {t("editor.tab.editor")}
      </button>
    </div>
    <div class="mt-2">
      {#if workbenchTab === "files"}
        <FileBrowser />
      {:else if workbenchTab === "logs"}
        <LogExplorer />
      {:else}
        <EditorPane />
      {/if}
    </div>
  {:else}
    <div class="mt-4">
      <ConnectionCard />
    </div>
  {/if}
</main>
