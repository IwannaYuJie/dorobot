import {
  UI_CATALOG_PATH,
  UI_HOST_API,
  matchesUiCondition,
  validateUiExtensionManifest,
  type UiExtensionContext,
  type UiExtensionManifest,
  type UiExtensionModule,
  type UiSlotKind,
} from "../../shared/plugin-api/ui";

export interface UiCatalogIssue {
  id?: string;
  slot?: string;
  reason: string;
}

export interface UiCatalogSnapshot {
  status: "idle" | "loading" | "ready";
  entries: readonly UiExtensionManifest[];
  issues: readonly UiCatalogIssue[];
}

export interface UiCatalogLoadOptions {
  url?: string;
  hostApi?: number;
  fetchImpl?: typeof fetch;
}

const JS_MIME_RE = /^(?:text|application)\/(?:javascript|ecmascript)(?:\s*;|$)/i;
const CSS_MIME_RE = /^text\/css(?:\s*;|$)/i;
const JSON_MIME_RE = /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i;

export function isJsonMime(contentType: string | null): boolean {
  return Boolean(contentType && JSON_MIME_RE.test(contentType.trim()));
}

export function isJavaScriptMime(contentType: string | null): boolean {
  return Boolean(contentType && JS_MIME_RE.test(contentType.trim()));
}

export function isCssMime(contentType: string | null): boolean {
  return Boolean(contentType && CSS_MIME_RE.test(contentType.trim()));
}

/** Parses and validates a catalog payload, keeping valid entries even if a sibling entry is broken. */
export function parseUiCatalog(
  raw: unknown,
  hostApi: number = UI_HOST_API,
): { entries: UiExtensionManifest[]; issues: UiCatalogIssue[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { entries: [], issues: [{ reason: "catalog must be a JSON object" }] };
  }
  const record = raw as Record<string, unknown>;
  if (record.hostApi !== undefined && record.hostApi !== hostApi) {
    return { entries: [], issues: [{ reason: `incompatible catalog hostApi: ${String(record.hostApi)}` }] };
  }
  if (!Array.isArray(record.extensions)) {
    return { entries: [], issues: [{ reason: "catalog.extensions must be an array" }] };
  }
  const entries: UiExtensionManifest[] = [];
  const issues: UiCatalogIssue[] = [];
  const seenSlots = new Set<string>();
  for (const item of record.extensions) {
    const checked = validateUiExtensionManifest(item, { hostApi, checkHostApi: true, allowRelativePaths: false });
    if (!checked.ok || !checked.manifest) {
      const candidate = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
      issues.push({
        id: typeof candidate?.id === "string" ? candidate.id : undefined,
        slot: typeof candidate?.slot === "string" ? candidate.slot : undefined,
        reason: checked.error ?? "invalid manifest entry",
      });
      continue;
    }
    const slotKey = `${checked.manifest.id}:${checked.manifest.slot}`;
    if (seenSlots.has(slotKey)) {
      issues.push({ id: checked.manifest.id, slot: checked.manifest.slot, reason: "duplicate extension id" });
      continue;
    }
    seenSlots.add(slotKey);
    entries.push(checked.manifest);
  }
  return { entries, issues };
}

/** Fetches and validates `/extensions/catalog.json` with strict JSON content-type checking. */
export async function fetchUiCatalog(
  options: UiCatalogLoadOptions = {},
): Promise<{ entries: UiExtensionManifest[]; issues: UiCatalogIssue[] }> {
  const { url = UI_CATALOG_PATH, hostApi = UI_HOST_API, fetchImpl = globalThis.fetch } = options;
  if (typeof fetchImpl !== "function") {
    return { entries: [], issues: [{ reason: "fetch unavailable" }] };
  }
  try {
    const response = await fetchImpl(url, { cache: "no-store" });
    if (response.status === 404) {
      return { entries: [], issues: [] };
    }
    if (!response.ok) {
      return { entries: [], issues: [{ reason: `catalog HTTP ${response.status}` }] };
    }
    const contentType = response.headers.get("content-type");
    if (!isJsonMime(contentType)) {
      return { entries: [], issues: [{ reason: `unexpected catalog content-type: ${contentType ?? "none"}` }] };
    }
    const parsed = await response.json();
    return parseUiCatalog(parsed, hostApi);
  } catch (error) {
    return {
      entries: [],
      issues: [{ reason: error instanceof Error ? error.message : String(error) }],
    };
  }
}

