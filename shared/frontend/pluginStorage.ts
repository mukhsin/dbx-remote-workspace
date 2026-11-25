/**
 * Vendored from jinpy666/dbx-plugin-ssh (shared/frontend/pluginStorage.ts).
 * MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: comments translated to English; code unchanged.
 *
 * Workbench UI persistence adapter over the host storage bridge.
 *
 * The workbench iframe is sandbox="allow-scripts" (opaque origin), so reading
 * localStorage directly from plugin code throws SecurityError. Hosts since
 * Host API 1.2 provide window.dbxPlugin.storage (get/set/delete behind the
 * capabilities.storage bit). The host has no key-listing method, so each
 * plugin declares its key set at store creation and hydrates them into a
 * cache.
 *
 * Channel fallback: host bridge -> guarded localStorage (plain browser /
 * older host) -> memory (session only). Reads are synchronous (hydration at
 * startup plus write-through cache), so call sites keep Web Storage
 * semantics with zero async. On the host channel, legacy localStorage values
 * are migrated lazily during hydration (read old key -> write through to
 * host).
 *
 * Store only non-sensitive UI state here: host storage is a UI-state store
 * (256 KiB per value / 1 MiB total / 1024 keys, enforced host-side).
 * Credentials belong in the connection form's binding:"secret" fields; bulk
 * data belongs in the sidecar's DBX_PLUGIN_DATA_DIR.
 */

/** Web Storage subset; localStorage and this module's store both satisfy it. */
export type KvBacking = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Host bridge storage surface (Host API 1.2). */
export interface DbxPluginStorageBridge {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export type PluginKvChannel = "host" | "localStorage" | "memory";

export interface PluginKvStoreOptions {
  /** Inject the host bridge; null forces the host channel off, undefined resolves from window.dbxPlugin. */
  bridge?: DbxPluginStorageBridge | null;
  /** Inject the localStorage tier; null forces it off, undefined resolves from a guarded window.localStorage. */
  localStorage?: KvBacking | null;
  /**
   * Upper bound waiting for host init (default 3000ms; tests inject a short
   * timeout). Only effective when bridge was not injected explicitly and
   * window.dbxPlugin exists (host iframe).
   */
  initTimeoutMs?: number;
}

export interface PluginKvStore extends KvBacking {
  /** Hydration done (host-channel keys read into cache + legacy migration). Await before mount so first reads hit. */
  ready: Promise<void>;
  /** Actually active channel; "memory" means session-only (no bridge and no localStorage). */
  readonly channel: PluginKvChannel;
}

/** Event the host SDK dispatches on document when the init message lands. */
const HOST_INIT_EVENT = "dbx-plugin-init";
/** Init wait cap: normal host bootstrap (incl. reinit re-push) lands within a few hundred ms. */
const HOST_INIT_TIMEOUT_MS = 3000;

interface ResolvedChannels {
  bridge: DbxPluginStorageBridge | null;
  fallback: KvBacking | null;
}

function resolveBridge(): DbxPluginStorageBridge | null {
  try {
    const api = (window as unknown as { dbxPlugin?: { capabilities?: { storage?: boolean }; storage?: DbxPluginStorageBridge } }).dbxPlugin;
    if (api?.capabilities?.storage && api.storage) return api.storage;
  } catch {
    /* no window (node unit tests): no host bridge */
  }
  return null;
}

/**
 * Host SDK capabilities are filled by the init message, which arrives after
 * plugin modules load. Deciding the channel now would see
 * capabilities.storage === undefined and wrongly lock a host iframe into a
 * fallback tier (the root cause of a theme/preferences reset regression).
 * Wait for the init event instead; when the host API does not exist (plain
 * browser / unit tests), skip the wait to keep the fallback path zero-delay.
 */
async function resolveBridgeAfterHostInit(timeoutMs: number): Promise<DbxPluginStorageBridge | null> {
  const immediate = resolveBridge();
  if (immediate) return immediate;
  let hasHostApi = false;
  try {
    hasHostApi = !!(window as unknown as { dbxPlugin?: unknown }).dbxPlugin;
  } catch {
    hasHostApi = false;
  }
  if (!hasHostApi || typeof document === "undefined") return null;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener(HOST_INIT_EVENT, onInit);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const onInit = () => done();
    document.addEventListener(HOST_INIT_EVENT, onInit);
  });
  return resolveBridge();
}

