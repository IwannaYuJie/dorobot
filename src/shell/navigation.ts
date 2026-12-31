import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { LocaleKey } from "@/locales";
import {
  appearanceLookEntries,
  isAppearanceLookItemId,
  isSettingsPage,
  isValidSettingsAnchor,
  mergeNavigationSettingsIndex,
  SETTINGS_INDEX,
  type SettingsContext,
  type SettingsIndexEntry,
  type SettingsPageId,
} from "@/components/settings/settings-index";
import type { UiExtensionContext, UiExtensionManifest } from "../../shared/plugin-api/ui";
import { loadUiExtensionModule, type UiModuleLoaderOptions } from "./catalog";
import { useUiCatalogLoader, useUiSlotEntry } from "./slots";

/** Declarative settings entry owned by the navigation descriptor. */
export interface NavigationSettingsContribution {
  readonly id: string;
  readonly page: SettingsPageId;
  readonly anchor?: string;
  readonly labelKey: LocaleKey;
  readonly sectionKey?: LocaleKey;
  readonly synonyms?: readonly string[];
  readonly topFor?: readonly string[];
  readonly advanced?: boolean;
}

/** Single descriptor controlling the sidebar bookmarks entry and appearance#look settings index. */
export interface NavigationDescriptor {
  readonly id: "navigation";
  readonly version: string;
  readonly sidebar: {
    readonly bookmarks: {
      readonly id: "bookmarks";
      readonly labelKey: LocaleKey;
    };
  };
  readonly settings: readonly NavigationSettingsContribution[];
}

export interface NavigationSidebarSnapshot {
  readonly active: boolean;
  readonly label: string;
  readonly rail: boolean;
}

/** Narrow shell API handed to the `navigation` sidebar slot extension. */
export interface NavigationSidebarApi {
  snapshot(): NavigationSidebarSnapshot;
  subscribe(listener: (snapshot: NavigationSidebarSnapshot) => void): () => void;
  openBookmarks(): void;
}

export interface NavigationSidebarBridge {
  readonly api: NavigationSidebarApi;
  update(snapshot: NavigationSidebarSnapshot, openBookmarks: () => void): void;
}

export interface NavigationRuntimeState {
  readonly source: "extension" | "builtin";
  readonly version: string | null;
  readonly descriptor: NavigationDescriptor;
  readonly settingsEntries: readonly SettingsIndexEntry[];
  readonly lookEntries: readonly SettingsIndexEntry[];
}

export const BUILT_IN_NAVIGATION_DESCRIPTOR: NavigationDescriptor = {
  id: "navigation",
  version: "builtin",
  sidebar: {
    bookmarks: {
      id: "bookmarks",
      labelKey: "sidebar.nav.bookmarks",
    },
  },
  settings: [
    {
      id: "light-dark",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.lightOrDark",
      topFor: ["dark mode", "night mode", "light mode"],
      synonyms: ["dark", "light", "system", "look"],
    },
    {
      id: "theme",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.title",
      synonyms: ["skin", "look", "looks", "themes"],
    },
    {
      id: "bubbles",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.userBubbles.simpleTitle",
      synonyms: ["message color", "my messages", "bubbles", "look"],
    },
  ],
};

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

/** Validates an externally loaded navigation descriptor so invalid entries or broken deep links never enter settings search. */
export function validateNavigationDescriptor(raw: unknown): NavigationDescriptor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.id !== "navigation") return null;
  if (typeof candidate.version !== "string" || candidate.version.trim().length === 0) return null;
  const sidebar = candidate.sidebar as Record<string, unknown> | undefined;
  const bookmarks = sidebar?.bookmarks as Record<string, unknown> | undefined;
  if (bookmarks?.id !== "bookmarks" || typeof bookmarks.labelKey !== "string" || !bookmarks.labelKey.trim()) {
    return null;
  }
  if (!Array.isArray(candidate.settings)) return null;
  const settings: NavigationSettingsContribution[] = [];
  const seenIds = new Set<string>();
  for (const item of candidate.settings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id.trim() || seenIds.has(row.id)) return null;
    if (typeof row.page !== "string" || !isSettingsPage(row.page)) return null;
    if (
      row.anchor !== undefined &&
      (typeof row.anchor !== "string" || !row.anchor.trim() || !isValidSettingsAnchor(row.page, row.anchor))
    ) {
      return null;
    }
    if (row.page === "appearance" && row.anchor === "look" && !isAppearanceLookItemId(row.id)) {
      return null;
    }
    if (typeof row.labelKey !== "string" || !row.labelKey.trim()) return null;
    if (row.sectionKey !== undefined && (typeof row.sectionKey !== "string" || !row.sectionKey.trim())) return null;
    if (row.synonyms !== undefined && !isStringList(row.synonyms)) return null;
    if (row.topFor !== undefined && !isStringList(row.topFor)) return null;
    if (row.advanced !== undefined && typeof row.advanced !== "boolean") return null;
    seenIds.add(row.id);
    settings.push({
      id: row.id,
      page: row.page,
      ...(row.anchor ? { anchor: row.anchor } : {}),
      labelKey: row.labelKey as LocaleKey,
      ...(row.sectionKey ? { sectionKey: row.sectionKey as LocaleKey } : {}),
      ...(row.synonyms ? { synonyms: [...row.synonyms] } : {}),
      ...(row.topFor ? { topFor: [...row.topFor] } : {}),
      ...(row.advanced !== undefined ? { advanced: row.advanced } : {}),
    });
  }
  return {
    id: "navigation",
    version: candidate.version,
    sidebar: {
      bookmarks: {
        id: "bookmarks",
        labelKey: bookmarks.labelKey as LocaleKey,
      },
    },
    settings,
  };
}