export function selectUiExtensions(
  entries: readonly UiExtensionManifest[],
  slot: UiSlotKind,
  context?: UiExtensionContext,
  extensionId?: string,
): UiExtensionManifest[] {
  return entries.filter((entry) => {
    if (entry.slot !== slot) return false;
    if (extensionId && entry.id !== extensionId) return false;
    return matchesUiCondition(entry.when, context);
  });
}

export function isUiExtensionAvailable(
  slot: UiSlotKind,
  extensionId: string,
  context?: UiExtensionContext,
  snapshot: UiCatalogSnapshot = defaultUiCatalogStore.getSnapshot(),
): boolean {
  if (snapshot.status !== "ready") return snapshot.status === "idle";
  return selectUiExtensions(snapshot.entries, slot, context, extensionId).length > 0;
}

export interface UiModuleLoaderOptions {
  hostApi?: number;
  fetchImpl?: typeof fetch;
  importModule?: (url: string) => Promise<unknown>;
  verifyMime?: boolean;
}

const nativeDynamicImport = (url: string): Promise<unknown> => import(/* @vite-ignore */ url);

/** Loads a UI extension ESM entry by versioned URL and verifies its `mount` export. */
export async function loadUiExtensionModule<Api = unknown>(
  entry: UiExtensionManifest,
  options: UiModuleLoaderOptions = {},
): Promise<UiExtensionModule<Api>> {
  const {
    hostApi = UI_HOST_API,
    fetchImpl = globalThis.fetch,
    importModule = nativeDynamicImport,
    verifyMime = true,
  } = options;
  const checked = validateUiExtensionManifest(entry, { hostApi, checkHostApi: true, allowRelativePaths: false });
  if (!checked.ok) {
    throw new Error(checked.error ?? "invalid UI extension manifest");
  }
  if (verifyMime && typeof fetchImpl === "function") {
    const response = await fetchImpl(entry.entry);
    if (!response.ok) {
      throw new Error(`extension entry HTTP ${response.status}: ${entry.entry}`);
    }
    const contentType = response.headers.get("content-type");
    if (!isJavaScriptMime(contentType)) {
      throw new Error(`extension entry MIME mismatch: ${contentType ?? "none"}`);
    }
  }
  const loaded = await importModule(entry.entry);
  if (!loaded || typeof loaded !== "object" || typeof (loaded as Record<string, unknown>).mount !== "function") {
    throw new Error(`extension ${entry.id}@${entry.version} must export mount(element, api)`);
  }
  return loaded as UiExtensionModule<Api>;
}

interface StyleEntry {
  href: string;
  count: number;
  element: HTMLLinkElement | null;
  pending: Promise<void> | null;
}

/** Reference-counted stylesheet registry with in-flight deduplication so concurrent loads share one DOM node. */
const styleEntries = new Map<string, StyleEntry>();

export function extensionStyleRefCount(href: string): number {
  const state = styleEntries.get(href);
  if (!state) return 0;
  if (!state.pending && (!state.element || !state.element.isConnected)) {
    styleEntries.delete(href);
    return 0;
  }
  return state.count;
}

