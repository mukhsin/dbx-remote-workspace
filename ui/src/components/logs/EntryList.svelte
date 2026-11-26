<script lang="ts">
  import { t } from "../../lib/i18n";
  import { logsExplorer, tailRows, selectEntry, filtersActive } from "../../stores/logs.svelte";
  import { visibleWindow } from "../../services/logs/virtualWindow";
  import { highlightRow } from "../../services/logs/highlight";
  import { levelDistribution, levelFromText } from "../../services/logs/summary";
  import { ENTRY_ROW_HEIGHT, VIRTUAL_OVERSCAN } from "../../services/logs/constants";
  import type { FilterCondition, LogEntry } from "../../services/logs/types";

  let scrollTop = $state(0);
  let viewport = $state<HTMLElement | undefined>(undefined);
  let viewportHeight = $state(320);

  // Reading tailRows() pulls in tailVersion, so buffer appends re-render.
  // The slice gives downstream signals a fresh array identity per version;
  // the buffer mutates lines in place, and a same-reference return would
  // freeze the {#if}/{#each} on their first verdict.
  const rows = $derived.by(() => {
    if (logsExplorer.listMode === "tail") {
      const { lines } = tailRows();
      return lines.slice();
    }
    return logsExplorer.entries;
  });

  const window_ = $derived(
    visibleWindow({
      scrollTop,
      viewportHeight,
      rowHeight: ENTRY_ROW_HEIGHT,
      total: rows.length,
      overscan: VIRTUAL_OVERSCAN,
    }),
  );

  const keyword = $derived(valueOfKind("keyword"));
  const regex = $derived(valueOfKind("regex"));

  function valueOfKind(kind: FilterCondition["kind"]): string {
    return logsExplorer.conditions.find((condition) => condition.kind === kind)?.value ?? "";
  }

  function rowTint(level: string | undefined): string {
    if (level === "ERROR" || level === "FATAL") return "var(--destructive, #e5484d)";
    if (level === "WARN") return "var(--warning, #f5a623)";
    return "transparent";
  }

  function levelColor(level: string | undefined): string {
    if (level === "ERROR" || level === "FATAL") return "var(--destructive, #e5484d)";
    if (level === "WARN") return "var(--warning, #f5a623)";
    if (level === "INFO") return "var(--info, #4d9dfa)";
    return "var(--muted-foreground, #8a8a90)";
  }

  const distribution = $derived(levelDistribution(rows as Array<{ level?: string; text?: string }>));

  interface RenderedRow {
    row: LogEntry | { offset: number; text: string };
    key: string;
    primary: string;
    ts: string;
    level: string | undefined;
    segments: { text: string; hit: boolean }[];
    continuations: number;
  }

  const rendered = $derived(
    rows.slice(window_.start, window_.end).map((row, index): RenderedRow => {
      if ("no" in row) {
        return {
          row,
          key: `s${row.no}`,
          primary: String(row.no),
          ts: row.ts ?? "",
          level: row.level,
          segments: highlightRow(row.message, keyword, regex),
          continuations: row.raw === "" ? 0 : row.raw.split("\n").length - 1,
        };
      }
      return {
        row,
        key: `t${row.offset}`,
        primary: String(row.offset),
        ts: "",
        level: levelFromText(row.text),
        segments: highlightRow(row.text, keyword, regex),
        continuations: 0,
      };
    }),
  );

  // Follow mode (reference app.js event shim): pin to the bottom on append,
  // live tail only — a fresh search page should open at its top.
  $effect(() => {
    void rows.length;
    if (logsExplorer.listMode === "tail" && logsExplorer.autoscroll && viewport) {
      viewport.scrollTop = viewport.scrollHeight;
      scrollTop = viewport.scrollTop;
    }
  });

  function manualScroll(event: Event): void {
    const element = event.currentTarget as HTMLElement;
    scrollTop = element.scrollTop;
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-1">
  <div
    bind:this={viewport}
    bind:clientHeight={viewportHeight}
    onscroll={manualScroll}
    class="overflow-auto rounded border font-mono text-xs"
    style="border-color: var(--border); height: 26rem; background: var(--card, transparent)"
    role="listbox"
    aria-label={t("logs.list.entries")}
    data-testid="logs-entry-list"
  >
    {#if rows.length === 0}
      <div class="p-4 text-center opacity-60" data-testid="logs-list-empty">
        {logsExplorer.filePath === ""
          ? t("logs.list.emptyFile")
          : logsExplorer.searching
            ? t("logs.list.loading")
            : t("logs.list.empty")}
      </div>
    {:else}
      <div style="height: {rows.length * ENTRY_ROW_HEIGHT}px; position: relative">
        <div style="position: absolute; top: {window_.offsetTop}px; left: 0; right: 0">
          {#each rendered as item (item.key)}
            <div
              class="flex items-center gap-2 whitespace-nowrap px-2"
              style="height: {ENTRY_ROW_HEIGHT}px; border-left: 2px solid {rowTint(item.level)}"
              role="option"
              aria-selected={logsExplorer.selected !== null && "no" in item.row && item.row.no === logsExplorer.selected.no}
              tabindex="0"
              class:cursor-pointer={logsExplorer.listMode === "search"}
              class:hover:opacity-80={logsExplorer.listMode === "search"}
              onclick={logsExplorer.listMode === "search" ? () => selectEntry(item.row as LogEntry) : undefined}
              onkeydown={logsExplorer.listMode === "search" ? (event) => { if (event.key === "Enter" || event.key === " ") selectEntry(item.row as LogEntry); } : undefined}
              data-testid="logs-row"
            >
              {#if logsExplorer.listMode === "search"}
                <span class="w-14 shrink-0 text-right opacity-50">{item.primary}</span>
                <span class="w-36 shrink-0 opacity-60">{item.ts}</span>
                <span class="w-12 shrink-0 font-semibold" style="color: {levelColor(item.level)}">
                  {item.level ?? "·"}
                </span>
                {#if item.continuations > 0}
                  <span
                    class="shrink-0 rounded px-1 opacity-60"
                    style="background: var(--secondary, rgba(128,128,128,0.2))"
                    title={item.continuations + " " + t("logs.detail.continuations")}
                  >
                    +{item.continuations}
                  </span>
                {/if}
              {:else}
                <span class="w-16 shrink-0 text-right opacity-40">{item.primary}</span>
                <span class="w-12 shrink-0 font-semibold" style="color: {levelColor(item.level)}">
                  {item.level ?? "·"}
                </span>
              {/if}
              <span class="overflow-hidden text-ellipsis">
                {#each item.segments as segment}
                  {#if segment.hit}<mark style="background: var(--primary, #4d9dfa); color: var(--primary-foreground, #fff)">{segment.text}</mark>{:else}{segment.text}{/if}
                {/each}
              </span>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  {#if distribution.total > 0}
    <div
      class="flex h-1.5 overflow-hidden rounded"
      title={t("logs.dist.title") + `: ERROR ${distribution.error} / WARN ${distribution.warn} / ${distribution.other}`}
      data-testid="logs-distbar"
    >
      <div style="width: {(distribution.error / distribution.total) * 100}%; background: var(--destructive, #e5484d)"></div>
      <div style="width: {(distribution.warn / distribution.total) * 100}%; background: var(--warning, #f5a623)"></div>
      <div style="width: {(distribution.other / distribution.total) * 100}%; background: var(--secondary, rgba(128,128,128,0.4))"></div>
    </div>
  {/if}

  {#if logsExplorer.listMode === "tail"}
    <div class="flex items-center gap-3 text-xs opacity-70" data-testid="logs-tail-count">
      <span>{logsExplorer.tailCount} {t("logs.list.entries")}</span>
      {#if logsExplorer.tailSkipped > 0}<span>{logsExplorer.tailSkipped} {t("logs.tail.skippedLabel")}</span>{/if}
      {#if logsExplorer.tailDropped > 0}<span>{logsExplorer.tailDropped} {t("logs.tail.droppedLabel")}</span>{/if}
    </div>
  {:else if filtersActive()}
    <div class="text-xs opacity-60">{t("logs.filter.active")}</div>
  {/if}
</div>
