<script lang="ts">
  import { FileText, Folder } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import { logsExplorer } from "../../stores/logs.svelte";
  import { connection } from "../../stores/connection.svelte";
  import { sftpList } from "../../services/sftp";
  import type { SftpEntry } from "../../lib/types";

  /**
   * Path autocomplete over the live remote filesystem (shadcn-command
   * shaped). Typing "/u01/ra" lists /u01's entries matching "ra"; a picked
   * directory completes with a trailing "/" and keeps the list going one
   * level deeper, a picked file fills the path. Recent opens ride along as
   * their own group. Enter with no highlighted item still opens the typed
   * path, exactly like the plain input it replaces.
   */

  let { onsubmit }: { onsubmit: () => void } = $props();

  let open = $state(false);
  let active = $state(-1);
  let listId = `logs-path-list-${Math.random().toString(36).slice(2, 8)}`;

  // ---- live directory probe ----

  // Render guard, not a feature: the dropdown is a plain list (no
  // virtualization), so a thousand rows is where browsers start to drag.
  // The header counter always shows matches against the directory's real
  // size, so a hit cap is visible instead of silent.
  const MAX_LISTED = 1000;
  const MAX_CACHED_DIRS = 32;
  const PROBE_DEBOUNCE_MS = 200;

  const dirCache = new Map<string, SftpEntry[]>();
  let probeToken = 0;
  let probeDir = $state("");
  let probeEntries = $state<SftpEntry[]>([]);
  let probeLoading = $state(false);
  let probeError = $state("");

  /** Split the typed text into the directory to list and the fragment to
   * match. Only absolute paths probe — that is the whole remote namespace. */
  const parsed = $derived.by(() => {
    const text = logsExplorer.filePath.trim();
    if (!text.startsWith("/")) return { dir: "", fragment: "" };
    const cut = text.lastIndexOf("/");
    return { dir: cut <= 0 ? "/" : text.slice(0, cut), fragment: text.slice(cut + 1).toLowerCase() };
  });

  function cacheOf(dir: string): SftpEntry[] {
    return probeDir === dir ? probeEntries : (dirCache.get(dir) ?? []);
  }

  // Debounced probe per directory: one sftp/list per new dir, cached for
  // the session. The token drops stale answers; the timeout resets per
  // keystroke, so only the settled directory is fetched.
  $effect(() => {
    const dir = open ? parsed.dir : "";
    if (dir === "") return;
    const token = ++probeToken;
    const timer = setTimeout(async () => {
      const cached = dirCache.get(dir);
      if (cached) {
        probeDir = dir;
        probeEntries = cached;
        probeLoading = false;
        probeError = "";
        return;
      }
      probeLoading = true;
      probeError = "";
      try {
        const result = await sftpList(connection.connectionId, dir);
        dirCache.set(dir, result.entries);
        if (dirCache.size > MAX_CACHED_DIRS) {
          const oldest = dirCache.keys().next().value;
          if (oldest !== undefined && oldest !== dir) dirCache.delete(oldest);
        }
        if (token !== probeToken) return;
        probeDir = dir;
        probeEntries = result.entries;
        probeLoading = false;
      } catch (error) {
        if (token !== probeToken) return;
        probeError = error instanceof Error ? error.message : String(error);
        probeEntries = [];
        probeLoading = false;
      }
    }, PROBE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  });

  const dirSuggestions = $derived.by(() => {
    if (parsed.dir === "" || !open) return [];
    const filtered = cacheOf(parsed.dir).filter((entry) => entry.name.toLowerCase().includes(parsed.fragment));
    filtered.sort(
      (left, right) =>
        Number(right.kind === "directory") - Number(left.kind === "directory") ||
        left.name.toLowerCase().localeCompare(right.name.toLowerCase()),
    );
    return filtered.slice(0, MAX_LISTED);
  });

  const recentSuggestions = $derived.by(() => {
    const typed = logsExplorer.filePath.trim().toLowerCase();
    return logsExplorer.recentFiles.filter((path) => typed !== "" ? path.toLowerCase().includes(typed) && path !== logsExplorer.filePath.trim() : true).slice(0, 5);
  });

  /** Total entries matching the fragment, before the display cap. */
  /** Total entries in the listed directory (the counter's denominator). */
  const dirEntryTotal = $derived(parsed.dir === "" ? 0 : cacheOf(parsed.dir).length);

  /** Recent picks first, then live entries — one keyboard walk over both. */
  const flat = $derived([...recentSuggestions, ...dirSuggestions]);

  function show(): boolean {
    return open && (recentSuggestions.length > 0 || dirSuggestions.length > 0 || probeLoading || probeError !== "");
  }

  function pickRecent(path: string): void {
    logsExplorer.filePath = path;
    close();
    onsubmit();
  }

  function pickEntry(entry: SftpEntry): void {
    if (entry.kind === "directory") {
      logsExplorer.filePath = `${entry.uri}/`;
      active = -1;
      return;
    }
    logsExplorer.filePath = entry.uri;
    close();
    onsubmit();
  }

  function pickFlat(index: number, submit: boolean): void {
    const recentCount = recentSuggestions.length;
    if (index < recentCount) {
      const path = recentSuggestions[index];
      if (path === undefined) return;
      if (submit) pickRecent(path);
      else logsExplorer.filePath = path;
      return;
    }
    const entry = dirSuggestions[index - recentCount];
    if (entry === undefined) return;
    if (submit) pickEntry(entry);
    else if (entry.kind === "directory") logsExplorer.filePath = `${entry.uri}/`;
    else logsExplorer.filePath = entry.uri;
  }

  function close(): void {
    open = false;
    active = -1;
  }

  function inputKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" && flat.length > 0) {
      event.preventDefault();
      open = true;
      active = Math.min(active + 1, flat.length - 1);
    } else if (event.key === "ArrowUp" && flat.length > 0) {
      event.preventDefault();
      active = Math.max(active - 1, -1);
    } else if (event.key === "Tab" && show() && flat.length > 0) {
      event.preventDefault();
      pickFlat(active >= 0 ? active : 0, false);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (open && active >= 0) pickFlat(active, true);
      else {
        close();
        onsubmit();
      }
    } else if (event.key === "Escape") {
      close();
    }
  }
