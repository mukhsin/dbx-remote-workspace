<script lang="ts">
  import { X } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import { logsExplorer, closeDetail, toggleDetailRaw } from "../../stores/logs.svelte";

  const selected = $derived(logsExplorer.selected);
  const continuations = $derived(
    selected && selected.raw !== "" ? selected.raw.split("\n").length - 1 : 0,
  );
</script>

{#if selected}
  <aside
    class="flex min-h-0 w-full flex-col gap-2 rounded border p-2 text-sm lg:w-96 lg:shrink-0"
    style="border-color: var(--border)"
    data-testid="logs-detail"
  >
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
        class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded p-2 font-mono text-xs"
        style="background: var(--muted)"
        data-testid="logs-detail-raw">{selected.raw}</pre
      >
    {:else if selected.payload}
      <!-- Payload arrives already formatted backend-side (FR-4.18); shown as-is. -->
      <pre
        class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded p-2 font-mono text-xs"
        style="background: var(--muted)"
        data-testid="logs-detail-payload">{selected.payload}</pre
      >
    {:else}
      <div class="flex-1 overflow-auto">
        <p class="text-xs opacity-60">{t("logs.detail.noPayload")}</p>
        <pre class="mt-2 whitespace-pre-wrap font-mono text-xs">{selected.message}</pre>
      </div>
    {/if}
  </aside>
{/if}
