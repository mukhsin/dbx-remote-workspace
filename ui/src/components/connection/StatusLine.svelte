<script lang="ts">
  import { connection } from "../../stores/connection.svelte";
  import { t } from "../../lib/i18n";
  import { SessionState } from "../../lib/types";

  const statusKey = {
    [SessionState.Connecting]: "status.connecting",
    [SessionState.Connected]: "status.connected",
    [SessionState.Failed]: "status.failed",
    [SessionState.Closed]: "status.closed",
  } as const;

  const statusColor = {
    [SessionState.Connecting]: "var(--warning)",
    [SessionState.Connected]: "var(--success)",
    [SessionState.Failed]: "var(--destructive)",
    [SessionState.Closed]: "var(--muted-foreground)",
  } as const;
</script>

<p class="mt-4 text-sm">
  {t("status.label")}:
  <span class="font-medium" style="color: {statusColor[connection.state]}">
    {t(statusKey[connection.state])}
  </span>
</p>