</script>

<div class="relative flex min-w-0 flex-1 items-center" data-testid="logs-path-combobox">
  <input
    class="min-w-0 flex-1 px-2 py-1 font-mono text-xs"
    bind:value={logsExplorer.filePath}
    onkeydown={inputKeydown}
    onfocus={() => {
      open = true;
      active = -1;
    }}
    onblur={() => setTimeout(() => close(), 120)}
    placeholder="/var/log/app.log"
    autocomplete="off"
    role="combobox"
    aria-expanded={show()}
    aria-controls={listId}
    spellcheck="false"
    data-testid="logs-file-path"
  />

  {#if show()}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul
      id={listId}
      class="absolute top-full left-0 z-40 mt-1 max-h-72 w-full min-w-80 overflow-auto rounded border shadow-lg"
      style="background: var(--popover, var(--card, #232326)); border-color: var(--border)"
      role="listbox"
      data-testid="logs-path-suggest"
    >
      {#if recentSuggestions.length > 0}
        <li class="px-2 pt-1.5 pb-1 text-[10px] font-medium uppercase tracking-wide opacity-50">
          {t("logs.file.recent")}
        </li>
        {#each recentSuggestions as path, index (path)}
          <li role="presentation">
            <button
              class="flex w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-xs hover:opacity-80"
              style:background={active === index ? "var(--accent)" : "transparent"}
              role="option"
              aria-selected={active === index}
              onmousedown={(event) => event.preventDefault()}
              onclick={() => pickRecent(path)}
              onmousemove={() => (active = index)}
              data-testid="logs-path-option"
            >
              <FileText size={12} class="shrink-0 opacity-60" />
              <span class="truncate">{path}</span>
            </button>
          </li>
        {/each}
      {/if}

      {#if parsed.dir !== ""}
        <li class="px-2 pt-1.5 pb-1 text-[10px] font-medium uppercase tracking-wide opacity-50">
          <span class="font-mono normal-case">{parsed.dir}</span>
          <!-- matches / directory size: the render cap is visible here. -->
          <span class="ml-1 normal-case" data-testid="logs-path-count">{dirSuggestions.length}/{dirEntryTotal}</span>
          {#if probeLoading}<span class="ml-1 normal-case">{t("logs.file.loading")}</span>{/if}
        </li>
        {#if probeError !== ""}
          <li class="px-2 py-1.5 text-xs" style="color: var(--destructive)">{probeError}</li>
        {:else if dirSuggestions.length === 0 && !probeLoading}
          <li class="px-2 py-1.5 text-xs opacity-60">{t("logs.file.noMatches")}</li>
        {:else}
          {#each dirSuggestions as entry, index (entry.uri)}
            <li role="presentation">
              <button
                class="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:opacity-80"
                style:background={active === recentSuggestions.length + index ? "var(--accent)" : "transparent"}
                role="option"
                aria-selected={active === recentSuggestions.length + index}
                onmousedown={(event) => event.preventDefault()}
                onclick={() => pickEntry(entry)}
                onmousemove={() => (active = recentSuggestions.length + index)}
                data-testid="logs-path-option"
              >
                {#if entry.kind === "directory"}
                  <Folder size={12} class="shrink-0 opacity-60" />
                {:else}
                  <FileText size={12} class="shrink-0 opacity-60" />
                {/if}
                <span class="truncate">{entry.name}</span>
                {#if entry.kind === "directory"}
                  <span class="ml-auto shrink-0 opacity-40">/</span>
                {/if}
              </button>
            </li>
          {/each}
        {/if}
      {/if}
    </ul>
  {/if}
</div>
