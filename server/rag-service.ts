import { join } from "node:path";

import { DATA_DIR, ragConfig, type AppConfig, type ResolvedRagConfig } from "./config.ts";
import {
  LocalWorkerEmbedder,
  NoopEmbedder,
  OpenAIEmbeddingProvider,
  type RagEmbedder,
  type RagEmbedderStats,
} from "./rag-embedder.ts";
import type { IndexableMessageInput, RagSourceKind } from "./rag-chunker.ts";
import { RagStore, type RagDenseHit } from "./rag-store.ts";
import { RagSyncCoordinator, type RagSyncSources, type RagSyncStatus } from "./rag-sync.ts";

export interface RagServiceStatus {
  enabled: boolean;
  provider: "local" | "openai" | "disabled";
  model: string;
  cacheDir: string;
  embedder: RagEmbedderStats;
  sync: RagSyncStatus;
  store: {
    dbPath: string;
    dbBytes: number;
    chunkCount: number;
    byKind: Record<string, number>;
  };
}

type BackgroundSources = RagSyncSources & { refreshExpiredMemory(today: string): void };

export class RagService {
  readonly config: ResolvedRagConfig;
  readonly store: RagStore;
  readonly embedder: RagEmbedder;
  readonly sync: RagSyncCoordinator;

  private sources: BackgroundSources | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMemoryDate = "";
  private closed = false;

  constructor(
    config: ResolvedRagConfig,
    opts?: {
      dbPath?: string;
      embedder?: RagEmbedder;
    },
  ) {
    this.config = config;
    this.store = new RagStore(opts?.dbPath ?? join(DATA_DIR, "memory-rag.db"));
    this.embedder = opts?.embedder ?? createEmbedder(config);
    this.sync = new RagSyncCoordinator(this.store, this.embedder);
  }

  isEnabled(): boolean {
    return this.config.enabled && this.embedder.provider !== "disabled";
  }

