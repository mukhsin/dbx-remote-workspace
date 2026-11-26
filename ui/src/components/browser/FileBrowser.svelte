<script lang="ts">
  import { Download, FolderPlus, FolderUp, PenLine, RefreshCw, Trash2, Upload } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import type { SftpEntry } from "../../lib/types";
  import { folderUploadPercent } from "../../lib/folderUpload";
  import {
    panes,
    initPanes,
    startMkdir,
    startRename,
    deleteEntry,
    downloadEntry,
    uploadFiles,
    uploadPickedFolder,
    refreshPane,
    openEntry,
    copyPath,
    type PaneSide,
  } from "../../stores/browser.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import FilePane from "./FilePane.svelte";
  import TransferQueue from "../transfer/TransferQueue.svelte";

  let menu = $state<{ entry: SftpEntry; side: PaneSide; x: number; y: number } | null>(null);
  let fileInput = $state<HTMLInputElement | undefined>(undefined);
  let folderInput = $state<HTMLInputElement | undefined>(undefined);

  // The browser view mounts only while connected; idempotent on re-entry.
  $effect(() => {
    void initPanes();
  });

  const activePane = $derived(panes.active === "remote" ? panes.remote : panes.local);
  const selected = $derived(activePane.entries.find((entry) => entry.uri === activePane.selectedUri));
  const canDownload = $derived(panes.active === "remote" && selected !== undefined && selected.kind !== "directory");
  const folderLine = $derived(
    panes.folderProgress
      ? `${t("browser.folder.label")} ${folderUploadPercent(panes.folderProgress)}% (${panes.folderProgress.directoriesDone}/${panes.folderProgress.directoriesTotal} ${t("browser.folder.directories")}, ${panes.folderProgress.filesDone}/${panes.folderProgress.filesTotal} ${t("browser.folder.files")}${panes.folderProgress.currentFile ? `, ${panes.folderProgress.currentFile}` : ""})`
      : "",
  );

  function pickDirectory(node: HTMLInputElement): void {
    node.setAttribute("webkitdirectory", "");
    node.setAttribute("directory", "");
  }

  function openMenu(entry: SftpEntry, x: number, y: number): void {
    menu = { entry, side: panes.active, x, y };
  }
</script>

<div class="grid gap-3">
  <div class="flex flex-wrap items-center gap-2">
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-new-folder"
      onclick={() => startMkdir(panes.active)}
    >
      <FolderPlus size={14} />
      {t("browser.toolbar.newFolder")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-rename"
      disabled={!selected}
      onclick={() => {
        if (selected) startRename(panes.active, selected);
      }}
    >
      <PenLine size={14} />
      {t("browser.toolbar.rename")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-delete"
      disabled={!selected}
      onclick={() => {
        if (selected) void deleteEntry(panes.active, selected);
      }}
    >
      <Trash2 size={14} />
      {t("browser.toolbar.delete")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
      style="background: var(--primary); color: var(--primary-foreground)"
      data-testid="toolbar-upload"
      onclick={() => fileInput?.click()}
    >
      <Upload size={14} />
      {t("browser.toolbar.upload")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-upload-folder"
      onclick={() => folderInput?.click()}
    >
      <FolderUp size={14} />
      {t("browser.toolbar.uploadFolder")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-download"
      disabled={!canDownload}
      onclick={() => {
        if (selected) void downloadEntry(selected);
      }}
    >
      <Download size={14} />
      {t("browser.toolbar.download")}
    </button>
    <button
      class="flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
      style="background: var(--accent); color: var(--accent-foreground)"
      data-testid="toolbar-refresh"
      onclick={() => void refreshPane(panes.active)}
    >
      <RefreshCw size={14} />
      {t("browser.toolbar.refresh")}
    </button>
  </div>

  {#if panes.folderProgress}
    <p class="text-xs opacity-80" data-testid="folder-progress">{folderLine}</p>
  {/if}

  {#if panes.notice}
    <p class="text-xs opacity-80" data-testid="notice">{panes.notice}</p>
  {/if}

  <div class="grid gap-3 md:grid-cols-2">
    <FilePane side="remote" onentrymenu={openMenu} />
    <FilePane side="local" onentrymenu={openMenu} />
  </div>

  <TransferQueue />

  <input
    bind:this={fileInput}
    type="file"
    multiple
    hidden
    onchange={(event) => {
      const input = event.currentTarget;
      void uploadFiles(Array.from(input.files ?? [])).finally(() => {
        input.value = "";
      });
    }}
  />
  <input
    bind:this={folderInput}
    type="file"
    multiple
    hidden
    use:pickDirectory
    onchange={(event) => {
      const input = event.currentTarget;
      uploadPickedFolder(Array.from(input.files ?? []));
      input.value = "";
    }}
  />
</div>

{#if menu}
  <ContextMenu
    entry={menu.entry}
    side={menu.side}
    x={menu.x}
    y={menu.y}
    onopen={(entry) => openEntry(menu!.side, entry)}
    ondownload={(entry) => void downloadEntry(entry)}
    onrename={(entry) => startRename(menu!.side, entry)}
    ondelete={(entry) => void deleteEntry(menu!.side, entry)}
    oncopypath={(entry) => copyPath(entry)}
    onclose={() => (menu = null)}
  />
{/if}
