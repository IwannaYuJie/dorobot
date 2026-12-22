import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";

import {
  RAG_CHUNKER_VERSION,
  type RagChunkDraft,
  type RagChunkMeta,
  type RagSourceKind,
} from "./rag-chunker.ts";

const RAG_SCHEMA_VERSION = 1;

export interface VectorSpaceSpec {
  provider: "local" | "openai";
  modelId: string;
  dim: number;
}

export interface RagDenseHit {
  chunkId: string;
  sourceKind: RagSourceKind;
  scopeId: string;
  docKey: string;
  chunkIndex: number;
  text: string;
  label: string;
  meta: RagChunkMeta;
  docAt: number;
  similarity: number;
}

export interface RagExactQuery {
  sourceKind: RagSourceKind;
  scopeIds: readonly string[];
  tokens: readonly string[];
  queryVector?: Float32Array;
  limit: number;
  range?: { since?: number; until?: number };
  excludeDocKeys?: ReadonlySet<string>;
  excludeDocPrefixes?: readonly string[];
}

export interface RagDenseQuery {
  sourceKind: RagSourceKind;
  scopeIds: readonly string[];
  queryVector: Float32Array;
  limit: number;
  minSimilarity: number;
  range?: { since?: number; until?: number };
  excludeDocKeys?: ReadonlySet<string>;
  excludeDocPrefixes?: readonly string[];
}

interface CachedChunk {
  chunkId: string;
  scopeId: string;
  docKey: string;
  chunkIndex: number;
  text: string;
  label: string;
  meta: RagChunkMeta;
  docAt: number;
  vector: Float32Array;
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  if (normSq <= 0 || !Number.isFinite(normSq)) return vec;
  const inv = 1 / Math.sqrt(normSq);
  if (Math.abs(inv - 1) < 1e-5) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * inv;
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i]! * b[i]!;
  return sum;
}

function encodeVector(vec: Float32Array): Uint8Array {
  const normalized = l2Normalize(vec);
  return new Uint8Array(normalized.buffer.slice(normalized.byteOffset, normalized.byteOffset + normalized.byteLength));
}

function decodeVector(blob: Uint8Array): Float32Array {
  if (blob.byteOffset % 4 === 0 && blob.byteLength % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  }
  return new Float32Array(Uint8Array.from(blob).buffer);
}

const CHUNK_COLUMNS = "chunk_id, scope_id, doc_key, chunk_index, text, label, meta_json, doc_at, embedding";
const SCOPE_SQL = "SELECT rowid, " + CHUNK_COLUMNS + " FROM rag_chunks WHERE source_kind = ? AND scope_id = ?";
const SCOPE_BATCH = 128;

interface ChunkRow {
  rowid: number;
  chunk_id: string;
  scope_id: string;
  doc_key: string;
  chunk_index: number;
  text: string;
  label: string;
  meta_json: string;
  doc_at: number;
  embedding: Uint8Array;
}

function parseChunk(row: ChunkRow): CachedChunk {
  let meta: RagChunkMeta;
  try {
    meta = JSON.parse(row.meta_json) as RagChunkMeta;
  } catch {
    meta = {};
  }
  return {
    chunkId: row.chunk_id, scopeId: row.scope_id, docKey: row.doc_key,
    chunkIndex: row.chunk_index, text: row.text, label: row.label, meta,
    docAt: row.doc_at, vector: decodeVector(row.embedding),
  };
}

interface ChunkSearch {
  visit: (chunks: CachedChunk[], start?: number, end?: number) => void;
  results: () => RagDenseHit[];
}

