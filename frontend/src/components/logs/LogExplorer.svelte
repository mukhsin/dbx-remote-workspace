<script lang="ts">
  import { Download, Pause, Play, Radio, SortAsc, SortDesc, Square } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import type { MessageKey } from "../../lib/i18n";
  import { panes } from "../../stores/browser.svelte";
  import {
    logsExplorer,
    initExplorer,
    openLogFile,
    runSearch,
    setPage,
    setPageSize,
    setSort,
    setParser,
    setFilterInput,
    resetFilters,
    quickTime,
    startTail,
    stopTail,
    pauseTail,
    resumeTail,
    clearTail,
    runExport,
    cancelExport,
    pageSizeOptions,
    filtersActive,
  } from "../../stores/logs.svelte";
  import { saveLogSettings } from "../../services/logs/logSettings";
  import { pageCount } from "../../services/logs/pagination";
  import type { ParserChoice } from "../../services/logs/types";
  import EntryList from "./EntryList.svelte";
  import EntryDetail from "./EntryDetail.svelte";
  import LogPathInput from "./LogPathInput.svelte";

  // FR-4.13: auto-detect default; FR-4.17: the custom pattern rides from
  // persisted settings and joins auto-detect on the backend.
  const PARSERS: ParserChoice[] = ["auto", "log4j", "json", "plain", "custom"];
  const LEVELS = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"];
  const QUICK_MINUTES = [
    { minutes: 5, key: "logs.quick.5m" },
    { minutes: 15, key: "logs.quick.15m" },
    { minutes: 60, key: "logs.quick.1h" },
    { minutes: 1440, key: "logs.quick.24h" },
  ] as const;

  $effect(() => {
    void initExplorer();
  });

  const pages = $derived(pageCount(logsExplorer.total, logsExplorer.pageSize));
  const tailRunning = $derived(
    logsExplorer.tailStatus === "live" || logsExplorer.tailStatus === "paused" || logsExplorer.tailStatus === "starting",
  );

  function useSelectedRemoteFile(): void {
    if (panes.remote.selectedUri !== "") logsExplorer.filePath = panes.remote.selectedUri;
  }

  function chooseParser(event: Event): void {
    const parser = (event.currentTarget as HTMLSelectElement).value as ParserChoice;
    setParser(parser);
    saveLogSettings({ parser, customPattern: logsExplorer.customPattern });
  }

  function chooseCustomPattern(event: Event): void {
    logsExplorer.customPattern = (event.currentTarget as HTMLInputElement).value;
    saveLogSettings({ parser: logsExplorer.parser, customPattern: logsExplorer.customPattern });
  }

  function choosePageSize(event: Event): void {
    setPageSize(Number((event.currentTarget as HTMLSelectElement).value));
  }

  /** The quick-time select is an action, not state: applying resets it. */
  let quickPick = $state("");

  function chooseQuickTime(event: Event): void {
    const minutes = Number((event.currentTarget as HTMLSelectElement).value);
    quickPick = "";
    if (Number.isFinite(minutes) && minutes > 0) quickTime(minutes);
  }

  /** Page-jump box: digits only while typing; Enter navigates only when the
   * number is a whole page inside 1..pages, else the box flags invalid. */
  let pageJump = $state("");
  let pageJumpInvalid = $state(false);

  function pageJumpInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const digits = input.value.replace(/\D+/g, "");
    if (digits !== input.value) input.value = digits;
    pageJump = digits;
    pageJumpInvalid = false;
  }

  function pageJumpKeydown(event: KeyboardEvent): void {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const target = Number(pageJump);
    if (pageJump === "" || !Number.isInteger(target) || target < 1 || target > pages) {
      pageJumpInvalid = true;
      return;
    }
    pageJump = "";
    pageJumpInvalid = false;
    setPage(target);
  }

  /** Enter in any filter box searches (page 1), like the file-path box. */
  function filterKeydown(event: KeyboardEvent): void {
    if (event.key !== "Enter") return;
    event.preventDefault();
    logsExplorer.page = 1;
    void runSearch();
  }

  function statusKey(status: typeof logsExplorer.tailStatus): MessageKey {
    return `logs.tail.status.${status}` as MessageKey;
  }
</script>

