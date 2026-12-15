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
    uploadLocalEntry,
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
  // Delete asks once (owner decision 2026-11-26); rename stays inline.
  let confirmDelete = $state<{ entry: SftpEntry; side: PaneSide } | null>(null);

  function requestDelete(entry: SftpEntry, side: PaneSide): void {
    confirmDelete = { entry, side };
  }

  function runConfirmedDelete(): void {
    const pending = confirmDelete;
    confirmDelete = null;
    if (pending) void deleteEntry(pending.side, pending.entry);
  }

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
        if (selected) requestDelete(selected, panes.active);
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
    <!-- FileZilla layout (owner decision 2026-11-26): local left, remote right. -->
    <FilePane side="local" onentrymenu={openMenu} />
    <FilePane side="remote" onentrymenu={openMenu} />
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
    onupload={(entry) => void uploadLocalEntry(entry)}
    onrename={(entry) => startRename(menu!.side, entry)}
    ondelete={(entry) => requestDelete(entry, menu!.side)}
    oncopypath={(entry) => copyPath(entry)}
    onclose={() => (menu = null)}
  />
{/if}

{#if confirmDelete}
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    role="dialog"
    aria-modal="true"
    data-testid="confirm-dialog"
  >
    <div
      class="grid gap-2 rounded-lg border p-4 shadow-lg"
      style="background: var(--card, var(--background, #1e1e20)); border-color: var(--border); min-width: 300px"
    >
      <p class="text-sm font-medium">{t("browser.confirm.deleteTitle")}</p>
      <p class="text-xs opacity-90">
        <span class="font-medium" data-testid="confirm-name">{confirmDelete.entry.name}</span>
        · {t("browser.confirm.deleteMessage")}
      </p>
      <div class="mt-1 flex justify-end gap-2">
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--primary); color: var(--primary-foreground)"
          data-testid="confirm-cancel"
          onclick={() => (confirmDelete = null)}
        >
          {t("browser.confirm.cancel")}
        </button>
        <button
          class="rounded px-2.5 py-1.5 text-xs font-medium hover:opacity-90"
          style="background: var(--destructive, #dc2626); color: #fff"
          data-testid="confirm-delete"
          onclick={runConfirmedDelete}
        >
          {t("browser.confirm.deleteConfirm")}
        </button>
      </div>
    </div>
  </div>
{/if}
