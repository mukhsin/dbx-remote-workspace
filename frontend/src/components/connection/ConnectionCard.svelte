<script lang="ts">
  import { Plug, Unplug } from "@lucide/svelte";
  import { connection, connect, disconnect } from "../../stores/connection.svelte";
  import { t, currentLocale } from "../../lib/i18n";
  import { SessionState } from "../../lib/types";

  const locale = $derived(currentLocale());

  const canConnect = $derived(
    !connection.busy && connection.state !== SessionState.Connected,
  );
  const canDisconnect = $derived(
    !connection.busy && connection.state === SessionState.Connected,
  );
  const summary = $derived(connection.summary);

  const authLabel = $derived(
    summary?.authentication === "key" ? t("card.auth.key", locale) : t("card.auth.password", locale),
  );
</script>

{#if connection.notLinked}
  <p class="mt-4 text-sm" style="color: var(--warning)">{t("card.notLinked", locale)}</p>
{:else if summary}
  <dl class="mt-4 grid gap-2 rounded p-4 text-sm" style="background: var(--secondary)">
    <div class="flex items-baseline justify-between gap-4">
      <dt class="opacity-60">{t("card.name", locale)}</dt>
      <dd class="text-right">{summary.name}</dd>
    </div>
    <div class="flex items-baseline justify-between gap-4">
      <dt class="opacity-60">{t("card.host", locale)}</dt>
      <dd class="text-right font-mono">{summary.host}:{summary.port}</dd>
    </div>
    <div class="flex items-baseline justify-between gap-4">
      <dt class="opacity-60">{t("card.username", locale)}</dt>
      <dd class="text-right">{summary.username}</dd>
    </div>
    <div class="flex items-baseline justify-between gap-4">
      <dt class="opacity-60">{t("card.auth", locale)}</dt>
      <dd class="text-right">{authLabel}</dd>
    </div>
    {#if summary.defaultRemotePath}
      <div class="flex items-baseline justify-between gap-4">
        <dt class="opacity-60">{t("card.path", locale)}</dt>
        <dd class="text-right font-mono">{summary.defaultRemotePath}</dd>
      </div>
    {/if}
  </dl>
  <p class="mt-2 text-xs opacity-50">{t("card.managedHint", locale)}</p>
{:else}
  <p class="mt-4 text-sm opacity-60">{t("card.summary.none", locale)}</p>
{/if}

<div class="mt-4 flex items-center gap-3">
  <button
    type="button"
    class="flex items-center gap-2 rounded px-4 py-2 text-sm font-medium disabled:opacity-50"
    style="background: var(--primary); color: var(--primary-foreground)"
    disabled={!canConnect}
    onclick={() => connect()}
  >
    <Plug size="16" />
    {t("form.connect", locale)}
  </button>
  <button
    type="button"
    class="flex items-center gap-2 rounded px-4 py-2 text-sm font-medium disabled:opacity-50"
    style="background: var(--accent); color: var(--accent-foreground)"
    disabled={!canDisconnect}
    onclick={() => disconnect()}
  >
    <Unplug size="16" />
    {t("form.disconnect", locale)}
  </button>
</div>

{#if connection.error}
  <p class="mt-4 text-sm" style="color: var(--destructive)">
    {t("error.connect", locale)}: {connection.error}
  </p>
{/if}