/** Guarded localStorage: opaque origin throws on access; fold that into null/ignore. */
function resolveFallback(): KvBacking | null {
  try {
    const ls = window.localStorage;
    ls.getItem("__dbx_plugin_storage_probe__");
    return {
      getItem: (key) => {
        try {
          return ls.getItem(key);
        } catch {
          return null;
        }
      },
      setItem: (key, value) => {
        try {
          ls.setItem(key, value);
        } catch {
          /* quota / private mode: silently degrade to session cache */
        }
      },
      removeItem: (key) => {
        try {
          ls.removeItem(key);
        } catch {
          /* same as above */
        }
      },
    };
  } catch {
    return null;
  }
}

export function createPluginKvStore(keys: string[], options: PluginKvStoreOptions = {}): PluginKvStore {
  const cache = new Map<string, string>();
  let resolved: ResolvedChannels | null = null;

  const ensure = (): ResolvedChannels => {
    if (!resolved) {
      resolved = {
        bridge: options.bridge !== undefined ? options.bridge : resolveBridge(),
        fallback: options.localStorage !== undefined ? options.localStorage : resolveFallback(),
      };
    }
    return resolved;
  };

  /** Channel resolved lazily on first operation: a store created after a mock=1 host injection still hits the bridge. */
  const channel = (): PluginKvChannel => {
    const { bridge, fallback } = ensure();
    if (bridge) return "host";
    return fallback ? "localStorage" : "memory";
  };

  /** Write-through: host bridge delivers async (quota failures warn only, never block the UI); localStorage tier is sync. */
  const persist = (key: string, value: string | null): void => {
    const { bridge, fallback } = ensure();
    if (bridge) {
      const action = value === null ? bridge.delete(key) : bridge.set(key, value);
      void Promise.resolve()
        .then(() => action)
        .catch((error) => console.warn(`[pluginStorage] persist "${key}" failed`, error));
    } else if (fallback) {
      if (value === null) fallback.removeItem(key);
      else fallback.setItem(key, value);
    }
  };

  const ready = (async () => {
    if (options.bridge === undefined) {
      // Wait for host capabilities (init message) before locking the channel;
      // resolved stays unresolved until then, and later ensure() reuses it.
      const bridge = await resolveBridgeAfterHostInit(options.initTimeoutMs ?? HOST_INIT_TIMEOUT_MS);
      resolved = {
        bridge,
        fallback: options.localStorage !== undefined ? options.localStorage : resolveFallback(),
      };
    }
    const mode = channel();
    if (mode === "localStorage") {
      const { fallback } = ensure();
      for (const key of keys) {
        const raw = fallback!.getItem(key);
        if (raw !== null) cache.set(key, raw);
      }
      return;
    }
    if (mode !== "host") return;
    const { bridge, fallback } = ensure();
    await Promise.all(
      keys.map(async (key) => {
        try {
          const value = await bridge!.get(key);
          if (value !== null && value !== undefined) {
            // Hydration must not overwrite writes made before it (components may render and write first).
            if (!cache.has(key)) cache.set(key, typeof value === "string" ? value : JSON.stringify(value));
            return;
          }
          // Host miss: lazily migrate legacy localStorage values (one-shot; the
          // legacy copy is kept so an old-host rollback still finds the data).
          const legacy = fallback?.getItem(key) ?? null;
          if (legacy !== null) {
            if (!cache.has(key)) cache.set(key, legacy);
            if (cache.get(key) === legacy) persist(key, legacy);
          }
        } catch (error) {
          console.warn(`[pluginStorage] hydrate "${key}" failed`, error);
        }
      }),
    );
  })();

  return {
    ready,
    get channel(): PluginKvChannel {
      return channel();
    },
    getItem(key: string): string | null {
      return cache.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      cache.set(key, String(value));
      persist(key, String(value));
    },
    removeItem(key: string): void {
      cache.delete(key);
      persist(key, null);
    },
  };
}