export class RagStore {
  readonly dbPath: string;
  private database: DatabaseSync | null = null;
  private scopeCache = new Map<string, CachedChunk[]>();
  private loading = new Map<string, Promise<CachedChunk[]>>();
  private currentDim = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  private open(): DatabaseSync {
    if (this.database) return this.database;
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.dbPath);
    try {
      chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore permission errors on non-POSIX filesystems.
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS rag_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rag_chunks (
        chunk_id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        chunk_hash TEXT NOT NULL,
        text TEXT NOT NULL,
        label TEXT NOT NULL,
        meta_json TEXT NOT NULL,
        doc_at INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rag_scope ON rag_chunks(source_kind, scope_id);
      CREATE INDEX IF NOT EXISTS idx_rag_doc ON rag_chunks(source_kind, scope_id, doc_key);
      CREATE INDEX IF NOT EXISTS idx_rag_hash ON rag_chunks(chunk_hash);
    `);
    db.prepare("DELETE FROM rag_chunks WHERE source_kind = 'team'").run();
    this.database = db;
    const dimRow = db.prepare("SELECT value FROM rag_meta WHERE key = 'dim'").get() as { value: string } | undefined;
    if (dimRow) this.currentDim = Number(dimRow.value) || 0;
    return db;
  }

  private cacheKey(sourceKind: RagSourceKind, scopeId: string): string {
    return `${sourceKind}\0${scopeId}`;
  }

  private invalidateScope(sourceKind: RagSourceKind, scopeId: string): void {
    const key = this.cacheKey(sourceKind, scopeId);
    this.scopeCache.delete(key);
    this.loading.delete(key);
  }

  private updateCachedDoc(key: string, docKey: string, replacement: CachedChunk[] = []): void {
    this.loading.delete(key);
    const chunks = this.scopeCache.get(key);
    if (!chunks) return;
    let keep = chunks.findIndex(chunk => chunk.docKey === docKey);
    if (keep >= 0) {
      for (let i = keep + 1; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        if (chunk.docKey !== docKey) chunks[keep++] = chunk;
      }
      chunks.length = keep;
    }
    for (const chunk of replacement) chunks.push(chunk);
  }

  getVectorSpace(): (VectorSpaceSpec & { chunkerVersion: number; lastFullSyncAt?: number }) | null {
    const db = this.open();
    const rows = db.prepare("SELECT key, value FROM rag_meta").all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const provider = map.get("provider");
    const modelId = map.get("model_id");
    const dim = Number(map.get("dim") ?? 0);
    if ((provider !== "local" && provider !== "openai") || !modelId || !dim) return null;
    const lastFull = Number(map.get("last_full_sync_at") ?? 0);
    return {
      provider,
      modelId,
      dim,
      chunkerVersion: Number(map.get("chunker_version") ?? 0),
      ...(lastFull > 0 ? { lastFullSyncAt: lastFull } : {}),
    };
  }

  /**
   * Ensures the stored index matches `(provider, modelId, dim, chunkerVersion)`.
   * Automatically clears stale vectors when switching embedding models or dimensions.
   */
  ensureVectorSpace(space: VectorSpaceSpec): { reset: boolean } {
    const db = this.open();
    const current = this.getVectorSpace();
    const same =
      current !== null &&
      current.provider === space.provider &&
      current.modelId === space.modelId &&
      current.dim === space.dim &&
      current.chunkerVersion === RAG_CHUNKER_VERSION;
    if (same) {
      this.currentDim = space.dim;
      return { reset: false };
    }
    const upsertMeta = db.prepare(
      "INSERT INTO rag_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    db.exec("BEGIN");
    try {
      db.exec("DELETE FROM rag_chunks");
      upsertMeta.run("schema_version", String(RAG_SCHEMA_VERSION));
      upsertMeta.run("provider", space.provider);
      upsertMeta.run("model_id", space.modelId);
      upsertMeta.run("dim", String(space.dim));
      upsertMeta.run("chunker_version", String(RAG_CHUNKER_VERSION));
      db.prepare("DELETE FROM rag_meta WHERE key = 'last_full_sync_at'").run();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    this.currentDim = space.dim;
    this.scopeCache.clear();
    this.loading.clear();
    return { reset: true };
  }

  markFullSyncCompleted(at: number = Date.now()): void {
    const db = this.open();
    db.prepare(
      "INSERT INTO rag_meta(key, value) VALUES ('last_full_sync_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(Math.trunc(at)));
  }

  /** Reuses stored vectors by `chunk_hash` so unchanged chunks never re-run inference. */
  getVectorsByHashes(hashes: readonly string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    if (!hashes.length) return out;
    const db = this.open();
    const unique = [...new Set(hashes)];
    const BATCH = 200;
    for (let i = 0; i < unique.length; i += BATCH) {
      const slice = unique.slice(i, i + BATCH);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT chunk_hash, embedding FROM rag_chunks WHERE chunk_hash IN (${placeholders})`)
        .all(...slice) as Array<{ chunk_hash: string; embedding: Uint8Array }>;
      for (const row of rows) {
        if (!out.has(row.chunk_hash)) {
          const vec = decodeVector(row.embedding);
          if (!this.currentDim || vec.length === this.currentDim) out.set(row.chunk_hash, vec);
        }
      }
    }
    return out;
  }

  /** Returns existing `(chunk_index -> chunk_hash)` for a single document so unchanged docs short-circuit cleanly. */
  getDocChunkHashes(sourceKind: RagSourceKind, scopeId: string, docKey: string): Map<number, string> {
    const db = this.open();
    const rows = db
      .prepare("SELECT chunk_index, chunk_hash FROM rag_chunks WHERE source_kind = ? AND scope_id = ? AND doc_key = ?")
      .all(sourceKind, scopeId, docKey) as Array<{ chunk_index: number; chunk_hash: string }>;
    return new Map(rows.map((r) => [r.chunk_index, r.chunk_hash]));
  }

  upsertDocChunks(
    sourceKind: RagSourceKind,
    scopeId: string,
    docKey: string,
    items: ReadonlyArray<{ draft: RagChunkDraft; vector: Float32Array }>,
  ): void {
    const db = this.open();
    const key = this.cacheKey(sourceKind, scopeId);
    const replacement: CachedChunk[] | undefined = this.scopeCache.has(key) ? [] : undefined;
    const now = Date.now();
    const delStmt = db.prepare("DELETE FROM rag_chunks WHERE source_kind = ? AND scope_id = ? AND doc_key = ?");
    const insStmt = db.prepare(
      "INSERT INTO rag_chunks(chunk_id, source_kind, scope_id, doc_key, chunk_index, chunk_hash, text, label, meta_json, doc_at, embedding, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    db.exec("BEGIN");
    try {
      delStmt.run(sourceKind, scopeId, docKey);
      for (const { draft, vector } of items) {
        const meta = JSON.stringify(draft.meta);
        const embedding = encodeVector(vector);
        insStmt.run(
          draft.chunkId,
          draft.sourceKind,
          draft.scopeId,
          draft.docKey,
          draft.chunkIndex,
          draft.chunkHash,
          draft.text,
          draft.label,
          meta,
          draft.docAt,
          embedding,
          now,
        );
        replacement?.push({
          chunkId: draft.chunkId, scopeId, docKey, chunkIndex: draft.chunkIndex, text: draft.text,
          label: draft.label, meta: JSON.parse(meta), docAt: draft.docAt, vector: decodeVector(embedding),
        });
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    this.updateCachedDoc(key, docKey, replacement);
  }

  deleteDoc(sourceKind: RagSourceKind, scopeId: string, docKey: string): void {
    const db = this.open();
    db.prepare("DELETE FROM rag_chunks WHERE source_kind = ? AND scope_id = ? AND doc_key = ?").run(
      sourceKind,
      scopeId,
      docKey,
    );
    this.updateCachedDoc(this.cacheKey(sourceKind, scopeId), docKey);
  }

  deleteScope(sourceKind: RagSourceKind, scopeId: string): void {
    const db = this.open();
    db.prepare("DELETE FROM rag_chunks WHERE source_kind = ? AND scope_id = ?").run(sourceKind, scopeId);
    this.invalidateScope(sourceKind, scopeId);
  }

  /**
   * Prunes stale docs for a source kind that are no longer present in `validKeys` (`scopeId\0docKey`),
   * skipping any keys present in `protectedKeys` (e.g. docs concurrently created/updated after a snapshot).
   */
  pruneSourceDocs(
    sourceKind: RagSourceKind,
    validKeys: ReadonlySet<string>,
    protectedKeys?: ReadonlySet<string>,
  ): number {
    const db = this.open();
    const rows = db
      .prepare("SELECT DISTINCT scope_id, doc_key FROM rag_chunks WHERE source_kind = ?")
      .all(sourceKind) as Array<{ scope_id: string; doc_key: string }>;
    const toDelete = rows.filter((row) => {
      const k = `${row.scope_id}\0${row.doc_key}`;
      if (validKeys.has(k)) return false;
      if (protectedKeys?.has(k)) return false;
      return true;
    });
    if (!toDelete.length) return 0;
    const delStmt = db.prepare("DELETE FROM rag_chunks WHERE source_kind = ? AND scope_id = ? AND doc_key = ?");
    db.exec("BEGIN");
    try {
      for (const row of toDelete) {
        delStmt.run(sourceKind, row.scope_id, row.doc_key);
        this.invalidateScope(sourceKind, row.scope_id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return toDelete.length;
  }

  private loadScope(sourceKind: RagSourceKind, scopeId: string): CachedChunk[] {
    const key = this.cacheKey(sourceKind, scopeId);
    const cached = this.scopeCache.get(key);
    if (cached) return cached;
    const rows = this.open().prepare(SCOPE_SQL + " ORDER BY rowid").all(sourceKind, scopeId) as unknown as ChunkRow[];
    const chunks = rows.map(parseChunk);
    this.scopeCache.set(key, chunks);
    return chunks;
  }

  private async readScopeBatches(sourceKind: RagSourceKind, scopeId: string): Promise<CachedChunk[]> {
    const stmt = this.open().prepare(SCOPE_SQL + " AND rowid > ? ORDER BY rowid LIMIT ?");
    const chunks: CachedChunk[] = [];
    let after = 0;
    for (;;) {
      const rows = stmt.all(sourceKind, scopeId, after, SCOPE_BATCH) as unknown as ChunkRow[];
      for (const row of rows) chunks.push(parseChunk(row));
      if (rows.length < SCOPE_BATCH) return chunks;
      after = rows.at(-1)!.rowid;
      await yieldTurn();
    }
  }

  private async loadScopeAsync(sourceKind: RagSourceKind, scopeId: string): Promise<CachedChunk[]> {
    const key = this.cacheKey(sourceKind, scopeId);
    const db = this.open();
    while (this.database === db) {
      const cached = this.scopeCache.get(key);
      if (cached) return cached;
      const pending = this.loading.get(key) ?? this.readScopeBatches(sourceKind, scopeId);
      this.loading.set(key, pending);
      try {
        const chunks = await pending;
        if (this.loading.get(key) !== pending) continue;
        const ready = this.scopeCache.get(key) ?? chunks;
        this.scopeCache.set(key, ready);
        return ready;
      } finally {
        if (this.loading.get(key) === pending) this.loading.delete(key);
      }
    }
    throw new Error("RAG store closed during scope load");
  }

  private scan(query: RagDenseQuery | RagExactQuery, search: ChunkSearch | undefined): RagDenseHit[] {
    if (!search) return [];
    for (const scopeId of new Set(query.scopeIds)) {
      search.visit(this.loadScope(query.sourceKind, scopeId));
    }
    return search.results();
  }

  private async scanAsync(query: RagDenseQuery | RagExactQuery, search: ChunkSearch | undefined): Promise<RagDenseHit[]> {
    if (!search) return [];
    const db = this.open();
    let deadline = performance.now() + 8;
    for (const scopeId of new Set(query.scopeIds)) {
      const key = this.cacheKey(query.sourceKind, scopeId);
      const cached = this.scopeCache.get(key) ?? await this.loadScopeAsync(query.sourceKind, scopeId);
      const chunks = cached.length > SCOPE_BATCH ? cached.slice() : cached;
      let start = 0;
      do {
        const end = Math.min(start + SCOPE_BATCH, chunks.length);
        search.visit(chunks, start, end);
        start = end;
        if (performance.now() >= deadline) {
          await yieldTurn();
          if (this.database !== db) throw new Error("RAG store closed during search");
          deadline = performance.now() + 8;
        }
      } while (start < chunks.length);
    }
    return search.results();
  }

  searchDense(query: RagDenseQuery): RagDenseHit[] {
    return this.scan(query, this.denseSearch(query));
  }

  searchDenseAsync(query: RagDenseQuery): Promise<RagDenseHit[]> {
    return this.scanAsync(query, this.denseSearch(query));
  }

  private denseSearch(query: RagDenseQuery): ChunkSearch | undefined {
    if (!query.scopeIds.length || !query.queryVector.length || query.limit <= 0) return undefined;
    const qVec = l2Normalize(query.queryVector);
    const bestByDoc = new Map<string, RagDenseHit>();

    const visit = (chunks: CachedChunk[], start = 0, end = chunks.length) => {
      for (let index = start; index < end; index++) {
        const chunk = chunks[index]!;
        if (chunk.vector.length !== qVec.length) continue;
        if (query.excludeDocKeys?.has(chunk.docKey)) continue;
        if (query.excludeDocPrefixes?.some((prefix) => chunk.docKey.startsWith(prefix))) continue;
        if (query.range?.since !== undefined && chunk.docAt < query.range.since) continue;
        if (query.range?.until !== undefined && chunk.docAt > query.range.until) continue;

        const similarity = dotProduct(qVec, chunk.vector);
        if (similarity < query.minSimilarity) continue;

        const docId = `${chunk.scopeId}\0${chunk.docKey}`;
        const prev = bestByDoc.get(docId);
        if (!prev || similarity > prev.similarity) {
          bestByDoc.set(docId, {
            chunkId: chunk.chunkId,
            sourceKind: query.sourceKind,
            scopeId: chunk.scopeId,
            docKey: chunk.docKey,
            chunkIndex: chunk.chunkIndex,
            text: chunk.text,
            label: chunk.label,
            meta: chunk.meta,
            docAt: chunk.docAt,
            similarity,
          });
        }
      }
    };
    const results = () => {
      return [...bestByDoc.values()]
        .sort((a, b) => b.similarity - a.similarity || b.docAt - a.docAt)
        .slice(0, query.limit);
    };
    return { visit, results };
  }

  /**
   * Fast literal substring scan over cached chunks for high-specificity technical tokens
   * (IPv4 addresses, filenames, flags, port numbers) that FTS5 tokenizers strip or split.
   */
  searchExactTokens(query: RagExactQuery): RagDenseHit[] {
    return this.scan(query, this.exactSearch(query));
  }

  searchExactTokensAsync(query: RagExactQuery): Promise<RagDenseHit[]> {
    return this.scanAsync(query, this.exactSearch(query));
  }

  private exactSearch(query: RagExactQuery): ChunkSearch | undefined {
    const tokens = [...new Set(query.tokens.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 3))];
    if (!query.scopeIds.length || !tokens.length || query.limit <= 0) return undefined;
    const qVec = query.queryVector?.length ? l2Normalize(query.queryVector) : null;
    const matchers = tokens.map((tok) => buildTokenMatcher(tok));

    const scopedDocs = new Set<string>();
    const tokenDocSets = tokens.map(() => new Set<string>());
    const bestByDoc = new Map<string, { hit: RagDenseHit; matchedIndices: Set<number> }>();

    const visit = (chunks: CachedChunk[], start = 0, end = chunks.length) => {
      for (let index = start; index < end; index++) {
        const chunk = chunks[index]!;
        if (query.excludeDocKeys?.has(chunk.docKey)) continue;
        if (query.excludeDocPrefixes?.some((prefix) => chunk.docKey.startsWith(prefix))) continue;
        if (query.range?.since !== undefined && chunk.docAt < query.range.since) continue;
        if (query.range?.until !== undefined && chunk.docAt > query.range.until) continue;

        const docId = `${chunk.scopeId}\0${chunk.docKey}`;
        scopedDocs.add(docId);

        const haystack = `${chunk.docKey} ${chunk.label} ${chunk.text}`.toLowerCase();
        const hitIndices: number[] = [];
        for (let i = 0; i < matchers.length; i++) {
          if (matchers[i]!(haystack)) {
            hitIndices.push(i);
            tokenDocSets[i]!.add(docId);
          }
        }
        if (!hitIndices.length) continue;

        const similarity = qVec && chunk.vector.length === qVec.length ? dotProduct(qVec, chunk.vector) : 0;
        const prev = bestByDoc.get(docId);
        if (!prev) {
          bestByDoc.set(docId, {
            matchedIndices: new Set(hitIndices),
            hit: {
              chunkId: chunk.chunkId,
              sourceKind: query.sourceKind,
              scopeId: chunk.scopeId,
              docKey: chunk.docKey,
              chunkIndex: chunk.chunkIndex,
              text: chunk.text,
              label: chunk.label,
              meta: chunk.meta,
              docAt: chunk.docAt,
              similarity,
            },
          });
        } else {
          for (const idx of hitIndices) prev.matchedIndices.add(idx);
          if (hitIndices.length > 0 && similarity > prev.hit.similarity) {
            prev.hit = {
              chunkId: chunk.chunkId,
              sourceKind: query.sourceKind,
              scopeId: chunk.scopeId,
              docKey: chunk.docKey,
              chunkIndex: chunk.chunkIndex,
              text: chunk.text,
              label: chunk.label,
              meta: chunk.meta,
              docAt: chunk.docAt,
              similarity,
            };
          }
        }
      }
    };
    const results = () => {
      // Selectivity safeguard: if a single token matches an abnormally large fraction of the scoped corpus
      // (>= 40 docs AND > 25% of scoped docs when >= 20 docs exist), exclude that noisy token from exact bypass.
      const totalDocs = scopedDocs.size;
      const selectiveTokenIndices = new Set<number>();
      for (let i = 0; i < tokenDocSets.length; i++) {
        const df = tokenDocSets[i]!.size;
        if (totalDocs >= 20 && df >= 40 && df / totalDocs > 0.25) continue;
        selectiveTokenIndices.add(i);
      }

      const filtered: Array<{ hit: RagDenseHit; matches: number }> = [];
      for (const entry of bestByDoc.values()) {
        let selectiveMatches = 0;
        for (const idx of entry.matchedIndices) {
          if (selectiveTokenIndices.has(idx)) selectiveMatches += 1;
        }
        if (selectiveMatches > 0) filtered.push({ hit: entry.hit, matches: selectiveMatches });
      }

      return filtered
        .sort((a, b) => b.matches - a.matches || b.hit.similarity - a.hit.similarity || b.hit.docAt - a.hit.docAt)
        .slice(0, query.limit)
        .map((entry) => entry.hit);
    };
    return { visit, results };
  }

  /**
   * Computes max cosine similarity against stored vectors for a given list of `(scopeId, docKey)` pairs.
   * Used by hybrid gating to verify whether an FTS5-only hit is semantically coherent.
   */
  docSimilarities(
    sourceKind: RagSourceKind,
    docs: ReadonlyArray<{ scopeId: string; docKey: string }>,
    queryVector: Float32Array,
  ): Map<string, number> {
    const out = new Map<string, number>();
    if (!docs.length || !queryVector.length) return out;
    const qVec = l2Normalize(queryVector);
    const neededByScope = new Map<string, Set<string>>();
    for (const d of docs) {
      let set = neededByScope.get(d.scopeId);
      if (!set) {
        set = new Set();
        neededByScope.set(d.scopeId, set);
      }
      set.add(d.docKey);
    }
    for (const [scopeId, docKeys] of neededByScope) {
      const chunks = this.loadScope(sourceKind, scopeId);
      for (const chunk of chunks) {
        if (!docKeys.has(chunk.docKey) || chunk.vector.length !== qVec.length) continue;
        const sim = dotProduct(qVec, chunk.vector);
        const key = `${scopeId}\0${chunk.docKey}`;
        const prev = out.get(key);
        if (prev === undefined || sim > prev) out.set(key, sim);
      }
    }
    return out;
  }

  stats(): {
    dbPath: string;
    dbBytes: number;
    chunkCount: number;
    byKind: Record<string, number>;
    space: (VectorSpaceSpec & { chunkerVersion: number; lastFullSyncAt?: number }) | null;
  } {
    const db = this.open();
    const rows = db
      .prepare("SELECT source_kind, count(*) AS c FROM rag_chunks GROUP BY source_kind")
      .all() as Array<{ source_kind: string; c: number }>;
    const byKind: Record<string, number> = {};
    let chunkCount = 0;
    for (const row of rows) {
      byKind[row.source_kind] = row.c;
      chunkCount += row.c;
    }
    let dbBytes = 0;
    try {
      dbBytes = statSync(this.dbPath).size;
    } catch {
      dbBytes = 0;
    }
    return { dbPath: this.dbPath, dbBytes, chunkCount, byKind, space: this.getVectorSpace() };
  }

  close(): void {
    this.scopeCache.clear();
    this.loading.clear();
    if (this.database) {
      try {
        this.database.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.database = null;
    }
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTokenMatcher(token: string): (haystack: string) => boolean {
  // Numeric tokens (e.g. ports like "8799") and short tokens require ASCII alphanumeric boundaries
  // so "8799" does not falsely match "187990" or hex/UUID substrings.
  if (/^\d+$/.test(token) || token.length <= 5) {
    const rx = new RegExp(`(?<![a-z0-9])${escapeRegex(token)}(?![a-z0-9])`, "i");
    return (haystack: string) => rx.test(haystack);
  }
  return (haystack: string) => haystack.includes(token);
}
