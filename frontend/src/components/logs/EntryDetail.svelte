<script lang="ts">
  import { ChevronDown, ChevronUp, X } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import { logsExplorer, closeDetail, toggleDetailRaw } from "../../stores/logs.svelte";
  import { saveLogSettings, DETAIL_MIN_HEIGHT, DETAIL_MAX_HEIGHT } from "../../services/logs/logSettings";

  const selected = $derived(logsExplorer.selected);
  const continuations = $derived(
    selected && selected.raw !== "" ? selected.raw.split("\n").length - 1 : 0,
  );

  /** Never taller than the tab: the list above must keep a usable slice. */
  function maxHeight(): number {
    const viewport = typeof window === "undefined" ? DETAIL_MAX_HEIGHT : window.innerHeight - 200;
    return Math.max(DETAIL_MIN_HEIGHT, Math.min(DETAIL_MAX_HEIGHT, viewport));
  }

  function clampHeight(value: number): number {
    return Math.min(maxHeight(), Math.max(DETAIL_MIN_HEIGHT, value));
  }

  /** Drag the top edge: the panel grows upward over the list, full width,
   * so long JSON/XML bodies stay readable without scrolling sideways in a
   * narrow box. The grip also answers keyboard arrows (a separator should). */
  function startResize(event: PointerEvent): void {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = logsExplorer.detailHeight;
    const move = (moveEvent: PointerEvent) => {
      logsExplorer.detailHeight = clampHeight(startHeight + (startY - moveEvent.clientY));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      saveLogSettings({ detailHeight: logsExplorer.detailHeight });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function resizeKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 48 : 24;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      logsExplorer.detailHeight = clampHeight(logsExplorer.detailHeight + step);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      logsExplorer.detailHeight = clampHeight(logsExplorer.detailHeight - step);
    } else {
      return;
    }
    saveLogSettings({ detailHeight: logsExplorer.detailHeight });
  }
</script>

{#if selected}
  <section
    class="flex shrink-0 flex-col overflow-hidden rounded border"
    style="border-color: var(--border); height: {logsExplorer.detailHeight}px"
    data-testid="logs-detail"
  >
    <!-- ARIA separator (resizable splitter); svelte's checker does not know
         separators are focusable, so the usual silencers apply. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="group flex h-4 shrink-0 cursor-row-resize items-center justify-center"
      style="background: var(--muted)"
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("logs.detail.resize")}
      aria-valuenow={logsExplorer.detailHeight}
      aria-valuemin={DETAIL_MIN_HEIGHT}
      aria-valuemax={DETAIL_MAX_HEIGHT}
      tabindex="0"
      title={t("logs.detail.resize")}
      onpointerdown={startResize}
      onkeydown={resizeKeydown}
      data-testid="logs-detail-resize"
    >
      <span class="flex items-center gap-1 rounded-full px-2 opacity-50 group-hover:opacity-100">
        <ChevronUp size={12} />
        <ChevronDown size={12} />
      </span>
    </div>
    <div class="flex min-h-0 flex-1 flex-col gap-2 p-2 text-sm">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold">
          {t("logs.detail.title")} #{selected.no}
          {#if selected.ts}<span class="ml-1 text-xs font-normal opacity-60">{selected.ts}</span>{/if}
          {#if selected.level}
            <span class="ml-1 text-xs font-semibold" style="color: var(--destructive, #e5484d)">{selected.level}</span>
          {/if}
        </span>
        <button
          class="rounded p-1 hover:opacity-80"
          style="background: var(--accent); color: var(--accent-foreground)"
          aria-label={t("logs.detail.close")}
          onclick={closeDetail}
        >
          <X size={14} />
        </button>
      </div>

      <div class="flex items-center gap-1 text-xs">
        <button
          class="rounded px-2 py-1 font-medium hover:opacity-90"
          style="background: {logsExplorer.detailRaw ? "var(--accent)" : "var(--primary)"}; color: {logsExplorer.detailRaw ? "var(--accent-foreground)" : "var(--primary-foreground)"}"
          onclick={() => logsExplorer.detailRaw && toggleDetailRaw()}
        >
          {t("logs.detail.formatted")}
        </button>
        <button
          class="rounded px-2 py-1 font-medium hover:opacity-90"
          style="background: {logsExplorer.detailRaw ? "var(--primary)" : "var(--accent)"}; color: {logsExplorer.detailRaw ? "var(--primary-foreground)" : "var(--accent-foreground)"}"
          onclick={() => !logsExplorer.detailRaw && toggleDetailRaw()}
        >
          {t("logs.detail.raw")}
        </button>
        {#if continuations > 0}
          <span class="ml-1 opacity-60">{continuations} {t("logs.detail.continuations")}</span>
        {/if}
      </div>

      {#if logsExplorer.detailRaw}
        <pre
          class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-xs"
          style="background: var(--muted)"
          data-testid="logs-detail-raw">{selected.raw}</pre
        >
      {:else if selected.payload}
        <!-- Payload arrives already formatted backend-side (FR-4.18); shown as-is. -->
        <pre
          class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-xs"
          style="background: var(--muted)"
          data-testid="logs-detail-payload">{selected.payload}</pre
        >
      {:else}
        <div class="min-h-0 flex-1 overflow-auto">
          <p class="text-xs opacity-60">{t("logs.detail.noPayload")}</p>
          <pre class="mt-2 whitespace-pre-wrap break-words font-mono text-xs">{selected.message}</pre>
        </div>
      {/if}
    </div>
  </section>
{/if}
