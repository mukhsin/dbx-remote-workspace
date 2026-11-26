<script lang="ts">
  import ConnectionForm from "./components/connection/ConnectionForm.svelte";
  import StatusLine from "./components/connection/StatusLine.svelte";
  import FileBrowser from "./components/browser/FileBrowser.svelte";
  import { t } from "./lib/i18n";
  import { connection } from "./stores/connection.svelte";
  import { SessionState } from "./lib/types";

  const connected = $derived(connection.state === SessionState.Connected);
</script>

<main class="mx-auto w-full p-6" class:max-w-xl={!connected} class:max-w-5xl={connected}>
  <h1 class="mb-1 text-xl font-semibold">{t("app.title")}</h1>
  <p class="mb-6 text-sm opacity-60">{t("app.subtitle")}</p>
  <StatusLine />
  {#if connected}
    <div class="mt-4">
      <FileBrowser />
    </div>
  {:else}
    <div class="mt-4">
      <ConnectionForm />
    </div>
  {/if}
</main>
