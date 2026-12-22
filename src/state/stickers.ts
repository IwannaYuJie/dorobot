import { useEffect, useSyncExternalStore } from "react";
import {
  STICKER_EMOTION_SPECS,
  type StickerMeta,
  type StickerPack,
  type StickerRecord,
} from "../../shared/stickers";
import { api } from "./store";

export type StickerStoreSnapshot = {
  enabled: boolean;
  packs: readonly StickerPack[];
  stickers: readonly StickerRecord[];
  favoriteStickers: readonly StickerRecord[];
  recentStickers: readonly StickerRecord[];
  byId: ReadonlyMap<string, StickerRecord>;
  loaded: boolean;
  loading: boolean;
  revision: number;
  error: string | null;
  retryAt: number | null;
};

const EMOTION_LABEL_BY_SLUG = new Map<string, string>(
  STICKER_EMOTION_SPECS.map((spec) => [spec.slug, spec.label]),
);

export function deriveFavoriteStickers(stickers: readonly StickerRecord[]): StickerRecord[] {
  return stickers
    .filter((s) => Boolean(s.favorite) && !s.archivedAt)
    .sort((a, b) => (b.lastUsedAt ?? b.updatedAt ?? 0) - (a.lastUsedAt ?? a.updatedAt ?? 0));
}

