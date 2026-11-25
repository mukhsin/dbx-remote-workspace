<script lang="ts">
  import ConnectionForm from "./components/connection/ConnectionForm.svelte";
  import StatusLine from "./components/connection/StatusLine.svelte";
  import { t } from "./lib/i18n";
</script>

<main class="mx-auto max-w-xl p-6">
  <h1 class="mb-1 text-xl font-semibold">{t("app.title")}</h1>
  <p class="mb-6 text-sm opacity-60">{t("app.subtitle")}</p>
  <ConnectionForm />
</main>
