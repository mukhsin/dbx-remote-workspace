<script lang="ts">
  import { t, type MessageKey } from "../../lib/i18n";
  import type { SftpEntry } from "../../lib/types";
  import type { PaneSide } from "../../stores/browser.svelte";

  let {
    entry,
    side,
    x,
    y,
    onopen,
    ondownload,
    onupload,
    onrename,
    ondelete,
    oncopypath,
    onclose,
  }: {
    entry: SftpEntry;
    side: PaneSide;
    x: number;
    y: number;
    onopen: (entry: SftpEntry) => void;
    ondownload: (entry: SftpEntry) => void;
    onupload: (entry: SftpEntry) => void;
    onrename: (entry: SftpEntry) => void;
    ondelete: (entry: SftpEntry) => void;
    oncopypath: (entry: SftpEntry) => void;
    onclose: () => void;
  } = $props();

  // The menu mounts fresh for every open ({#if menu} in FileBrowser), so
  // capturing the entry/side at init is the intended one-shot semantics.
  // svelte-ignore state_referenced_locally
  const items: Array<{ key: MessageKey; run: () => void }> = [
    ...(entry.kind === "directory" || side === "remote" ? [{ key: "browser.menu.open" as MessageKey, run: () => onopen(entry) }] : []),
    ...(side === "remote" && entry.kind !== "directory" ? [{ key: "browser.menu.download" as MessageKey, run: () => ondownload(entry) }] : []),
    ...(side === "local" && entry.kind === "file" ? [{ key: "browser.menu.upload" as MessageKey, run: () => onupload(entry) }] : []),
    { key: "browser.menu.rename", run: () => onrename(entry) },
    { key: "browser.menu.delete", run: () => ondelete(entry) },
    { key: "browser.menu.copyPath", run: () => oncopypath(entry) },
  ];
</script>

<svelte:window
  // Capture phase: row clicks stopPropagation (they manage selection), so a
  // bubble listener here never fired and the menu stuck. Clicks inside the
  // menu itself are exempt — item handlers run first and close it anyway.
  onclickcapture={(event) => {
    const target = event.target as Element | null;
    if (target?.closest('[role="menu"]')) return;
    onclose();
  }}
  oncontextmenucapture={(event) => {
    const target = event.target as Element | null;
    if (target?.closest('[role="menu"]')) return;
    onclose();
  }}
  onkeydown={(event) => {
    if (event.key === "Escape") onclose();
  }}
/>

<div
  class="fixed z-50 grid rounded border py-1 text-sm shadow-lg"
  style="left: {x}px; top: {y}px; background: var(--popover, var(--muted, #2a2a2d)); border-color: var(--border); min-width: 10rem"
  role="menu"
  tabindex="-1"
  oncontextmenu={(event) => event.preventDefault()}
>
  {#each items as item (item.key)}
    <button
      class="flex items-center gap-2 px-3 py-1.5 text-left hover:opacity-80"
      role="menuitem"
      onclick={(event) => {
        event.stopPropagation();
        item.run();
        onclose();
      }}
    >
      {t(item.key)}
    </button>
  {/each}
</div>