export function deriveRecentStickers(stickers: readonly StickerRecord[], limit = 32): StickerRecord[] {
  return stickers
    .filter((s) => !s.archivedAt && ((s.useCount ?? 0) > 0 || (s.lastUsedAt ?? 0) > 0))
    .sort((a, b) => {
      const timeDiff = (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return (b.useCount ?? 0) - (a.useCount ?? 0);
    })
    .slice(0, limit);
}

function buildSnapshot(
  prev: StickerStoreSnapshot,
  patch: Partial<Omit<StickerStoreSnapshot, "favoriteStickers" | "recentStickers" | "byId" | "revision">>,
): StickerStoreSnapshot {
  const stickers = patch.stickers ?? prev.stickers;
  const byId = new Map<string, StickerRecord>();
  for (const s of stickers) byId.set(s.id, s);
  return {
    enabled: patch.enabled ?? prev.enabled,
    packs: patch.packs ?? prev.packs,
    stickers,
    favoriteStickers: deriveFavoriteStickers(stickers),
    recentStickers: deriveRecentStickers(stickers),
    byId,
    loaded: patch.loaded ?? prev.loaded,
    loading: patch.loading ?? prev.loading,
    revision: prev.revision + 1,
    error: patch.error !== undefined ? patch.error : prev.error,
    retryAt: patch.retryAt !== undefined ? patch.retryAt : prev.retryAt,
  };
}

let snapshot: StickerStoreSnapshot = {
  enabled: true,
  packs: [],
  stickers: [],
  favoriteStickers: [],
  recentStickers: [],
  byId: new Map(),
  loaded: false,
  loading: false,
  revision: 0,
  error: null,
  retryAt: null,
};

const listeners = new Set<() => void>();
let inflightLoad: Promise<void> | null = null;
let queuedLoad: Promise<void> | null = null;
let reloadQueued = false;
let failureStreak = 0;

function notify() {
  for (const listener of listeners) listener();
}

function patchLocalSticker(id: string, updater: (cur: StickerRecord) => StickerRecord): StickerRecord | null {
  const existing = snapshot.byId.get(id);
  if (!existing) return null;
  const updated = updater(existing);
  const nextStickers = snapshot.stickers.map((s) => (s.id === id ? updated : s));
  snapshot = buildSnapshot(snapshot, { stickers: nextStickers });
  notify();
  return updated;
}

function upsertLocalSticker(record: StickerRecord): void {
  const exists = snapshot.byId.has(record.id);
  const nextStickers = exists
    ? snapshot.stickers.map((s) => (s.id === record.id ? record : s))
    : [record, ...snapshot.stickers];
  snapshot = buildSnapshot(snapshot, { stickers: nextStickers, loaded: true });
  notify();
}

/** Test / state reset helper */
export function resetStickersStoreForTest(): void {
  snapshot = {
    enabled: true,
    packs: [],
    stickers: [],
    favoriteStickers: [],
    recentStickers: [],
    byId: new Map(),
    loaded: false,
    loading: false,
    revision: 0,
    error: null,
    retryAt: null,
  };
  inflightLoad = null;
  queuedLoad = null;
  reloadQueued = false;
  failureStreak = 0;
  notify();
}

export async function loadStickers(force = false): Promise<void> {
  if (inflightLoad) {
    if (force) {
      reloadQueued = true;
      if (!queuedLoad) queuedLoad = inflightLoad.then(() => loadStickers(false));
      return queuedLoad;
    }
    return inflightLoad;
  }
  if (!snapshot.loaded) {
    snapshot = { ...snapshot, loading: true, error: null, revision: snapshot.revision + 1 };
    notify();
  }

  inflightLoad = api<{
    ok?: boolean;
    enabled?: boolean;
    packs?: StickerPack[];
    stickers?: StickerRecord[];
  }>("/api/stickers")
    .then((res) => {
      failureStreak = 0;
      const stickers = res.stickers ?? [];
      snapshot = buildSnapshot(snapshot, {
        enabled: res.enabled !== false,
        packs: res.packs ?? [],
        stickers,
        loaded: true,
        loading: false,
        error: null,
        retryAt: null,
      });
      notify();
    })
    .catch((err) => {
      failureStreak += 1;
      const delayMs = Math.min(30_000, 1_000 * (2 ** Math.min(failureStreak - 1, 5)));
      snapshot = {
        ...snapshot,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        retryAt: Date.now() + delayMs,
        revision: snapshot.revision + 1,
      };
      notify();
    })
    .finally(() => {
      inflightLoad = null;
      if (reloadQueued) {
        reloadQueued = false;
        if (!queuedLoad) void loadStickers(false);
      }
      queuedLoad = null;
    });
  return inflightLoad;
}

export function handleStickersFrame(frame: { kind?: string }): void {
  if (frame.kind === "stickers.updated") {
    void loadStickers(true);
  }
}

export async function createStickerPackApi(name: string, description = ""): Promise<StickerPack> {
  const res = await api<{ pack: StickerPack }>("/api/stickers/packs", {
    method: "POST",
    body: JSON.stringify({ name, description }),
  });
  await loadStickers(true);
  return res.pack;
}

export async function updateStickerPackApi(packId: string, patch: { name?: string; description?: string }): Promise<StickerPack> {
  const res = await api<{ pack: StickerPack }>(`/api/stickers/packs/${encodeURIComponent(packId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  await loadStickers(true);
  return res.pack;
}

export async function deleteStickerPackApi(packId: string): Promise<void> {
  await api(`/api/stickers/packs/${encodeURIComponent(packId)}`, { method: "DELETE" });
  await loadStickers(true);
}

export async function uploadStickersApi(
  packId: string,
  files: Array<{ filename: string; dataBase64: string; keywords?: string }>,
): Promise<{ imported: StickerRecord[]; duplicates: number; errors: string[] }> {
  const res = await api<{ imported: StickerRecord[]; duplicates: number; errors: string[] }>("/api/stickers/upload", {
    method: "POST",
    body: JSON.stringify({ packId, files }),
  });
  await loadStickers(true);
  return res;
}

export async function importStickersZipApi(
  packId: string,
  dataBase64: string,
): Promise<{ imported: StickerRecord[]; duplicates: number; skipped: number; errors: string[] }> {
  const res = await api<{ imported: StickerRecord[]; duplicates: number; skipped: number; errors: string[] }>("/api/stickers/import-zip", {
    method: "POST",
    body: JSON.stringify({ packId, dataBase64 }),
  });
  await loadStickers(true);
  return res;
}

export async function importStickersUrlsApi(
  packId: string,
  urls: string[],
): Promise<{ imported: StickerRecord[]; duplicates: number; errors: string[] }> {
  const res = await api<{ imported: StickerRecord[]; duplicates: number; errors: string[] }>("/api/stickers/import-urls", {
    method: "POST",
    body: JSON.stringify({ packId, urls }),
  });
  await loadStickers(true);
  return res;
}

export async function importPresetStickersApi(): Promise<{ pack: StickerPack; stickers: StickerRecord[]; imported: number }> {
  const res = await api<{ pack: StickerPack; stickers: StickerRecord[]; imported: number }>("/api/stickers/import-preset", {
    method: "POST",
    body: "{}",
  });
  await loadStickers(true);
  return res;
}

export async function toggleStickerFavoriteApi(id: string, favorite?: boolean): Promise<StickerRecord> {
  const prev = snapshot.byId.get(id);
  const nextFavorite = favorite ?? !prev?.favorite;
  if (prev) {
    patchLocalSticker(id, (cur) => ({ ...cur, favorite: nextFavorite, updatedAt: Date.now() }));
  }
  try {
    const res = await api<{ ok?: boolean; sticker?: StickerRecord }>(`/api/stickers/${encodeURIComponent(id)}/favorite`, {
      method: "POST",
      body: JSON.stringify(favorite === undefined ? { favorite: nextFavorite } : { favorite }),
    });
    if (res?.sticker) {
      upsertLocalSticker(res.sticker);
      return res.sticker;
    }
    await loadStickers(true);
    return snapshot.byId.get(id) ?? (prev ? { ...prev, favorite: nextFavorite } : ({ id, favorite: nextFavorite } as StickerRecord));
  } catch (err) {
    if (prev) {
      upsertLocalSticker(prev);
    }
    throw err;
  }
}

export function markStickerUsedLocally(id: string, now = Date.now()): void {
  if (!snapshot.byId.has(id)) return;
  patchLocalSticker(id, (cur) => ({
    ...cur,
    useCount: (cur.useCount ?? 0) + 1,
    lastUsedAt: now,
  }));
}

export async function recordStickerUsageApi(id: string): Promise<StickerRecord | undefined> {
  const prev = snapshot.byId.get(id);
  if (prev) {
    markStickerUsedLocally(id);
  }
  try {
    const res = await api<{ ok?: boolean; sticker?: StickerRecord }>(`/api/stickers/${encodeURIComponent(id)}/use`, {
      method: "POST",
      body: "{}",
    });
    if (res?.sticker) {
      upsertLocalSticker(res.sticker);
      return res.sticker;
    }
    return snapshot.byId.get(id);
  } catch {
    // Non-fatal: keep optimistic recents in UI, or ignore transient network error
    return prev;
  }
}

export async function stealStickerApi(
  payload:
    | { stickerId: string }
    | { url: string; filename?: string; packId?: string; keywords?: string },
): Promise<{ sticker: StickerRecord; duplicate?: boolean }> {
  const prev = "stickerId" in payload ? snapshot.byId.get(payload.stickerId) : undefined;
  if (prev && !prev.favorite) {
    patchLocalSticker(prev.id, (cur) => ({ ...cur, favorite: true, updatedAt: Date.now() }));
  }
  try {
    const res = await api<{ ok?: boolean; sticker: StickerRecord; duplicate?: boolean }>("/api/stickers/from-chat", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res?.sticker) {
      upsertLocalSticker(res.sticker);
    }
    void loadStickers(true);
    return res;
  } catch (err) {
    if (prev) {
      upsertLocalSticker(prev);
    }
    throw err;
  }
}

export async function saveChatImageToStickersApi(payload: {
  url: string;
  filename?: string;
  packId?: string;
  keywords?: string;
}): Promise<{ sticker: StickerRecord; duplicate: boolean }> {
  const res = await stealStickerApi(payload);
  return { sticker: res.sticker, duplicate: Boolean(res.duplicate) };
}

export async function updateStickerApi(
  id: string,
  patch: { keywords?: string; meta?: StickerMeta; favorite?: boolean; packId?: string },
): Promise<StickerRecord> {
  const prev = snapshot.byId.get(id);
  if (prev) {
    patchLocalSticker(id, (cur) => ({
      ...cur,
      ...(patch.keywords !== undefined ? { keywords: patch.keywords } : {}),
      ...(patch.meta !== undefined ? { meta: patch.meta } : {}),
      ...(patch.favorite !== undefined ? { favorite: patch.favorite } : {}),
      ...(patch.packId !== undefined ? { packId: patch.packId } : {}),
      updatedAt: Date.now(),
    }));
  }
  try {
    const res = await api<{ sticker: StickerRecord }>(`/api/stickers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    if (res?.sticker) {
      upsertLocalSticker(res.sticker);
      return res.sticker;
    }
    await loadStickers(true);
    return snapshot.byId.get(id) ?? prev!;
  } catch (err) {
    if (prev) upsertLocalSticker(prev);
    throw err;
  }
}

export async function updateStickerKeywordsApi(id: string, keywords: string): Promise<StickerRecord> {
  return updateStickerApi(id, { keywords });
}

export async function deleteStickerApi(id: string): Promise<void> {
  await api(`/api/stickers/${encodeURIComponent(id)}`, { method: "DELETE" });
  await loadStickers(true);
}

export async function autoTagStickersApi(payload: { packId?: string; ids?: string[] }): Promise<{ updated: StickerRecord[]; failed: Array<{ id: string; error: string }> }> {
  const res = await api<{ updated: StickerRecord[]; failed: Array<{ id: string; error: string }> }>("/api/stickers/auto-tag", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  await loadStickers(true);
  return res;
}

function buildSearchEntry(s: StickerRecord) {
  return {
    id: s.id, filename: s.filename, keywords: s.keywords, label: s.meta?.label,
    slug: s.meta?.slug, caption: s.meta?.caption,
    phrases: s.meta?.phrases?.slice(), tones: s.meta?.tones?.slice(),
    tokens: stickerKeywordTokens(s), hay: stickerSearchHaystack(s),
  };
}

const searchIndex = new WeakMap<StickerRecord, ReturnType<typeof buildSearchEntry>>();

function sameTerms(previous?: string[], current?: string[]) {
  return previous?.length === current?.length && !previous?.some((term, i) => term !== current?.[i]);
}

function searchEntry(s: StickerRecord) {
  const entry = searchIndex.get(s);
  const m = s.meta;
  if (entry && entry.id === s.id && entry.filename === s.filename && entry.keywords === s.keywords &&
      entry.label === m?.label && entry.slug === m?.slug && entry.caption === m?.caption &&
      sameTerms(entry.phrases, m?.phrases) && sameTerms(entry.tones, m?.tones)) return entry;
  const fresh = buildSearchEntry(s);
  searchIndex.set(s, fresh);
  return fresh;
}

function stickerSearchHaystack(s: StickerRecord): string {
  const meta = s.meta;
  const slugLabel = meta?.slug ? EMOTION_LABEL_BY_SLUG.get(meta.slug) ?? "" : "";
  return [
    s.keywords,
    meta?.label,
    meta?.slug,
    slugLabel,
    ...(meta?.phrases ?? []),
    ...(meta?.tones ?? []),
    meta?.caption,
    s.filename,
    s.id,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();
}

export function filterStickersByQuery(query: string, stickers: readonly StickerRecord[]): StickerRecord[] {
  const active = stickers.filter((s) => !s.archivedAt);
  const q = query.trim().toLowerCase();
  if (!q) return active;
  const tokens = q.split(/\s+/).filter(Boolean);
  return active.filter((s) => {
    const { hay } = searchEntry(s);
    return tokens.every((tok) => hay.includes(tok));
  });
}

function stickerKeywordTokens(s: StickerRecord): string[] {
  const raw = [
    s.keywords,
    s.meta?.label,
    s.meta?.slug,
    s.meta?.slug ? EMOTION_LABEL_BY_SLUG.get(s.meta.slug) : undefined,
    ...(s.meta?.phrases ?? []),
    ...(s.meta?.tones ?? []),
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
  return raw
    .toLowerCase()
    .split(/[\s,，、;；/|]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function matchStickerSuggestions(
  query: string,
  stickers: readonly StickerRecord[],
  limit = 6,
): StickerRecord[] {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 12 || trimmed.startsWith("/") || trimmed.startsWith("@")) {
    return [];
  }
  const q = trimmed.toLowerCase();
  const scored: Array<{ sticker: StickerRecord; score: number }> = [];

  for (const s of stickers) {
    if (s.archivedAt) continue;
    const { tokens, hay } = searchEntry(s);
    let score = 0;

    if (tokens.some((tok) => tok === q)) {
      score = 120;
    } else if (tokens.some((tok) => tok.startsWith(q))) {
      score = 80;
    } else if (q.length >= 2 || [...q].some((ch) => (ch.codePointAt(0) ?? 0) > 127)) {
      if (hay.includes(q)) score = 45;
    }

    if (score <= 0) continue;
    if (s.favorite) score += 12;
    score += Math.min(15, s.useCount ?? 0);
    scored.push({ sticker: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.sticker.lastUsedAt ?? 0) - (a.sticker.lastUsedAt ?? 0);
  });

  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.sticker);
}

export function stickerPrimaryLabel(s: StickerRecord): string {
  if (s.meta?.label?.trim()) return s.meta.label.trim();
  const firstKw = s.keywords.trim().split(/[\s,，、]+/).find(Boolean);
  return firstKw || s.filename || s.id;
}

// Lightweight global sticker toast channel
let activeToast: { id: number; text: string } | null = null;
let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const toastListeners = new Set<() => void>();

export function showStickerToast(text: string): void {
  const clean = text.trim();
  if (!clean) return;
  toastSeq += 1;
  activeToast = { id: toastSeq, text: clean };
  for (const fn of toastListeners) fn();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    activeToast = null;
    for (const fn of toastListeners) fn();
  }, 2200);
}

export function useStickerToast(): { id: number; text: string } | null {
  return useSyncExternalStore(
    (cb) => {
      toastListeners.add(cb);
      return () => toastListeners.delete(cb);
    },
    () => activeToast,
    () => null,
  );
}

// Lightweight singleton context menu coordination so only one sticker menu opens at a time
type StickerMenuRequest = {
  sticker: StickerRecord;
  x: number;
  y: number;
  onSendSticker?: (sticker: StickerRecord) => void;
  onOpenLightbox?: (sticker: StickerRecord) => void;
};
let activeMenuRequest: StickerMenuRequest | null = null;
const menuListeners = new Set<() => void>();

export function openGlobalStickerContextMenu(req: StickerMenuRequest): void {
  activeMenuRequest = req;
  for (const fn of menuListeners) fn();
}

export function closeGlobalStickerContextMenu(): void {
  if (!activeMenuRequest) return;
  activeMenuRequest = null;
  for (const fn of menuListeners) fn();
}

export function useGlobalStickerContextMenu(): StickerMenuRequest | null {
  return useSyncExternalStore(
    (cb) => {
      menuListeners.add(cb);
      return () => menuListeners.delete(cb);
    },
    () => activeMenuRequest,
    () => null,
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function ensureStickersLoaded(): void {
  if (!snapshot.loaded && !snapshot.loading && (!snapshot.retryAt || Date.now() >= snapshot.retryAt)) {
    void loadStickers();
  }
}

export function useStickers(): StickerStoreSnapshot {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  useEffect(() => {
    if (!snap.loaded && !snap.loading && (!snap.retryAt || Date.now() >= snap.retryAt)) {
      void loadStickers();
    }
  }, [snap.loaded, snap.loading, snap.retryAt]);
  return snap;
}

export function useFavoriteStickers(): readonly StickerRecord[] {
  return useStickers().favoriteStickers;
}

export function useRecentStickers(): readonly StickerRecord[] {
  return useStickers().recentStickers;
}

export function useStickersEnabled(): boolean {
  const enabled = useSyncExternalStore(subscribe, () => snapshot.enabled, () => snapshot.enabled);
  useEffect(() => {
    ensureStickersLoaded();
  }, []);
  return enabled;
}

export function useStickersLoaded(): boolean {
  return useSyncExternalStore(subscribe, () => snapshot.loaded, () => snapshot.loaded);
}

export function useStickerById(id: string): StickerRecord | undefined {
  const sticker = useSyncExternalStore(
    subscribe,
    () => snapshot.byId.get(id),
    () => snapshot.byId.get(id),
  );
  useEffect(() => {
    ensureStickersLoaded();
  }, []);
  return sticker;
}
