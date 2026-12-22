import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  BOOKMARK_MAX_THUMB,
  type BookmarkBotCount,
  type BookmarkColor,
  type BookmarkListResponse,
  type BookmarkRecord,
  type BookmarkTagCount,
  type BookmarkTargetKind,
} from "../../shared/bookmarks";
import { api } from "./store";

export interface CreateBookmarkPayload {
  threadId: string;
  botId: string;
  isGroup: boolean;
  messageId?: string | null;
  detached?: boolean;
  targetKind: BookmarkTargetKind;
  color?: BookmarkColor;
  quoteExact?: string | null;
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
  offsetStart?: number | null;
  offsetEnd?: number | null;
  linkUrl?: string | null;
  linkTitle?: string | null;
  mediaRef?: string | null;
  mediaThumb?: string | null;
  note?: string;
  tags?: string[];
}

export interface UpdateBookmarkPayload {
  note?: string;
  color?: BookmarkColor;
  tags?: string[];
}

export interface GlobalBookmarkQuery {
  kind?: BookmarkTargetKind | "all";
  color?: BookmarkColor | "all";
  botId?: string;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

const EMPTY_LIST: readonly BookmarkRecord[] = Object.freeze([]);

type StoreSnapshot = {
  byId: Map<string, BookmarkRecord>;
  byThread: Map<string, readonly BookmarkRecord[]>;
  loadedThreads: Set<string>;
  loadingThreads: Set<string>;
  revision: number;
  mutationRevision: number;
};

let snapshot: StoreSnapshot = {
  byId: new Map(),
  byThread: new Map(),
  loadedThreads: new Set(),
  loadingThreads: new Set(),
  revision: 0,
  mutationRevision: 0,
};

const listeners = new Set<() => void>();
const inflightThreadLoads = new Map<string, Promise<void>>();
const dirtyThreads = new Set<string>();
const inflightThreadMutations = new Map<string, { deleted: Set<string>; upserts: Map<string, BookmarkRecord> }>();
const threadEpochs = new Map<string, number>();
const threadMutationSeqs = new Map<string, number>();
let globalEpoch = 0;

function getThreadEpoch(threadId: string): number {
  return (threadEpochs.get(threadId) ?? 0) + globalEpoch;
}

function bumpThreadMutationSeq(threadId: string): void {
  threadMutationSeqs.set(threadId, (threadMutationSeqs.get(threadId) ?? 0) + 1);
}

function updateByThreadFor(
  prevByThread: Map<string, readonly BookmarkRecord[]>,
  nextById: Map<string, BookmarkRecord>,
  touchedThreads?: Iterable<string>,
): Map<string, readonly BookmarkRecord[]> {
  if (!touchedThreads) {
    const grouped = new Map<string, BookmarkRecord[]>();
    for (const bm of nextById.values()) {
      let arr = grouped.get(bm.threadId);
      if (!arr) {
        arr = [];
        grouped.set(bm.threadId, arr);
      }
      arr.push(bm);
    }
    const out = new Map<string, readonly BookmarkRecord[]>();
    for (const [tid, arr] of grouped) {
      arr.sort((a, b) => b.createdAt - a.createdAt);
      out.set(tid, arr);
    }
    return out;
  }

  const touched = new Set(touchedThreads);
  if (touched.size === 0) return prevByThread;
  const out = new Map(prevByThread);
  for (const tid of touched) {
    const arr: BookmarkRecord[] = [];
    for (const bm of nextById.values()) {
      if (bm.threadId === tid) arr.push(bm);
    }
    if (arr.length === 0) out.delete(tid);
    else {
      arr.sort((a, b) => b.createdAt - a.createdAt);
      out.set(tid, arr);
    }
  }
  return out;
}

function commit(
  mutator: (draft: {
    byId: Map<string, BookmarkRecord>;
    loadedThreads: Set<string>;
    loadingThreads: Set<string>;
  }) => void,
  options?: { bumpMutation?: boolean; touchedThreads?: Iterable<string> },
) {
  const nextById = new Map(snapshot.byId);
  const nextLoaded = new Set(snapshot.loadedThreads);
  const nextLoading = new Set(snapshot.loadingThreads);
  mutator({ byId: nextById, loadedThreads: nextLoaded, loadingThreads: nextLoading });
  const nextByThread = updateByThreadFor(snapshot.byThread, nextById, options?.touchedThreads);
  const bumpMutation = options?.bumpMutation !== false;
  snapshot = {
    byId: nextById,
    byThread: nextByThread,
    loadedThreads: nextLoaded,
    loadingThreads: nextLoading,
    revision: snapshot.revision + 1,
    mutationRevision: bumpMutation ? snapshot.mutationRevision + 1 : snapshot.mutationRevision,
  };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return snapshot;
}

export function resetBookmarksLoadedCache(): void {
  globalEpoch += 1;
  inflightThreadLoads.clear();
  if (snapshot.loadedThreads.size === 0 && snapshot.loadingThreads.size === 0) return;
  commit(
    ({ loadedThreads, loadingThreads }) => {
      loadedThreads.clear();
      loadingThreads.clear();
    },
    { bumpMutation: false, touchedThreads: [] },
  );
}

export function upsertBookmarkLocal(bookmark: BookmarkRecord) {
  const prevThread = snapshot.byId.get(bookmark.id)?.threadId;
  bumpThreadMutationSeq(bookmark.threadId);
  const inflight = inflightThreadMutations.get(bookmark.threadId);
  if (inflight) {
    inflight.deleted.delete(bookmark.id);
    inflight.upserts.set(bookmark.id, bookmark);
  }
  if (prevThread && prevThread !== bookmark.threadId) {
    bumpThreadMutationSeq(prevThread);
    inflightThreadMutations.get(prevThread)?.deleted.add(bookmark.id);
  }
  const touched = prevThread && prevThread !== bookmark.threadId ? [prevThread, bookmark.threadId] : [bookmark.threadId];
  commit(
    ({ byId }) => {
      byId.set(bookmark.id, bookmark);
    },
    { bumpMutation: true, touchedThreads: touched },
  );
}

export function removeBookmarkLocal(id: string) {
  const existing = snapshot.byId.get(id);
  if (!existing) return;
  bumpThreadMutationSeq(existing.threadId);
  const inflight = inflightThreadMutations.get(existing.threadId);
  if (inflight) {
    inflight.upserts.delete(id);
    inflight.deleted.add(id);
  }
  commit(
    ({ byId }) => {
      byId.delete(id);
    },
    { bumpMutation: true, touchedThreads: [existing.threadId] },
  );
}

export async function refreshThreadBookmarks(threadId: string): Promise<void> {
  if (!threadId) return;
  const pending = inflightThreadLoads.get(threadId);
  if (pending) return pending;

  const startEpoch = getThreadEpoch(threadId);
  const startMutationSeq = threadMutationSeqs.get(threadId) ?? 0;
  const mutTracker = { deleted: new Set<string>(), upserts: new Map<string, BookmarkRecord>() };
  inflightThreadMutations.set(threadId, mutTracker);

  const task = (async () => {
    commit(
      ({ loadingThreads }) => {
        loadingThreads.add(threadId);
      },
      { bumpMutation: false, touchedThreads: [] },
    );
    try {
      const res = await api<{ ok?: boolean; items?: BookmarkRecord[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/bookmarks`,
      );
      const items = Array.isArray(res?.items) ? res.items : [];
      if (getThreadEpoch(threadId) !== startEpoch) {
        dirtyThreads.add(threadId);
        commit(
          ({ loadingThreads }) => {
            loadingThreads.delete(threadId);
          },
          { bumpMutation: false, touchedThreads: [] },
        );
        return;
      }
      const mutatedMidFlight = (threadMutationSeqs.get(threadId) ?? 0) !== startMutationSeq;
      commit(
        ({ byId, loadedThreads, loadingThreads }) => {
          for (const [id, bm] of byId) {
            if (bm.threadId === threadId && !mutTracker.upserts.has(id)) byId.delete(id);
          }
          for (const bm of items) {
            if (mutTracker.deleted.has(bm.id)) continue;
            const localBm = mutTracker.upserts.get(bm.id);
            if (localBm && localBm.updatedAt >= bm.updatedAt) continue;
            byId.set(bm.id, bm);
          }
          if (mutatedMidFlight) {
            for (const bm of mutTracker.upserts.values()) {
              byId.set(bm.id, bm);
            }
          }
          loadedThreads.add(threadId);
          loadingThreads.delete(threadId);
        },
        { bumpMutation: false, touchedThreads: [threadId] },
      );
    } catch {
      commit(
        ({ loadingThreads }) => {
          loadingThreads.delete(threadId);
        },
        { bumpMutation: false, touchedThreads: [] },
      );
    } finally {
      if (inflightThreadMutations.get(threadId) === mutTracker) {
        inflightThreadMutations.delete(threadId);
      }
      inflightThreadLoads.delete(threadId);
      if (dirtyThreads.delete(threadId)) {
        void refreshThreadBookmarks(threadId);
      }
    }
  })();
  inflightThreadLoads.set(threadId, task);
  return task;
}

export function ensureThreadBookmarks(threadId: string | undefined): void {
  if (!threadId) return;
  if (snapshot.loadedThreads.has(threadId) || inflightThreadLoads.has(threadId)) return;
  void refreshThreadBookmarks(threadId);
}

export function useThreadBookmarks(threadId: string | undefined): {
  items: readonly BookmarkRecord[];
  loading: boolean;
} {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (threadId) ensureThreadBookmarks(threadId);
  }, [threadId]);
  if (!threadId) return { items: EMPTY_LIST, loading: false };
  return {
    items: snap.byThread.get(threadId) ?? EMPTY_LIST,
    loading: snap.loadingThreads.has(threadId) && !snap.loadedThreads.has(threadId),
  };
}

export function useMessageBookmarks(
  threadId: string | undefined,
  messageId: string | undefined,
): readonly BookmarkRecord[] {
  const { items } = useThreadBookmarks(threadId);
  return useMemo(() => {
    if (!threadId || !messageId || items.length === 0) return EMPTY_LIST;
    const filtered = items.filter((bm) => bm.messageId === messageId);
    return filtered.length ? filtered : EMPTY_LIST;
  }, [items, threadId, messageId]);
}

export function useBookmarksRevision(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).revision;
}

export function useBookmarksMutationRevision(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).mutationRevision;
}

export function handleBookmarkFrame(frame: { kind: string; [key: string]: unknown }): boolean {
  switch (frame.kind) {
    case "bookmark.created":
    case "bookmark.updated": {
      const bm = frame.bookmark as BookmarkRecord | undefined;
      if (bm && typeof bm.id === "string") upsertBookmarkLocal(bm);
      return true;
    }
    case "bookmark.deleted": {
      if (typeof frame.id === "string") removeBookmarkLocal(frame.id);
      return true;
    }
    case "bookmarks.synced": {
      if (typeof frame.threadId === "string") {
        threadEpochs.set(frame.threadId, (threadEpochs.get(frame.threadId) ?? 0) + 1);
        if (inflightThreadLoads.has(frame.threadId)) {
          dirtyThreads.add(frame.threadId);
        } else if (snapshot.loadedThreads.has(frame.threadId)) {
          void refreshThreadBookmarks(frame.threadId);
        } else {
          commit(() => {}, { bumpMutation: true, touchedThreads: [] });
        }
      }
      return true;
    }
    default:
      return false;
  }
}

export async function createBookmarkApi(payload: CreateBookmarkPayload): Promise<BookmarkRecord> {
  const res = await api<{ ok?: boolean; bookmark: BookmarkRecord }>("/api/bookmarks", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  upsertBookmarkLocal(res.bookmark);
  return res.bookmark;
}

export async function updateBookmarkApi(id: string, patch: UpdateBookmarkPayload): Promise<BookmarkRecord> {
  const res = await api<{ ok?: boolean; bookmark: BookmarkRecord }>(`/api/bookmarks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  upsertBookmarkLocal(res.bookmark);
  return res.bookmark;
}

export async function deleteBookmarkApi(id: string): Promise<void> {
  await api(`/api/bookmarks/${encodeURIComponent(id)}`, { method: "DELETE" });
  removeBookmarkLocal(id);
}

export async function fetchGlobalBookmarks(query: GlobalBookmarkQuery = {}): Promise<BookmarkListResponse> {
  const params = new URLSearchParams();
  if (query.kind && query.kind !== "all") params.set("kind", query.kind);
  if (query.color && query.color !== "all") params.set("color", query.color);
  if (query.botId) params.set("botId", query.botId);
  if (query.tag) params.set("tag", query.tag);
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.limit) params.set("limit", String(query.limit));
  if (query.offset) params.set("offset", String(query.offset));
  const qs = params.toString();
  const res = await api<BookmarkListResponse & { ok?: boolean }>(`/api/bookmarks${qs ? `?${qs}` : ""}`);
  if (Array.isArray(res.items) && res.items.length > 0) {
    const touched = new Set<string>();
    commit(
      ({ byId }) => {
        for (const item of res.items) {
          byId.set(item.id, item);
          touched.add(item.threadId);
        }
      },
      { bumpMutation: false, touchedThreads: touched },
    );
  }
  return {
    items: res.items ?? [],
    total: res.total ?? 0,
    tags: (res.tags ?? []) as BookmarkTagCount[],
    sources: (res.sources ?? []) as BookmarkBotCount[],
    countsByKind: res.countsByKind ?? { message: 0, quote: 0, link: 0, media: 0 },
  };
}

export async function exportBookmarksMarkdownApi(options: GlobalBookmarkQuery & { ids?: string[] } = {}): Promise<{ markdown: string; filename: string; count: number }> {
  const body = options.ids?.length
    ? { ids: options.ids }
    : {
        ...(options.kind && options.kind !== "all" ? { kind: options.kind } : {}),
        ...(options.color && options.color !== "all" ? { color: options.color } : {}),
        ...(options.botId ? { botId: options.botId } : {}),
        ...(options.tag ? { tag: options.tag } : {}),
        ...(options.q?.trim() ? { q: options.q.trim() } : {}),
      };
  return api<{ markdown: string; filename: string; count: number }>("/api/bookmarks/export", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Captures a lightweight thumbnail dataURL from an in-DOM or fetched image so the Bookmark Hub still displays a visual snapshot if the original workspace file moves later. */
export async function captureImageDataThumb(srcUrl: string): Promise<string | null> {
  if (typeof document === "undefined" || !srcUrl) return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = srcUrl;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return null;
    const scale = Math.min(1, 144 / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, tw, th);
    const webp = canvas.toDataURL("image/webp", 0.72);
    if (webp.startsWith("data:image/webp") && webp.length <= BOOKMARK_MAX_THUMB) return webp;
    const png = canvas.toDataURL("image/png");
    return png.length <= BOOKMARK_MAX_THUMB ? png : null;
  } catch {
    return null;
  }
}

export function resetBookmarksStoreForTest() {
  globalEpoch = 0;
  dirtyThreads.clear();
  inflightThreadMutations.clear();
  threadEpochs.clear();
  threadMutationSeqs.clear();
  snapshot = {
    byId: new Map(),
    byThread: new Map(),
    loadedThreads: new Set(),
    loadingThreads: new Set(),
    revision: 0,
    mutationRevision: 0,
  };
  inflightThreadLoads.clear();
}
