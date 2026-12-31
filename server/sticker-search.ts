import type { DatabaseSync } from "node:sqlite";
import { rankStickers, type StickerCandidate } from "../extensions/sticker-search/index.ts";
import type { StickerEmotionKey, StickerRecord } from "../shared/stickers.ts";
import { getRagService } from "./rag-service.ts";
import { getStickerEmbeddings, listEmbeddedStickerIds, listStickers, saveStickerEmbedding } from "./stickers-db.ts";

const BUDGET_MS = 150;
const queries = new Map<string, { vector: Float32Array; model: string; expiresAt: number }>();
let indexing = false;

function readyEmbedder() {
  const rag = getRagService();
  const embedder = rag?.embedder;
  return rag?.isEnabled() && embedder?.provider === "local" && embedder.isReady() && !embedder.isBusy?.()
    ? embedder
    : undefined;
}

export function queueStickerEmbeddingIndex(db: DatabaseSync): void {
  if (indexing || !readyEmbedder()) return;
  indexing = true;
  setImmediate(async () => {
    try {
      const embedder = readyEmbedder();
      if (!embedder) return;
      const stickers = listStickers(db);
      const existing = listEmbeddedStickerIds(db, embedder.modelId);
      const batch = stickers.filter(({ id }) => !existing.has(id)).slice(0, 4);
      if (!batch.length) return;
      const vectors = await embedder.embedPassages(batch.map(stickerDescription));
      for (const [index, sticker] of batch.entries()) {
        const vector = vectors[index];
        if (vector?.length) saveStickerEmbedding(db, sticker, embedder.modelId, vector);
      }
      if (vectors.some((vector) => vector?.length) && batch.length === 4) {
        setTimeout(() => queueStickerEmbeddingIndex(db), 250).unref();
      }
    } catch (error) {
      console.warn("[stickers] embedding index:", error);
    } finally {
      indexing = false;
    }
  });
}

/** Start the bounded lookup alongside the provider turn. The terminal event can always score locally. */
export function prepareStickerSearch(db: DatabaseSync, text: string): void {
  const query = text.trim().slice(0, 500);
  const embedder = readyEmbedder();
  if (!embedder || !query) return;
  const existing = queries.get(query);
  if (existing?.model === embedder.modelId && existing.expiresAt > Date.now()) return;
  const started = performance.now();
  const pending = embedder.embedQuery(query, BUDGET_MS);
  const timer = setTimeout(() => queueStickerEmbeddingIndex(db), BUDGET_MS);
  timer.unref();
  void pending.then((vector) => {
    if (!vector?.length || performance.now() - started > BUDGET_MS) return;
    if (queries.size >= 100) queries.delete(queries.keys().next().value!);
    queries.set(query, { vector, model: embedder.modelId, expiresAt: Date.now() + 10 * 60_000 });
  }).catch(() => {}).finally(() => {
    clearTimeout(timer);
    queueStickerEmbeddingIndex(db);
  });
}

function stickerDescription(sticker: StickerRecord): string {
  const { meta } = sticker;
  return [meta?.slug, meta?.label, meta?.caption, meta?.persona, ...meta?.phrases ?? [], ...meta?.tones ?? [],
    sticker.keywords, sticker.filename].filter(Boolean).join(" ").slice(0, 900);
}

function tokens(text: string): Set<string> {
  const words = new Set(text.toLowerCase().match(/[a-z0-9_-]{2,}/g) ?? []);
  for (const phrase of text.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i + 1 < phrase.length; i += 1) words.add(phrase.slice(i, i + 2));
  }
  return words;
}

function matches(words: ReadonlySet<string>, other: ReadonlySet<string>): number {
  let score = 0;
  for (const word of words) if (other.has(word)) score += 1;
  return score;
}

function cosine(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) return 0;
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < left.length; i += 1) {
    dot += left[i]! * right[i]!;
    a += left[i]! ** 2;
    b += right[i]! ** 2;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

export type StickerSearchOptions = {
  label: string; emotion?: StickerEmotionKey; userText?: string; persona?: string; random?: () => number;
};

export function stickerCandidates(db: DatabaseSync, stickers: readonly StickerRecord[], options: StickerSearchOptions) {
  const { label, emotion, userText = "", persona = "" } = options;
  const relevant = tokens(label);
  const context = tokens(userText.slice(0, 500));
  const query = queries.get(userText.trim().slice(0, 500));
  const vectors = query && query.expiresAt > Date.now()
    ? getStickerEmbeddings(db, query.model, stickers.map(({ id }) => id)) : new Map<string, Float32Array>();
  const candidates: StickerCandidate[] = [];
  for (const sticker of stickers) {
    const tags = tokens(stickerDescription(sticker));
    const labelMatch = matches(relevant, tags);
    const emotionMatch = sticker.meta?.slug === emotion && emotion !== undefined;
    // Never turn an invented label into an unrelated sticker on vector similarity alone.
    if (!(emotionMatch || labelMatch || (emotion && tags.has(emotion)))) continue;
    const vector = vectors.get(sticker.id);
    const semantic = query && vector ? cosine(query.vector, vector) : 0;
    const contextScore = Math.min(3, matches(context, tags));
    const semanticScore = semantic * 4;
    const personaMatch = persona.trim() && sticker.meta?.persona
      && persona.toLowerCase().includes(sticker.meta.persona.toLowerCase());
    candidates.push({ id: sticker.id, emotionMatch, labelMatch, contextScore, semanticScore, personaMatch: Boolean(personaMatch) });
  }
  return candidates;
}

export function pickSticker(stickers: readonly StickerRecord[], pool: readonly unknown[], random = Math.random) {
  if (!pool.length) return undefined;
  if (pool.length === 1) return stickers.find(sticker => sticker.id === pool[0]);
  const raw = random();
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999999) : 0;
  const id = pool[Math.floor(clamped * pool.length)];
  return stickers.find(sticker => sticker.id === id);
}

export function searchStickers(db: DatabaseSync, stickers: readonly StickerRecord[], options: StickerSearchOptions) {
  return pickSticker(stickers, rankStickers(stickerCandidates(db, stickers, options)), options.random);
}
