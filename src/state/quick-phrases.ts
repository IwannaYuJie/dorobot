import { useEffect, useSyncExternalStore } from "react";
import { listenLiveFrames } from "@/lib/live-events";
import { QUICK_PHRASES_MAX, type QuickPhrase, type QuickPhrasesResponse } from "../../shared/quick-phrases";
import { api } from "./api";

export interface QuickPhrasesSnapshot {
  phrases: readonly QuickPhrase[];
  max: number;
  unavailable: boolean;
  loaded: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
}

const initialSnapshot = (): QuickPhrasesSnapshot => ({
  phrases: [],
  max: QUICK_PHRASES_MAX,
  unavailable: false,
  loaded: false,
  loading: false,
  saving: false,
  error: null,
});

let snapshot: QuickPhrasesSnapshot = initialSnapshot();
const listeners = new Set<() => void>();
let inflightLoad: Promise<void> | null = null;
let reloadAfterLoad = false;
let liveSubscribers = 0;
let stopLiveListening: (() => void) | null = null;

function phraseError(err: unknown) {
  const { status, body } = err as { status?: number; body?: { code?: string } } ?? {};
  const unavailable = status === 503 && (body?.code === "extension_disabled" || body?.code === "extension_unavailable");
  return { unavailable, error: err instanceof Error ? err.message : String(err) };
}

function notify(): void {
  for (const listener of listeners) listener();
}

function setSnapshot(patch: Partial<QuickPhrasesSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  notify();
}

export function resetQuickPhrasesStoreForTest(): void {
  snapshot = initialSnapshot();
  inflightLoad = null;
  reloadAfterLoad = false;
  if (stopLiveListening) {
    stopLiveListening();
    stopLiveListening = null;
  }
  liveSubscribers = 0;
  notify();
}

export async function loadQuickPhrases(force = false): Promise<void> {
  if (inflightLoad) {
    if (force) reloadAfterLoad = true;
    return inflightLoad;
  }
  if (snapshot.loaded && !force) return;

  setSnapshot({ loading: true, error: null });
  inflightLoad = api<QuickPhrasesResponse>("/api/quick-phrases")
    .then((res) => {
      setSnapshot({
        phrases: Array.isArray(res.phrases) ? res.phrases : [],
        max: typeof res.max === "number" && res.max > 0 ? res.max : QUICK_PHRASES_MAX,
        loaded: true,
        unavailable: false,
        loading: false,
        error: null,
      });
    })
    .catch((err) => {
      setSnapshot({
        loading: false,
        ...phraseError(err),
      });
    })
    .finally(() => {
      inflightLoad = null;
      if (reloadAfterLoad) {
        reloadAfterLoad = false;
        void loadQuickPhrases(true);
      }
    });

  return inflightLoad;
}

export async function createQuickPhraseApi(input: {
  title?: string;
  content: string;
}): Promise<QuickPhrase> {
  setSnapshot({ saving: true, error: null });
  try {
    const res = await api<{ phrase: QuickPhrase; phrases: QuickPhrase[]; max: number }>(
      "/api/quick-phrases",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    setSnapshot({
      phrases: Array.isArray(res.phrases) ? res.phrases : snapshot.phrases,
      max: typeof res.max === "number" && res.max > 0 ? res.max : snapshot.max,
      loaded: true,
      saving: false,
      error: null,
    });
    return res.phrase;
  } catch (err) {
    setSnapshot({ saving: false, ...phraseError(err) });
    throw err;
  }
}

export async function updateQuickPhraseApi(
  id: string,
  patch: { title?: string; content?: string },
): Promise<QuickPhrase> {
  setSnapshot({ saving: true, error: null });
  try {
    const res = await api<{ phrase: QuickPhrase; phrases: QuickPhrase[]; max: number }>(
      `/api/quick-phrases/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    setSnapshot({
      phrases: Array.isArray(res.phrases) ? res.phrases : snapshot.phrases,
      max: typeof res.max === "number" && res.max > 0 ? res.max : snapshot.max,
      loaded: true,
      saving: false,
      error: null,
    });
    return res.phrase;
  } catch (err) {
    setSnapshot({ saving: false, ...phraseError(err) });
    throw err;
  }
}

export async function deleteQuickPhraseApi(id: string): Promise<void> {
  setSnapshot({ saving: true, error: null });
  try {
    const res = await api<{ ok: boolean; phrases: QuickPhrase[]; max: number }>(
      `/api/quick-phrases/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    setSnapshot({
      phrases: Array.isArray(res.phrases) ? res.phrases : snapshot.phrases.filter((p) => p.id !== id),
      max: typeof res.max === "number" && res.max > 0 ? res.max : snapshot.max,
      loaded: true,
      saving: false,
      error: null,
    });
  } catch (err) {
    setSnapshot({ saving: false, ...phraseError(err) });
    throw err;
  }
}

export async function reorderQuickPhrasesApi(ids: readonly string[]): Promise<void> {
  const prev = snapshot.phrases;
  const byId = new Map(prev.map((item) => [item.id, item]));
  const optimistic = ids
    .map((id, idx) => {
      const found = byId.get(id);
      return found ? { ...found, order: idx } : null;
    })
    .filter((item): item is QuickPhrase => item !== null);
  if (optimistic.length === prev.length) {
    setSnapshot({ phrases: optimistic, saving: true, error: null });
  } else {
    setSnapshot({ saving: true, error: null });
  }

  try {
    const res = await api<QuickPhrasesResponse>("/api/quick-phrases/reorder", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    });
    setSnapshot({
      phrases: Array.isArray(res.phrases) ? res.phrases : optimistic,
      max: typeof res.max === "number" && res.max > 0 ? res.max : snapshot.max,
      loaded: true,
      saving: false,
      error: null,
    });
  } catch (err) {
    setSnapshot({ phrases: prev, saving: false, ...phraseError(err) });
    throw err;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function retainLiveSync(): () => void {
  liveSubscribers += 1;
  if (liveSubscribers === 1 && !stopLiveListening) {
    const refresh = () => void loadQuickPhrases(true);
    window.addEventListener("focus", refresh);
    const unlisten = listenLiveFrames({
      onFrame: (frame) => {
        if (frame.kind === "quick_phrases.updated") {
          void loadQuickPhrases(true);
        }
      },
      onMissedFrames: () => {
        void loadQuickPhrases(true);
      },
    });
    stopLiveListening = () => {
      window.removeEventListener("focus", refresh);
      unlisten();
    };
  }
  return () => {
    liveSubscribers = Math.max(0, liveSubscribers - 1);
    if (liveSubscribers === 0 && stopLiveListening) {
      stopLiveListening();
      stopLiveListening = null;
    }
  };
}

export function useQuickPhrases(): QuickPhrasesSnapshot {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);

  useEffect(() => {
    const release = retainLiveSync();
    if (!snapshot.loaded && !snapshot.loading) {
      void loadQuickPhrases();
    }
    return release;
  }, []);

  return snap;
}
