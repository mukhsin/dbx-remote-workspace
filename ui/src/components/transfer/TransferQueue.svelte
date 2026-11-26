<script lang="ts">
  import { ArrowDown, ArrowUp, X } from "@lucide/svelte";
  import { t } from "../../lib/i18n";
  import type { TransferPhase, TransferStatus, TransferTask } from "../../services/transfer/types";
  import { isLiveTransferStatus, transferPercent } from "../../services/transfer/ledger";
  import { cancelTransfer, transferQueue } from "../../stores/transfer.svelte";

  const statusKey: Record<TransferStatus, "browser.queue.status.queued" | "browser.queue.status.running" | "browser.queue.status.completed" | "browser.queue.status.cancelled" | "browser.queue.status.failed"> = {
    queued: "browser.queue.status.queued",
    running: "browser.queue.status.running",
    completed: "browser.queue.status.completed",
    cancelled: "browser.queue.status.cancelled",
    failed: "browser.queue.status.failed",
  };

  const statusColor: Record<TransferStatus, string> = {
    queued: "var(--muted-foreground)",
    running: "var(--warning)",
    completed: "var(--success)",
    cancelled: "var(--muted-foreground)",
    failed: "var(--destructive)",
  };

  const phaseKey: Record<TransferPhase, "browser.queue.phase.staging" | "browser.queue.phase.uploading"> = {
    staging: "browser.queue.phase.staging",
    uploading: "browser.queue.phase.uploading",
  };

  const liveCount = $derived(transferQueue.tasks.filter((task) => isLiveTransferStatus(task.status)).length);

  function phaseLabel(task: TransferTask): string {
    return task.phase ? t(phaseKey[task.phase]) : "";
  }
</script>

<section class="grid gap-2 rounded border p-3 text-sm" data-testid="transfer-queue">
  <h2 class="text-sm font-medium">
    {t("browser.queue.title")}
    <span class="font-normal opacity-60" data-testid="queue-live-count">({liveCount})</span>
  </h2>

  {#if transferQueue.tasks.length === 0}
    <p class="text-xs opacity-60">{t("browser.queue.empty")}</p>
  {:else}
    <div class="grid gap-1">
      {#each transferQueue.tasks as task (task.taskId)}
        <div
          class="grid items-center gap-2 text-xs"
          style="grid-template-columns: 1rem minmax(6rem, 1fr) 6rem 8rem 2.5rem 5rem 1.5rem"
          data-testid="queue-row"
          data-status={task.status}
          data-name={task.fileName}
          data-direction={task.direction}
        >
          {#if task.direction === "upload"}
            <ArrowUp size={13} />
          {:else}
            <ArrowDown size={13} />
          {/if}
          <span class="truncate" title={task.error ?? task.fileName}>{task.fileName}</span>
          <span class="opacity-60">{phaseLabel(task)}</span>
          <div class="h-2 overflow-hidden rounded" style="background: var(--muted)" role="progressbar" aria-valuenow={transferPercent(task)} aria-valuemin="0" aria-valuemax="100">
            <div class="h-full" style="width: {transferPercent(task)}%; background: var(--primary)"></div>
          </div>
          <span class="text-right" data-testid="queue-percent">{transferPercent(task)}%</span>
          <span class="font-medium" style="color: {statusColor[task.status]}" data-testid="queue-status">{t(statusKey[task.status])}</span>
          {#if isLiveTransferStatus(task.status)}
            <button
              class="rounded p-0.5 hover:opacity-80"
              style="background: var(--accent); color: var(--accent-foreground)"
              title={t("browser.queue.cancel")}
              data-testid="queue-cancel"
              onclick={() => void cancelTransfer(task.taskId)}
            >
              <X size={12} />
            </button>
          {:else}
            <span></span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>