export async function acquireExtensionStyles(
  entry: UiExtensionManifest,
  options: { fetchImpl?: typeof fetch; verifyMime?: boolean } = {},
): Promise<() => void> {
  const styles = entry.styles ?? [];
  if (styles.length === 0 || typeof document === "undefined") {
    return () => {};
  }
  const { fetchImpl = globalThis.fetch, verifyMime = true } = options;
  const acquired: StyleEntry[] = [];

  const releaseAll = () => {
    for (const state of acquired) {
      state.count -= 1;
      if (state.count <= 0) {
        state.element?.remove();
        state.element = null;
        if (styleEntries.get(state.href) === state) {
          styleEntries.delete(state.href);
        }
      }
    }
    acquired.length = 0;
  };

  try {
    for (const href of styles) {
      const existing = styleEntries.get(href);
      if (existing) {
        if (existing.pending) {
          existing.count += 1;
          acquired.push(existing);
          await existing.pending;
          continue;
        }
        if (existing.element?.isConnected) {
          existing.count += 1;
          acquired.push(existing);
          continue;
        }
        styleEntries.delete(href);
      }

      const state: StyleEntry = { href, count: 1, element: null, pending: null };
      styleEntries.set(href, state);
      acquired.push(state);
      let settled = false;
      const load = (async () => {
        try {
          if (verifyMime && typeof fetchImpl === "function") {
            const response = await fetchImpl(href);
            if (!response.ok) {
              throw new Error(`extension style HTTP ${response.status}: ${href}`);
            }
            const contentType = response.headers.get("content-type");
            if (!isCssMime(contentType)) {
              throw new Error(`extension style MIME mismatch: ${contentType ?? "none"}`);
            }
          }
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = href;
          link.setAttribute("data-doro-ext-style", `${entry.id}@${entry.version}`);
          state.element = link;
          // happy-dom/jsdom disable external stylesheet loading and dispatch an error synchronously on append.
          const simulatedDom = typeof navigator !== "undefined" && /HappyDOM|jsdom/i.test(navigator.userAgent);
          if (simulatedDom) {
            document.head.append(link);
          } else {
            await new Promise<void>((resolve, reject) => {
              const onLoad = () => {
                cleanup();
                resolve();
              };
              const onError = () => {
                cleanup();
                reject(new Error(`failed to load stylesheet: ${href}`));
              };
              const cleanup = () => {
                link.removeEventListener("load", onLoad);
                link.removeEventListener("error", onError);
              };
              link.addEventListener("load", onLoad);
              link.addEventListener("error", onError);
              document.head.append(link);
            });
          }
        } catch (error) {
          state.element?.remove();
          state.element = null;
          if (styleEntries.get(href) === state) {
            styleEntries.delete(href);
          }
          throw error;
        } finally {
          settled = true;
          state.pending = null;
        }
      })();
      if (!settled) state.pending = load;
      await load;
    }
    return releaseAll;
  } catch (error) {
    releaseAll();
    throw error;
  }
}

export interface UiCatalogStore {
  getSnapshot(): UiCatalogSnapshot;
  subscribe(listener: () => void): () => void;
  load(options?: UiCatalogLoadOptions): Promise<UiCatalogSnapshot>;
  setEntries(entries: readonly UiExtensionManifest[], issues?: readonly UiCatalogIssue[]): void;
  reset(): void;
}

export function createUiCatalogStore(initialEntries?: readonly UiExtensionManifest[]): UiCatalogStore {
  let snapshot: UiCatalogSnapshot = initialEntries
    ? { status: "ready", entries: [...initialEntries], issues: [] }
    : { status: "idle", entries: [], issues: [] };
  const listeners = new Set<() => void>();
  let inflight: Promise<UiCatalogSnapshot> | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async load(options) {
      if (inflight) return inflight;
      snapshot = { ...snapshot, status: "loading" };
      emit();
      inflight = fetchUiCatalog(options)
        .then(({ entries, issues }) => {
          snapshot = { status: "ready", entries, issues };
          emit();
          return snapshot;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    setEntries(entries, issues = []) {
      snapshot = { status: "ready", entries: [...entries], issues: [...issues] };
      emit();
    },
    reset() {
      inflight = null;
      snapshot = { status: "idle", entries: [], issues: [] };
      emit();
    },
  };
}

export const defaultUiCatalogStore = createUiCatalogStore();
