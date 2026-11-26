<script lang="ts">
  import { ArrowUp, File as FileIcon, Folder, Link2, RefreshCw } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import type { SftpEntry } from "../../lib/types";
  import { parentPath, pathSegments, pathUpTo } from "../../services/sftp";
  import {
    LOCAL_ROOTS,
    isWindowsPath,
    localParentPath,
    localPathUpTo,
    localSegments,
  } from "../../services/localPath";
  import {
    panes,
    activate,
    navigate,
    refreshPane,
    selectEntry,
    openEntry,
    commitEditing,
    cancelEditing,
    handlePaneDrop,
    handlePanePaste,
    type PaneSide,
  } from "../../stores/browser.svelte";

  let { side, onentrymenu }: { side: PaneSide; onentrymenu: (entry: SftpEntry, x: number, y: number) => void } = $props();

  const pane = $derived(side === "remote" ? panes.remote : panes.local);
  const isActive = $derived(panes.active === side);

  interface Crumb {
    label: string;
    path: string;
  }

  function posixCrumbs(path: string): Crumb[] {
    return [{ label: "/", path: "/" }, ...pathSegments(path).map((segment, index) => ({ label: segment, path: pathUpTo(path, index + 1) }))];
  }

  /** Local breadcrumbs in the path's own OS shape: the drive crumb spells
   * "D:\" and climbing past it lands on the roots listing ("This PC"), so
   * other drives stay reachable; posix paths climb to the same view. */
  function localCrumbs(path: string): Crumb[] {
    if (path === LOCAL_ROOTS) return [{ label: t("browser.pane.roots"), path: LOCAL_ROOTS }];
    if (isWindowsPath(path)) {
      const segments = localSegments(path);
      const driveRoot = localPathUpTo(path, 0);
      return [
        { label: driveRoot, path: driveRoot },
        ...segments.slice(1).map((segment, index) => ({ label: segment, path: localPathUpTo(path, index + 1) })),
      ];
    }
    return [{ label: "/", path: LOCAL_ROOTS }, ...localSegments(path).map((segment, index) => ({ label: segment, path: localPathUpTo(path, index + 1) }))];
  }

  const paneCrumbs = $derived(side === "local" ? localCrumbs(pane.path) : posixCrumbs(pane.path));

  function parentOf(sideArg: PaneSide, path: string): string {
    return sideArg === "local" ? localParentPath(path) : parentPath(path);
  }

  function focus(node: HTMLElement): void {
    node.focus();
  }

  function formatSize(bytes?: number): string {
    if (bytes === undefined) return "-";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let value = bytes;
    let unit = "B";
    for (const candidate of units) {
      if (value < 1024) break;
      value /= 1024;
      unit = candidate;
    }
    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${unit}`;
  }

  function formatTime(seconds?: number): string {
    return seconds === undefined ? "-" : new Date(seconds * 1000).toLocaleString();
  }

  function rowContext(event: MouseEvent, entry: SftpEntry): void {
    event.preventDefault();
    event.stopPropagation();
    activate(side);
    onentrymenu(entry, event.clientX, event.clientY);
  }

  function dragstart(event: DragEvent, entry: SftpEntry): void {
    event.dataTransfer?.setData(
      "application/x-dbx-remote-entry",
      JSON.stringify({ uri: entry.uri, name: entry.name, kind: entry.kind, size: entry.size }),
    );
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
  }

  function pathKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter") void navigate(side, pane.path);
  }

  function editingKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter") void commitEditing(side);
    else if (event.key === "Escape") cancelEditing(side);
  }
</script>

<svelte:window onpaste={(event) => { if (side === "remote" && panes.active === "remote") handlePanePaste(event); }} />

<!-- The pane is a drag-drop surface: activation rides mousedown, uploads and
     downloads ride drag/paste. Keyboard users drive rows (Enter/Space select,
     double-Enter opens) and the toolbar; no click semantics belong here. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  class="grid content-start gap-2 rounded border p-2 text-sm"
  class:ring-1={isActive}
  style="border-color: var(--border); min-height: 16rem"
  data-pane={side}
  aria-label={t(side === "remote" ? "browser.pane.remote" : "browser.pane.local")}
  onmousedown={() => activate(side)}
  ondragover={(event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  }}
  ondrop={(event) => handlePaneDrop(side, event)}
>
  <div class="flex items-center gap-1">
    <span class="rounded px-1.5 py-0.5 text-xs font-medium" style="background: var(--muted)">
      {t(side === "remote" ? "browser.pane.remote" : "browser.pane.local")}
    </span>
    <input class="min-w-0 flex-1 px-2 py-1 text-xs" bind:value={pane.path} onkeydown={pathKeydown} spellcheck="false" aria-label={t(side === "remote" ? "browser.pane.remote" : "browser.pane.local")} />
    <button
      class="rounded p-1.5 hover:opacity-80"
      style="background: var(--accent); color: var(--accent-foreground)"
      title={t("browser.toolbar.parent")}
      onclick={() => void navigate(side, parentOf(side, pane.path))}
    >
      <ArrowUp size={14} />
    </button>
    <button
      class="rounded p-1.5 hover:opacity-80"
      style="background: var(--accent); color: var(--accent-foreground)"
      title={t("browser.toolbar.refresh")}
      onclick={() => void refreshPane(side)}
    >
      <RefreshCw size={14} />
    </button>
  </div>

  <div class="flex flex-wrap items-center gap-1 text-xs" data-testid="breadcrumbs-{side}">
    {#each paneCrumbs as crumb (crumb.path + crumb.label)}
      <button class="rounded px-1 hover:opacity-80" style="background: var(--muted)" onclick={() => void navigate(side, crumb.path)}>
        {crumb.label}
      </button>
    {/each}
  </div>

  <div class="overflow-auto" style="max-height: 22rem">
    <table class="w-full border-collapse text-xs">
      <thead>
        <tr class="text-left opacity-60">
          <th class="px-1 py-1 font-medium">{t("browser.col.name")}</th>
          <th class="px-1 py-1 font-medium text-right">{t("browser.col.size")}</th>
          <th class="px-1 py-1 font-medium">{t("browser.col.modified")}</th>
          <th class="px-1 py-1 font-medium">{t("browser.col.perms")}</th>
        </tr>
      </thead>
      <tbody>
        {#if pane.editing?.mode === "mkdir"}
          <tr class="editing-row">
            <td colspan="4" class="px-1 py-0.5">
              <input
                class="w-full px-2 py-1 text-xs"
                bind:value={pane.editing.name}
                use:focus
                placeholder={t("browser.edit.newName")}
                spellcheck="false"
                onclick={(event) => event.stopPropagation()}
                onkeydown={editingKeydown}
                onblur={() => cancelEditing(side)}
              />
            </td>
          </tr>
        {/if}
        {#each pane.entries as entry (entry.uri)}
          {#if pane.editing?.mode === "rename" && pane.editing.uri === entry.uri}
            <tr class="editing-row">
              <td colspan="4" class="px-1 py-0.5">
                <input
                  class="w-full px-2 py-1 text-xs"
                  bind:value={pane.editing.name}
                  use:focus
                  spellcheck="false"
                  onclick={(event) => event.stopPropagation()}
                  onkeydown={editingKeydown}
                  onblur={() => cancelEditing(side)}
                />
              </td>
            </tr>
          {:else}
            <tr
              class="cursor-default hover:opacity-80"
              class:selected-row={pane.selectedUri === entry.uri}
              data-testid="entry-{side}-{entry.name}"
              data-lossy={entry.lossy ? "true" : undefined}
              draggable={side === "remote"}
              role="button"
              tabindex="0"
              aria-label={entry.name}
              onclick={(event) => {
                event.stopPropagation();
                activate(side);
                selectEntry(side, entry.uri);
              }}
              ondblclick={(event) => {
                event.stopPropagation();
                activate(side);
                openEntry(side, entry);
              }}
              oncontextmenu={(event) => rowContext(event, entry)}
              ondragstart={(event) => dragstart(event, entry)}
              onkeydown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                activate(side);
                selectEntry(side, entry.uri);
              }}
            >
              <td class="px-1 py-0.5">
                <span class="flex items-center gap-1.5">
                  {#if entry.kind === "directory"}
                    <Folder size={13} />
                  {:else if entry.kind === "symlink"}
                    <Link2 size={13} />
                  {:else}
                    <FileIcon size={13} />
                  {/if}
                  <span title={entry.uri}>{entry.name}</span>
                  {#if entry.lossy}
                    <span class="rounded px-1 text-[10px]" style="background: var(--muted)">{t("browser.lossy")}</span>
                  {/if}
                </span>
              </td>
              <td class="px-1 py-0.5 text-right">{entry.kind === "file" ? formatSize(entry.size) : "-"}</td>
              <td class="px-1 py-0.5">{formatTime(entry.modifiedAt)}</td>
              <td class="px-1 py-0.5">{entry.permissions ?? "-"}</td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
    {#if !pane.loading && !pane.error && pane.entries.length === 0 && !pane.editing}
      <p class="px-1 py-2 text-xs opacity-60">{t("browser.pane.empty")}</p>
    {/if}
  </div>

  {#if pane.loading}
    <p class="text-xs opacity-60">{t("browser.pane.loading")}</p>
  {/if}
  {#if pane.error}
    <p class="text-xs" style="color: var(--destructive)" data-testid="pane-error-{side}">{pane.error}</p>
  {/if}
</section>

<style>
  .selected-row {
    background: var(--muted);
  }
  .editing-row input {
    outline: 1px solid var(--primary);
  }
</style>