  /** Schedules non-blocking initial full sync after server startup so healthchecks are never delayed. */
  startBackgroundSync(sources: BackgroundSources, delayMs = 2_000, currentMemoryDate = ""): void {
    this.sources = sources;
    this.lastMemoryDate = currentMemoryDate;
    if (!this.isEnabled() || this.closed) return;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.closed || !this.sources) return;
      void this.sync.runFullSync(this.sources);
    }, Math.max(0, delayMs));
    this.startupTimer.unref?.();
  }

  /** Re-syncs memory documents when the local calendar date rolls over so expired `until:` entries vanish. */
  checkMemoryDateRollover(today: string): void {
    if (!this.isEnabled() || this.closed || !this.sources) return;
    if (!this.lastMemoryDate) {
      this.lastMemoryDate = today;
      return;
    }
    if (this.lastMemoryDate === today) return;
    this.sources.refreshExpiredMemory(today);
    this.lastMemoryDate = today;
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    if (!this.isEnabled() || this.closed) return null;
    return this.embedder.embedQuery(text, this.config.queryTimeoutMs);
  }

  searchMemoryDense(
    botIds: readonly string[],
    queryVector: Float32Array,
    opts: {
      limit: number;
      minSimilarity?: number;
      excludeDocKeys?: ReadonlySet<string>;
      excludeDocPrefixes?: readonly string[];
    },
  ): RagDenseHit[] {
    if (!this.isEnabled() || this.closed || !botIds.length) return [];
    try {
      return this.store.searchDense({
        sourceKind: "memory",
        scopeIds: botIds,
        queryVector,
        limit: opts.limit,
        minSimilarity: opts.minSimilarity ?? this.config.corroboratedSimilarity,
        excludeDocKeys: opts.excludeDocKeys,
        excludeDocPrefixes: opts.excludeDocPrefixes,
      });
    } catch {
      return [];
    }
  }

  searchConversationDense(
    threadIds: readonly string[],
    queryVector: Float32Array,
    opts: {
      limit: number;
      minSimilarity?: number;
      range?: { since?: number; until?: number };
    },
  ): RagDenseHit[] {
    if (!this.isEnabled() || this.closed || !threadIds.length) return [];
    try {
      return this.store.searchDense({
        sourceKind: "message",
        scopeIds: threadIds,
        queryVector,
        limit: opts.limit,
        minSimilarity: opts.minSimilarity ?? this.config.corroboratedSimilarity,
        range: opts.range,
      });
    } catch {
      return [];
    }
  }

  searchExact(
    sourceKind: RagSourceKind,
    scopeIds: readonly string[],
    tokens: readonly string[],
    opts: {
      queryVector?: Float32Array;
      limit: number;
      range?: { since?: number; until?: number };
      excludeDocKeys?: ReadonlySet<string>;
      excludeDocPrefixes?: readonly string[];
    },
  ): RagDenseHit[] {
    if (!this.isEnabled() || this.closed || !scopeIds.length || !tokens.length) return [];
    try {
      return this.store.searchExactTokens({
        sourceKind,
        scopeIds,
        tokens,
        queryVector: opts.queryVector,
        limit: opts.limit,
        range: opts.range,
        excludeDocKeys: opts.excludeDocKeys,
        excludeDocPrefixes: opts.excludeDocPrefixes,
      });
    } catch {
      return [];
    }
  }

  async searchConversationDenseAsync(
    threadIds: readonly string[], queryVector: Float32Array, opts: Parameters<RagService["searchConversationDense"]>[2],
  ): Promise<RagDenseHit[]> {
    if (!this.isEnabled() || this.closed || !threadIds.length) return [];
    try {
      return await this.store.searchDenseAsync({
        sourceKind: "message", scopeIds: threadIds, queryVector, limit: opts.limit,
        minSimilarity: opts.minSimilarity ?? this.config.corroboratedSimilarity, range: opts.range,
      });
    } catch {
      return [];
    }
  }

  async searchMemoryDenseAsync(
    botIds: readonly string[], queryVector: Float32Array, opts: Parameters<RagService["searchMemoryDense"]>[2],
  ): Promise<RagDenseHit[]> {
    if (!this.isEnabled() || this.closed || !botIds.length) return [];
    try {
      return await this.store.searchDenseAsync({
        ...opts, sourceKind: "memory", scopeIds: botIds, queryVector,
        minSimilarity: opts.minSimilarity ?? this.config.corroboratedSimilarity,
      });
    } catch {
      return [];
    }
  }

  async searchExactAsync(
    sourceKind: RagSourceKind, scopeIds: readonly string[], tokens: readonly string[],
    opts: Parameters<RagService["searchExact"]>[3],
  ): Promise<RagDenseHit[]> {
    if (!this.isEnabled() || this.closed || !scopeIds.length || !tokens.length) return [];
    try {
      return await this.store.searchExactTokensAsync({ ...opts, sourceKind, scopeIds, tokens });
    } catch {
      return [];
    }
  }

  docSimilarities(
    sourceKind: RagSourceKind,
    docs: ReadonlyArray<{ scopeId: string; docKey: string }>,
    queryVector: Float32Array,
  ): Map<string, number> {
    if (!this.isEnabled() || this.closed || !docs.length) return new Map();
    try {
      return this.store.docSimilarities(sourceKind, docs, queryVector);
    } catch {
      return new Map();
    }
  }

  onMemoryIndexed(botId: string, path: string, searchableText: string, mtimeMs: number): void {
    if (!this.isEnabled() || this.closed) return;
    this.sync.enqueueMemoryDoc(botId, path, searchableText, mtimeMs);
  }

  onMemoryRemoved(botId: string, path: string): void {
    if (this.closed) return;
    this.sync.deleteMemoryDoc(botId, path);
  }

  onBotMemoryDeleted(botId: string): void {
    if (this.closed) return;
    this.sync.deleteBotMemory(botId);
  }

  onMessageUpserted(msg: IndexableMessageInput): void {
    if (!this.isEnabled() || this.closed) return;
    this.sync.enqueueMessage(msg);
  }

  onMessagesDeleted(threadId: string, messageIds: readonly string[]): void {
    if (this.closed || !messageIds.length) return;
    this.sync.deleteMessages(threadId, messageIds);
  }

  onThreadDeleted(threadId: string): void {
    if (this.closed) return;
    this.sync.deleteThreadMessages(threadId);
  }

  async status(): Promise<RagServiceStatus> {
    const embedderStats = await this.embedder.stats();
    const storeStats = this.store.stats();
    return {
      enabled: this.isEnabled(),
      provider: this.embedder.provider,
      model: this.config.model,
      cacheDir: this.config.cacheDir,
      embedder: embedderStats,
      sync: this.sync.getStatus(),
      store: {
        dbPath: storeStats.dbPath,
        dbBytes: storeStats.dbBytes,
        chunkCount: storeStats.chunkCount,
        byKind: storeStats.byKind,
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.sync.close();
    await this.embedder.close();
    this.store.close();
  }
}

function createEmbedder(config: ResolvedRagConfig): RagEmbedder {
  if (!config.enabled) return new NoopEmbedder();
  if (config.provider === "openai") {
    if (!config.baseUrl || !config.apiKey) return new NoopEmbedder();
    return new OpenAIEmbeddingProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      modelId: config.model,
      dimensions: config.dimensions,
      queryTimeoutMs: config.queryTimeoutMs,
    });
  }
  return new LocalWorkerEmbedder({
    modelId: config.model,
    dtype: config.dtype,
    cacheDir: config.cacheDir,
    maxThreads: config.maxThreads,
    queryTimeoutMs: config.queryTimeoutMs,
  });
}

let activeService: RagService | null = null;

export function getRagService(): RagService | null {
  return activeService;
}

export function initRagService(cfg: AppConfig, opts?: { dbPath?: string; embedder?: RagEmbedder }): RagService {
  const resolved = ragConfig(cfg);
  if (activeService) {
    void activeService.close();
  }
  activeService = new RagService(resolved, opts);
  return activeService;
}

export async function shutdownRagService(): Promise<void> {
  const svc = activeService;
  activeService = null;
  if (svc) await svc.close();
}
