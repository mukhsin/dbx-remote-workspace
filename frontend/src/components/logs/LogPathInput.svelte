<script lang="ts">
  import { ChevronDown, FileText } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import { logsExplorer } from "../../stores/logs.svelte";

  /**
   * Searchable droplist over the recently opened log paths (shadcn-command
   * shaped: trigger chevron, filtered options, arrow-key navigation, Enter
   * picks). Typing still free-forms an arbitrary remote path; Enter in the
   * input opens the file (same contract as the plain input it replaces).
   */

  let { onsubmit }: { onsubmit: () => void } = $props();

  let open = $state(false);
  let active = $state(-1);
  let listId = `logs-path-list-${Math.random().toString(36).slice(2, 8)}`;

  /** Case-insensitive substring filter over recents; exact match drops out. */
  const suggestions = $derived.by(() => {
    const typed = logsExplorer.filePath.trim().toLowerCase();
    return logsExplorer.recentFiles.filter((entry) => typed !== "" ? entry.toLowerCase().includes(typed) && entry !== logsExplorer.filePath.trim() : true);
  });

  function show(): boolean {
    return open && suggestions.length > 0;
  }

  function pick(path: string): void {
    logsExplorer.filePath = path;
    open = false;
    active = -1;
    onsubmit();
  }

  function toggle(): void {
    open = !open;
    active = -1;
  }

  function inputKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" && suggestions.length > 0) {
      event.preventDefault();
      open = true;
      active = Math.min(active + 1, suggestions.length - 1);
    } else if (event.key === "ArrowUp" && suggestions.length > 0) {
      event.preventDefault();
      active = Math.max(active - 1, -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (open && active >= 0 && suggestions[active] !== undefined) pick(suggestions[active]);
      else {
        open = false;
        onsubmit();
      }
    } else if (event.key === "Escape") {
      open = false;
      active = -1;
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
    onblur={() => setTimeout(() => (open = false), 120)}
    placeholder="/var/log/app.log"
    autocomplete="off"
    role="combobox"
    aria-expanded={show()}
    aria-controls={listId}
    spellcheck="false"
    data-testid="logs-file-path"
  />
  <button
    class="shrink-0 rounded p-1 hover:opacity-80"
    style="background: var(--accent); color: var(--accent-foreground)"
    tabindex="-1"
    aria-label={t("logs.file.recent")}
    title={t("logs.file.recent")}
    onmousedown={(event) => event.preventDefault()}
    onclick={toggle}
    data-testid="logs-path-toggle"
  >
    <ChevronDown size={13} />
  </button>

  {#if show()}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul
      id={listId}
      class="absolute top-full left-0 z-40 mt-1 max-h-64 w-full min-w-80 overflow-auto rounded border shadow-lg"
      style="background: var(--popover, var(--card, #232326)); border-color: var(--border)"
      role="listbox"
      data-testid="logs-path-suggest"
    >
      <li class="px-2 pt-1.5 pb-1 text-[10px] font-medium uppercase tracking-wide opacity-50">
        {t("logs.file.recent")}
      </li>
      {#each suggestions as path, index (path)}
        <li role="presentation">
          <button
            class="flex w-full items-center gap-2 px-2 py-1.5 text-left font-mono text-xs hover:opacity-80"
            style:background={index === active ? "var(--accent)" : "transparent"}
            role="option"
            aria-selected={index === active}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => pick(path)}
            onmousemove={() => (active = index)}
            data-testid="logs-path-option"
          >
            <FileText size={12} class="shrink-0 opacity-60" />
            <span class="truncate">{path}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>
