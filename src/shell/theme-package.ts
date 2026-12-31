import { useMemo, useSyncExternalStore } from "react";
import type { UiExtensionContext, UiExtensionManifest } from "../../shared/plugin-api/ui";
import { removeLoads } from "@/lib/theme/theme-css";
import { defaultUiCatalogStore, isCssMime, selectUiExtensions } from "./catalog";
import { useUiCatalog } from "./slots";

const STORAGE_KEY = "omb-look-package";
const STYLE_ATTR = "data-doro-theme-package";

export interface ThemePackageState {
  readonly selectedId: string | null;
  readonly appliedId: string | null;
  readonly appliedVersion: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}

let selectedId: string | null = null;
let appliedId: string | null = null;
let appliedVersion: string | null = null;
let loading = false;
let error: string | null = null;
let safeSuspended = false;
let styleEl: HTMLStyleElement | null = null;
let started = false;
let epoch = 0;

let snapshot: ThemePackageState = {
  selectedId: null,
  appliedId: null,
  appliedVersion: null,
  loading: false,
  error: null,
};

const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function readStoredId(): string | null {
  try {
    const raw = storage()?.getItem(STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredId(id: string | null): void {
  try {
    if (id) storage()?.setItem(STORAGE_KEY, id);
    else storage()?.removeItem(STORAGE_KEY);
  } catch {
    /* ignore storage unavailable */
  }
}

function emit(): void {
  snapshot = {
    selectedId,
    appliedId,
    appliedVersion,
    loading,
    error,
  };
  for (const listener of [...listeners]) listener();
}

function detachStyleNode(): void {
  if (styleEl) {
    styleEl.remove();
    styleEl = null;
  }
  if (typeof document !== "undefined") {
    for (const node of Array.from(document.querySelectorAll(`style[${STYLE_ATTR}]`))) {
      node.remove();
    }
    delete document.documentElement.dataset.lookPackage;
  }
  appliedId = null;
  appliedVersion = null;
}

function sanitizePackageCss(css: string): string {
  if (!css.trim()) {
    throw new Error("empty theme package stylesheet");
  }
  if (typeof CSSStyleSheet === "undefined") {
    throw new Error("CSSStyleSheet unavailable");
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  removeLoads(sheet);
  const rules = Array.from(sheet.cssRules, (rule) => rule.cssText).filter((text) => text.trim().length > 0);
  if (rules.length === 0) {
    throw new Error("theme package stylesheet contains no valid rules");
  }
  return rules.join("\n");
}

function isThemePackageManifest(entry: UiExtensionManifest): boolean {
  return entry.slot === "settings" && Array.isArray(entry.styles) && entry.styles.length > 0;
}

export function listThemePackages(
  entries: readonly UiExtensionManifest[],
  context?: UiExtensionContext,
): UiExtensionManifest[] {
  return selectUiExtensions(entries, "settings", context).filter(isThemePackageManifest);
}

async function applyManifest(
  entry: UiExtensionManifest,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const runEpoch = ++epoch;
  if (typeof document === "undefined" || typeof fetchImpl !== "function") {
    return false;
  }
  loading = true;
  error = null;
  emit();

  try {
    const parts: string[] = [];
    for (const href of entry.styles ?? []) {
      const response = await fetchImpl(href, { cache: "no-cache" });
      if (!response.ok) {
        throw new Error(`theme package HTTP ${response.status}: ${href}`);
      }
      const contentType = response.headers.get("content-type");
      if (!isCssMime(contentType)) {
        throw new Error(`theme package MIME mismatch: ${contentType ?? "none"}`);
      }
      const rawCss = await response.text();
      parts.push(sanitizePackageCss(rawCss));
    }
    if (runEpoch !== epoch || safeSuspended || selectedId !== entry.id) {
      return false;
    }
    detachStyleNode();
    const el = document.createElement("style");
    el.setAttribute(STYLE_ATTR, `${entry.id}@${entry.version}`);
    el.textContent = parts.join("\n");
    document.head.append(el);
    styleEl = el;
    document.documentElement.dataset.lookPackage = entry.id;
    appliedId = entry.id;
    appliedVersion = entry.version;
    loading = false;
    error = null;
    emit();
    return true;
  } catch (cause) {
    if (runEpoch !== epoch) return false;
    detachStyleNode();
    loading = false;
    error = cause instanceof Error ? cause.message : String(cause);
    emit();
    return false;
  }
}

/** Synchronizes the mounted look-package style node with the current catalog and `?safe-look` flag. */
export function syncThemePackageRuntime(options: { safe?: boolean; fetchImpl?: typeof fetch } = {}): void {
  if (options.safe !== undefined) safeSuspended = options.safe;
  const desired = selectedId ?? readStoredId();
  selectedId = desired;

  if (safeSuspended || !desired) {
    epoch += 1;
    loading = false;
    if (!desired) error = null;
    detachStyleNode();
    emit();
    return;
  }

  const catalog = defaultUiCatalogStore.getSnapshot();
  if (catalog.status !== "ready") return;

  const entry = listThemePackages(catalog.entries).find((item) => item.id === desired);
  if (!entry) {
    epoch += 1;
    loading = false;
    error = null;
    detachStyleNode();
    emit();
    return;
  }

  if (appliedId === entry.id && appliedVersion === entry.version && styleEl?.isConnected) {
    return;
  }

  void applyManifest(entry, { fetchImpl: options.fetchImpl });
}

/** Applies or turns off an installed look package immediately with no reload or confirmation dialog. */
export async function selectThemePackage(
  id: string | null,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  selectedId = id;
  writeStoredId(id);
  if (!id || safeSuspended) {
    epoch += 1;
    loading = false;
    error = null;
    detachStyleNode();
    emit();
    return true;
  }

  const catalog = defaultUiCatalogStore.getSnapshot();
  const entry = listThemePackages(catalog.entries).find((item) => item.id === id);
  if (!entry) {
    epoch += 1;
    loading = false;
    detachStyleNode();
    error = `theme package unavailable: ${id}`;
    emit();
    return false;
  }
  return applyManifest(entry, options);
}

/** Clears the saved look-package choice and removes its stylesheet node immediately. */
export function clearActiveThemePackage(): void {
  selectedId = null;
  writeStoredId(null);
  epoch += 1;
  loading = false;
  error = null;
  detachStyleNode();
  emit();
}

/** Starts one-time catalog sync so saved look packages re-apply on reload and clean up when uninstalled. */
export function startThemePackageRuntime(): void {
  selectedId = readStoredId();
  if (!started) {
    started = true;
    defaultUiCatalogStore.subscribe(() => {
      syncThemePackageRuntime();
    });
  }
  syncThemePackageRuntime();
}

export function activeThemePackageState(): ThemePackageState {
  return snapshot;
}

export function subscribeThemePackage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useThemePackages(context?: UiExtensionContext): {
  packages: readonly UiExtensionManifest[];
  state: ThemePackageState;
} {
  const catalog = useUiCatalog();
  const state = useSyncExternalStore(subscribeThemePackage, activeThemePackageState, activeThemePackageState);
  const packages = useMemo(
    () => listThemePackages(catalog.entries, context),
    [catalog.entries, context?.mode, context?.surface, context?.role],
  );
  return { packages, state };
}

export function resetThemePackageForTest(): void {
  epoch += 1;
  selectedId = null;
  safeSuspended = false;
  loading = false;
  error = null;
  detachStyleNode();
  emit();
}