export function toSettingsIndexEntries(descriptor: NavigationDescriptor): SettingsIndexEntry[] {
  return descriptor.settings.map((entry) => ({
    id: entry.id,
    page: entry.page,
    ...(entry.anchor ? { anchor: entry.anchor } : {}),
    labelKey: entry.labelKey,
    ...(entry.sectionKey ? { sectionKey: entry.sectionKey } : {}),
    ...(entry.synonyms ? { synonyms: [...entry.synonyms] } : {}),
    ...(entry.topFor ? { topFor: [...entry.topFor] } : {}),
    ...(entry.advanced !== undefined ? { advanced: entry.advanced } : {}),
  }));
}

export function navigationSlotContext(
  ctx: Pick<SettingsContext, "advanced" | "client" | "desktop">,
): UiExtensionContext {
  return {
    mode: ctx.advanced ? "advanced" : "simple",
    surface: ctx.client ? "paired" : ctx.desktop ? "desktop" : "web",
  };
}

function sameSidebarSnapshot(a: NavigationSidebarSnapshot, b: NavigationSidebarSnapshot): boolean {
  return a.active === b.active && a.label === b.label && a.rail === b.rail;
}

export function createNavigationSidebarBridge(
  initial: NavigationSidebarSnapshot,
  openBookmarks: () => void,
): NavigationSidebarBridge {
  let current = initial;
  let onOpenBookmarks = openBookmarks;
  const listeners = new Set<(snapshot: NavigationSidebarSnapshot) => void>();

  const api: NavigationSidebarApi = {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openBookmarks() {
      onOpenBookmarks();
    },
  };

  return {
    api,
    update(next, nextOpenBookmarks) {
      onOpenBookmarks = nextOpenBookmarks;
      if (sameSidebarSnapshot(current, next)) return;
      current = next;
      for (const listener of [...listeners]) {
        try {
          listener(current);
        } catch {
          /* isolate extension listener failure */
        }
      }
    },
  };
}

type CacheRecord = { status: "ready"; descriptor: NavigationDescriptor } | { status: "error" };

const descriptorCache = new Map<string, CacheRecord>();
const inflightLoads = new Set<string>();
const cacheListeners = new Set<() => void>();
let cacheEpoch = 0;

function notifyCache(): void {
  cacheEpoch += 1;
  for (const listener of [...cacheListeners]) listener();
}

function subscribeCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

function cacheKeyFor(entry: UiExtensionManifest): string {
  return `${entry.id}@${entry.version}:${entry.entry}`;
}

export function resetNavigationDescriptorCache(): void {
  descriptorCache.clear();
  inflightLoads.clear();
  notifyCache();
}

function ensureDescriptorLoaded(entry: UiExtensionManifest, loader?: UiModuleLoaderOptions): void {
  if (typeof window === "undefined") return;
  const key = cacheKeyFor(entry);
  if (descriptorCache.has(key) || inflightLoads.has(key)) return;
  inflightLoads.add(key);
  void loadUiExtensionModule<NavigationSidebarApi>(entry, loader)
    .then((loaded) => {
      const raw = (loaded as { navigationDescriptor?: unknown }).navigationDescriptor;
      const validated = validateNavigationDescriptor(raw);
      if (validated && validated.version === entry.version) {
        descriptorCache.set(key, { status: "ready", descriptor: validated });
      } else {
        descriptorCache.set(key, { status: "error" });
      }
    })
    .catch(() => {
      descriptorCache.set(key, { status: "error" });
    })
    .finally(() => {
      inflightLoads.delete(key);
      notifyCache();
    });
}

function buildRuntimeState(
  source: "extension" | "builtin",
  descriptor: NavigationDescriptor,
): NavigationRuntimeState {
  const settingsEntries = toSettingsIndexEntries(descriptor);
  const merged = mergeNavigationSettingsIndex(SETTINGS_INDEX, settingsEntries);
  return {
    source,
    version: source === "extension" ? descriptor.version : null,
    descriptor,
    settingsEntries,
    lookEntries: appearanceLookEntries(merged),
  };
}

const BUILT_IN_RUNTIME_STATE = buildRuntimeState("builtin", BUILT_IN_NAVIGATION_DESCRIPTOR);

/**
 * Shared navigation state used by SettingsWindow search and SettingsPageBody display,
 * resolved from the same active `navigation` extension descriptor (or built-in fallback).
 */
export function useNavigationState(context?: UiExtensionContext): NavigationRuntimeState {
  const entry = useUiSlotEntry("sidebar", context, "navigation");
  const loader = useUiCatalogLoader();
  const epoch = useSyncExternalStore(subscribeCache, () => cacheEpoch, () => 0);

  useEffect(() => {
    if (!entry) return;
    ensureDescriptorLoaded(entry, loader);
  }, [entry, loader]);

  return useMemo(() => {
    if (!entry) return BUILT_IN_RUNTIME_STATE;
    const record = descriptorCache.get(cacheKeyFor(entry));
    if (record?.status === "ready") {
      return buildRuntimeState("extension", record.descriptor);
    }
    return BUILT_IN_RUNTIME_STATE;
  }, [entry, epoch]);
}
