<script lang="ts">
  import { X } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import { logsExplorer, closeDetail, toggleDetailRaw } from "../../stores/logs.svelte";
  import { saveLogSettings } from "../../services/logs/logSettings";
  import { DETAIL_MAX_HEIGHT, DETAIL_MIN_HEIGHT } from "../../services/logs/logSettings";

  const selected = $derived(logsExplorer.selected);
  const continuations = $derived(
    selected && selected.raw !== "" ? selected.raw.split("\n").length - 1 : 0,
  );

  /** Drag the top edge: the panel grows upward over the list, full width,
   * so long log bodies stay readable without horizontal scrolling. */
  function startResize(event: PointerEvent): void {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = logsExplorer.detailHeight;
    const move = (moveEvent: PointerEvent) => {
      const next = startHeight + (startY - moveEvent.clientY);
      logsExplorer.detailHeight = Math.min(DETAIL_MAX_HEIGHT, Math.max(DETAIL_MIN_HEIGHT, next));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      saveLogSettings({ detailHeight: logsExplorer.detailHeight });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
</script>

{#if selected}
  <section
    class="flex shrink-0 flex-col rounded border"
    style="border-color: var(--border); height: {logsExplorer.detailHeight}px"
    data-testid="logs-detail"
  >
    <div
      class="h-1.5 shrink-0 cursor-row-resize rounded-t"
      style="background: var(--border)"
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("logs.detail.resize")}
      onpointerdown={startResize}
      data-testid="logs-detail-resize"
    ></div>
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