<section class="flex flex-col gap-2 text-sm" data-testid="logs-explorer">
  <!-- Open row; label and input share the column grid with the parser row
       so both rows align. -->
  <div class="flex flex-wrap items-center gap-2">
    <label class="w-36 shrink-0 text-xs opacity-70" for="logs-file-path">{t("logs.file.label")}</label>
    <LogPathInput onsubmit={() => void openLogFile()} />
    <button
      class="rounded px-2.5 py-1 text-xs font-medium hover:opacity-90"
      style="background: var(--primary); color: var(--primary-foreground)"
      disabled={logsExplorer.opening || logsExplorer.filePath.trim() === ""}
      onclick={() => void openLogFile()}
      data-testid="logs-open"
    >
      {logsExplorer.opening ? t("logs.file.opening") : t("logs.file.open")}
    </button>
    <button
      class="rounded px-2.5 py-1 text-xs hover:opacity-90"
      style="background: var(--accent); color: var(--accent-foreground)"
      disabled={panes.remote.selectedUri === ""}
      onclick={useSelectedRemoteFile}
    >
      {t("logs.file.fromSelection")}
    </button>
  </div>

  <!-- Parser row (FR-4.13/4.17) -->
  <div class="flex flex-wrap items-center gap-2 text-xs">
    <label class="w-36 shrink-0 opacity-70" for="logs-parser">{t("logs.parser.label")}</label>
    <select id="logs-parser" class="px-2 py-1 text-xs" value={logsExplorer.parser} onchange={chooseParser}>
      {#each PARSERS as parser}
        <option value={parser}>{parser === "auto" ? t("logs.parser.auto") : parser}</option>
      {/each}
    </select>
    {#if logsExplorer.parser === "custom"}
      <input
        class="min-w-0 flex-1 px-2 py-1 font-mono text-xs"
        placeholder={t("logs.parser.customPattern")}
        value={logsExplorer.customPattern}
        onchange={chooseCustomPattern}
        data-testid="logs-custom-pattern"
      />
    {/if}
    {#if logsExplorer.detectedParser !== ""}
      <span class="opacity-60">{t("logs.parser.detectedLabel")}: {logsExplorer.detectedParser}</span>
    {/if}
    {#if logsExplorer.fileStats}
      <span class="opacity-60" data-testid="logs-file-stats">
        {logsExplorer.fileStats.entries} {t("logs.list.entries")} ·
        {logsExplorer.fileStats.continuationLines} {t("logs.detail.continuations")}
      </span>
    {/if}
  </div>

  <!-- Filter grid (FR-4.3..4.7), owner sketch 2026-11-27: two aligned
       columns — left keyword/regex/level, right quick time/from/to. Only
       filled inputs filter, filled ones always join with AND. Enter in any
       box searches. -->
  <div class="flex flex-col gap-1.5 rounded border p-2" style="border-color: var(--border)">
    <div class="grid grid-cols-2 gap-x-8 gap-y-1.5 text-xs">
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.filter.kind.keyword")}</span>
        <input
          class="min-w-0 flex-1 px-2 py-1 font-mono text-xs"
          placeholder={t("logs.filter.keywordPlaceholder")}
          value={logsExplorer.inputs.keyword}
          oninput={(event) => setFilterInput("keyword", (event.currentTarget as HTMLInputElement).value)}
          onkeydown={filterKeydown}
          data-testid="logs-filter-keyword"
        />
      </label>
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.quick.label")}</span>
        <select
          class="min-w-0 flex-1 px-2 py-1 text-xs"
          value={quickPick}
          onchange={chooseQuickTime}
          data-testid="logs-filter-quick"
        >
          <option value="">{t("logs.quick.pick")}</option>
          {#each QUICK_MINUTES as quick}
            <option value={quick.minutes}>{t(quick.key)}</option>
          {/each}
        </select>
      </label>
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.filter.kind.regex")}</span>
        <input
          class="min-w-0 flex-1 px-2 py-1 font-mono text-xs"
          placeholder={t("logs.filter.regexPlaceholder")}
          value={logsExplorer.inputs.regex}
          oninput={(event) => setFilterInput("regex", (event.currentTarget as HTMLInputElement).value)}
          onkeydown={filterKeydown}
          data-testid="logs-filter-regex"
        />
      </label>
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.filter.kind.timeFrom")}</span>
        <input
          type="datetime-local"
          class="min-w-0 flex-1 px-2 py-1 text-xs"
          value={logsExplorer.inputs.timeFrom}
          onchange={(event) => setFilterInput("timeFrom", (event.currentTarget as HTMLInputElement).value)}
          onkeydown={filterKeydown}
          data-testid="logs-filter-time-from"
        />
      </label>
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.filter.kind.level")}</span>
        <select
          class="min-w-0 flex-1 px-2 py-1 text-xs"
          value={logsExplorer.inputs.level}
          onchange={(event) => setFilterInput("level", (event.currentTarget as HTMLSelectElement).value)}
          data-testid="logs-filter-level"
        >
          <option value="">{t("logs.level.all")}</option>
          {#each LEVELS as level}
            <option value={level}>{level}</option>
          {/each}
        </select>
      </label>
      <label class="flex items-center gap-2">
        <span class="w-20 shrink-0 font-medium opacity-80">{t("logs.filter.kind.timeTo")}</span>
        <input
          type="datetime-local"
          class="min-w-0 flex-1 px-2 py-1 text-xs"
          value={logsExplorer.inputs.timeTo}
          onchange={(event) => setFilterInput("timeTo", (event.currentTarget as HTMLInputElement).value)}
          onkeydown={filterKeydown}
          data-testid="logs-filter-time-to"
        />
      </label>
    </div>


    <div class="flex flex-wrap items-center gap-2">
      <button
        class="rounded px-2.5 py-1 text-xs font-medium hover:opacity-90"
        style="background: var(--primary); color: var(--primary-foreground)"
        disabled={logsExplorer.filePath.trim() === "" || logsExplorer.searching}
        onclick={() => {
          logsExplorer.page = 1;
          void runSearch();
        }}
        data-testid="logs-search"
      >
        {t("logs.filter.search")}
      </button>
      <button
        class="rounded px-2.5 py-1 text-xs hover:opacity-90"
        style="background: var(--accent); color: var(--accent-foreground)"
        disabled={!filtersActive()}
        onclick={resetFilters}
      >
        {t("logs.filter.reset")}
      </button>
      <span class="grow"></span>
      <button
        class="flex items-center gap-1 rounded px-2 py-1 text-xs font-medium hover:opacity-90"
        style="background: var(--primary); color: var(--primary-foreground)"
        disabled={logsExplorer.exporting || logsExplorer.filePath.trim() === ""}
        onclick={() => void runExport()}
        data-testid="logs-export"
      >
        <Download size={13} /> {t("logs.export.button")}
      </button>
      {#if logsExplorer.exporting}
        <button
          class="rounded px-2 py-1 text-xs hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          onclick={cancelExport}
        >
          {t("logs.export.cancel")}
        </button>
        <span class="text-xs opacity-70" data-testid="logs-export-progress">
          {t("logs.export.exported")} {logsExplorer.exportLines}
        </span>
      {/if}
    </div>
  </div>

  <!-- Tail controls (FR-4.1/4.12), sharing the row with the entry-order
       pair (justify-between): start/clear/follow left, sort right. -->
  <div class="flex flex-wrap items-center justify-between gap-2 text-xs" data-testid="logs-tail-controls">
    <div class="flex flex-wrap items-center gap-2">
    {#if tailRunning}
      <button
        class="flex items-center gap-1 rounded px-2.5 py-1 font-medium hover:opacity-90"
        style="background: var(--destructive, #e5484d); color: var(--background, #131416)"
        onclick={() => void stopTail()}
        data-testid="logs-tail-stop"
      >
        <Square size={13} /> {t("logs.tail.stop")}
      </button>
      {#if logsExplorer.tailStatus === "paused"}
        <button
          class="flex items-center gap-1 rounded px-2.5 py-1 font-medium hover:opacity-90"
          style="background: var(--primary); color: var(--primary-foreground)"
          onclick={resumeTail}
          data-testid="logs-tail-resume"
        >
          <Play size={13} /> {t("logs.tail.resume")}
        </button>
      {:else}
        <button
          class="flex items-center gap-1 rounded px-2.5 py-1 font-medium hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          onclick={pauseTail}
          disabled={logsExplorer.tailStatus !== "live"}
          data-testid="logs-tail-pause"
        >
          <Pause size={13} /> {t("logs.tail.pause")}
        </button>
      {/if}
    {:else}
      <button
        class="flex items-center gap-1 rounded px-2.5 py-1 font-medium hover:opacity-90"
        style="background: var(--primary); color: var(--primary-foreground)"
        disabled={logsExplorer.filePath.trim() === "" || logsExplorer.tailStatus === "starting"}
        onclick={() => void startTail()}
        data-testid="logs-tail-start"
      >
        <Radio size={13} /> {t("logs.tail.start")}
      </button>
    {/if}
    <button
      class="rounded px-2 py-1 hover:opacity-90"
      style="background: var(--accent); color: var(--accent-foreground)"
      onclick={clearTail}
    >
      {t("logs.tail.clear")}
    </button>
    <label class="flex items-center gap-1 opacity-80">
      <input type="checkbox" bind:checked={logsExplorer.autoscroll} />
      {t("logs.tail.autoscroll")}
    </label>
    <span
      class="rounded px-2 py-0.5 font-medium"
      style="background: {logsExplorer.tailStatus === "live" ? "var(--success, #2ea043)" : "var(--muted)"}; color: {logsExplorer.tailStatus === "live" ? "var(--background, #131416)" : "var(--foreground)"}"
      data-testid="logs-tail-status"
    >
      {t(statusKey(logsExplorer.tailStatus))}
    </span>
    </div>
    <div class="flex items-center gap-1">
      <button
        class="flex items-center gap-1 rounded px-2 py-1 font-medium hover:opacity-90"
        style="background: {logsExplorer.sort === "asc" ? "var(--primary)" : "var(--accent)"}; color: {logsExplorer.sort === "asc" ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
        aria-label={t("logs.sort.asc")}
        title={t("logs.sort.asc")}
        disabled={logsExplorer.listMode !== "search"}
        onclick={() => setSort("asc")}
        data-testid="logs-sort-asc"
      >
        <SortAsc size={13} />
      </button>
      <button
        class="flex items-center gap-1 rounded px-2 py-1 font-medium hover:opacity-90"
        style="background: {logsExplorer.sort === "desc" ? "var(--primary)" : "var(--accent)"}; color: {logsExplorer.sort === "desc" ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
        aria-label={t("logs.sort.desc")}
        title={t("logs.sort.desc")}
        disabled={logsExplorer.listMode !== "search"}
        onclick={() => setSort("desc")}
        data-testid="logs-sort-desc"
      >
        <SortDesc size={13} />
      </button>
    </div>
  </div>

  <!-- Notices and errors (NFR-4.3, S27) -->
  {#if logsExplorer.error !== ""}
    <p class="rounded px-2 py-1 text-xs" style="background: var(--destructive, #e5484d); color: var(--background, #131416)" data-testid="logs-error">
      {logsExplorer.error}
    </p>
  {:else if logsExplorer.notice !== ""}
    <p class="text-xs opacity-70" data-testid="logs-notice">{t(logsExplorer.notice as MessageKey)}</p>
  {/if}

  <!-- List, then the opened-entry detail below it: the detail panel spans
       the full width and drags taller from its top edge, so reading a long
       entry never means scrolling inside a narrow side box. -->
  <div class="flex min-w-64 flex-col gap-1" style="flex: 1 1 28rem">
    <EntryList />
    {#if logsExplorer.listMode === "search"}
      <div class="flex flex-wrap items-center gap-2 text-xs" data-testid="logs-pagination">
        <button
          class="rounded px-2 py-1 hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          disabled={logsExplorer.page <= 1}
          onclick={() => setPage(logsExplorer.page - 1)}
        >
          ‹ {t("logs.page.prev")}
        </button>
        <span class="opacity-80">
          {t("logs.page.label")} {logsExplorer.page} {t("logs.page.of")} {pages} ·
          {logsExplorer.total} {t("logs.list.entries")}
        </span>
        <input
          class="w-16 px-2 py-1 text-xs"
          value={pageJump}
          oninput={pageJumpInput}
          onkeydown={pageJumpKeydown}
          onblur={() => (pageJumpInvalid = false)}
          placeholder={`1-${pages}`}
          inputmode="numeric"
          aria-label={t("logs.page.jump")}
          title={t("logs.page.jump")}
          style:outline={pageJumpInvalid ? "1px solid var(--destructive)" : "none"}
          data-testid="logs-page-jump"
        />
        <button
          class="rounded px-2 py-1 hover:opacity-90"
          style="background: var(--accent); color: var(--accent-foreground)"
          disabled={logsExplorer.page >= pages}
          onclick={() => setPage(logsExplorer.page + 1)}
        >
          {t("logs.page.next")} ›
        </button>
        <label class="ml-auto flex items-center gap-1 opacity-70">
          {t("logs.page.size")}
          <select class="px-1 py-0.5" value={logsExplorer.pageSize} onchange={choosePageSize}>
            {#each pageSizeOptions as size}
              <option value={size}>{size}</option>
            {/each}
          </select>
        </label>
      </div>
    {/if}
  </div>
  <EntryDetail />
</section>
