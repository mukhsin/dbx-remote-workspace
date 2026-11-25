<script lang="ts">
  import { Plug, Unplug } from "@lucide/svelte";
  import StatusLine from "./StatusLine.svelte";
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
</script>

<form class="grid gap-4" onsubmit={(event) => { event.preventDefault(); connect(); }}>
  <label class="grid gap-1 text-sm">
    {t("form.name")}
    <input type="text" bind:value={connection.profile.displayName} />
  </label>

  <div class="grid grid-cols-[1fr_7rem] gap-4">
    <label class="grid gap-1 text-sm">
      {t("form.host")}
      <input type="text" bind:value={connection.profile.host} placeholder="10.0.0.10" />
    </label>
    <label class="grid gap-1 text-sm">
      {t("form.port")}
      <input type="number" bind:value={connection.profile.port} min="1" max="65535" />
    </label>
  </div>

  <label class="grid gap-1 text-sm">
    {t("form.username")}
    <input type="text" bind:value={connection.profile.username} />
  </label>

  <label class="grid gap-1 text-sm">
    {t("form.auth")}
    <select bind:value={connection.profile.authMethod}>
      <option value="password">{t("form.auth.password")}</option>
      <option value="key">{t("form.auth.key")}</option>
    </select>
  </label>

  {#if connection.profile.authMethod === "password"}
    <label class="grid gap-1 text-sm">
      {t("form.password")}
      <input type="password" bind:value={connection.profile.password} />
    </label>
  {:else}
    <label class="grid gap-1 text-sm">
      {t("form.keyContent")}
      <textarea rows="4" bind:value={connection.profile.keyContent}></textarea>
    </label>
    <label class="grid gap-1 text-sm">
      {t("form.passphrase")}
      <input type="password" bind:value={connection.profile.passphrase} />
    </label>
  {/if}

  <label class="grid gap-1 text-sm">
    {t("form.remotePath")}
    <input type="text" bind:value={connection.profile.defaultRemotePath} />
  </label>

  <div class="flex items-center gap-3">
    <button
      type="submit"
      class="flex items-center gap-2 rounded px-4 py-2 text-sm font-medium disabled:opacity-50"
      style="background: var(--primary); color: var(--primary-foreground)"
      disabled={!canConnect}
    >
      <Plug size="16" />
      {t("form.connect")}
    </button>
    <button
      type="button"
      class="flex items-center gap-2 rounded px-4 py-2 text-sm font-medium disabled:opacity-50"
      style="background: var(--accent); color: var(--accent-foreground)"
      disabled={!canDisconnect}
      onclick={() => disconnect()}
    >
      <Unplug size="16" />
      {t("form.disconnect")}
    </button>
  </div>
</form>

<StatusLine />

{#if connection.errorKey}
  <p class="mt-4 text-sm" style="color: var(--destructive)">{t(connection.errorKey, locale)}</p>
{:else if connection.error}
  <p class="mt-4 text-sm" style="color: var(--destructive)">
    {t("error.connect")}: {connection.error}
  </p>
{/if}
