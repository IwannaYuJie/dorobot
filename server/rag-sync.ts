import {
  chunkMemoryDocument,
  chunkMessageRecord,
  type IndexableMessageInput,
  type RagChunkDraft,
  type RagSourceKind,
} from "./rag-chunker.ts";
import type { RagEmbedder } from "./rag-embedder.ts";
import type { RagStore } from "./rag-store.ts";

export interface RagSyncSources {
  listMemoryDocs: () => Array<{ botId: string; path: string; text: string; mtimeMs: number }>;
  listMessagePages: () => Iterable<IndexableMessageInput[]>;
}

export interface RagSyncStatus {
  state: "idle" | "running" | "done" | "degraded";
  indexedChunks: number;
  embeddedChunks: number;
  reusedHashHits: number;
  prunedDocs: number;
  pendingJobs: number;
  lastFullSyncAt?: number;
  lastFullSyncMs?: number;
  lastError?: string;
}

export interface RagSyncOptions {
  debounceMs?: number;
  retryFlushMs?: number;
  maxPendingJobs?: number;
}

interface PendingDocJob {
  sourceKind: RagSourceKind;
  scopeId: string;
  docKey: string;
  drafts: RagChunkDraft[];
  /** Mutation epoch stamped when this job was created (or snapshot epoch for full sync). */
  epoch: number;
}

const EMBED_BATCH_SIZE = 8;
const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_RETRY_FLUSH_MS = 10_000;
const DEFAULT_MAX_PENDING_JOBS = 2_000;
const EPOCH_PRUNE_THRESHOLD = 4_000;

const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

export class RagSyncCoordinator {
  private readonly store: RagStore;
  private readonly embedder: RagEmbedder;
  private readonly debounceMs: number;
  private readonly retryFlushMs: number;
  private readonly maxPendingJobs: number;

  private readonly pending = new Map<string, PendingDocJob>();
  private readonly docMutationEpoch = new Map<string, number>();
  private readonly scopeMutationEpoch = new Map<string, number>();
  private mutationSeq = 0;

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private fullSyncPromise: Promise<RagSyncStatus> | null = null;
  private closed = false;
  private spaceVerified = false;

  private status: RagSyncStatus = {
    state: "idle",
    indexedChunks: 0,
    embeddedChunks: 0,
    reusedHashHits: 0,
    prunedDocs: 0,
    pendingJobs: 0,
  };

  constructor(store: RagStore, embedder: RagEmbedder, opts: RagSyncOptions = {}) {
    this.store = store;
    this.embedder = embedder;
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.retryFlushMs = Math.max(50, opts.retryFlushMs ?? DEFAULT_RETRY_FLUSH_MS);
    this.maxPendingJobs = Math.max(16, opts.maxPendingJobs ?? DEFAULT_MAX_PENDING_JOBS);
  }

  getStatus(): RagSyncStatus {
    return { ...this.status, pendingJobs: this.pending.size };
  }

  private fullKey(sourceKind: RagSourceKind, scopeId: string, docKey: string): string {
    return `${sourceKind}\0${scopeId}\0${docKey}`;
  }

  private scopeKey(sourceKind: RagSourceKind, scopeId: string): string {
    return `${sourceKind}\0${scopeId}`;
  }

  private recordDocMutation(sourceKind: RagSourceKind, scopeId: string, docKey: string): number {
    const seq = ++this.mutationSeq;
    this.docMutationEpoch.set(this.fullKey(sourceKind, scopeId, docKey), seq);
    this.maybeTrimEpochs();
    return seq;
  }

  private recordScopeMutation(sourceKind: RagSourceKind, scopeId: string): number {
    const seq = ++this.mutationSeq;
    this.scopeMutationEpoch.set(this.scopeKey(sourceKind, scopeId), seq);
    return seq;
  }

  private latestEpochFor(sourceKind: RagSourceKind, scopeId: string, docKey: string): number {
    const d = this.docMutationEpoch.get(this.fullKey(sourceKind, scopeId, docKey)) ?? 0;
    const sc = this.scopeMutationEpoch.get(this.scopeKey(sourceKind, scopeId)) ?? 0;
    return Math.max(d, sc);
  }

  private isSuperseded(job: Pick<PendingDocJob, "sourceKind" | "scopeId" | "docKey" | "epoch">): boolean {
    return this.latestEpochFor(job.sourceKind, job.scopeId, job.docKey) > job.epoch;
  }

  private protectedDocKeysSince(sourceKind: RagSourceKind, snapshotEpoch: number): Set<string> {
    const prefix = `${sourceKind}\0`;
    const protectedSet = new Set<string>();
    for (const [k, ep] of this.docMutationEpoch) {
      if (ep > snapshotEpoch && k.startsWith(prefix)) {
        protectedSet.add(k.slice(prefix.length));
      }
    }
    for (const job of this.pending.values()) {
      if (job.sourceKind === sourceKind) {
        protectedSet.add(`${job.scopeId}\0${job.docKey}`);
      }
    }
    return protectedSet;
  }

  private maybeTrimEpochs(): void {
    // Only trim when no full sync is active, keeping epochs relevant to any queued pending jobs.
    if (this.fullSyncPromise || this.docMutationEpoch.size <= EPOCH_PRUNE_THRESHOLD) return;
    let minKeep = this.mutationSeq;
    for (const job of this.pending.values()) {
      if (job.epoch < minKeep) minKeep = job.epoch;
    }
    for (const [k, ep] of this.docMutationEpoch) {
      if (ep < minKeep) this.docMutationEpoch.delete(k);
    }
  }

  private setPendingBounded(key: string, job: PendingDocJob, preserveExistingNewer = false): void {
    const existing = this.pending.get(key);
    if (existing && preserveExistingNewer && existing.epoch >= job.epoch) return;
    if (existing) {
      this.pending.delete(key);
    } else if (this.pending.size >= this.maxPendingJobs) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) this.pending.delete(oldestKey);
    }
    this.pending.set(key, job);
  }

  private async ensureSpace(): Promise<boolean> {
    if (this.closed || this.embedder.provider === "disabled") return false;
    const dim = await this.embedder.ensureReady();
    if (!dim) {
      this.status.state = "degraded";
      return false;
    }
    if (!this.spaceVerified) {
      const { reset } = this.store.ensureVectorSpace({
        provider: this.embedder.provider,
        modelId: this.embedder.modelId,
        dim,
      });
      this.spaceVerified = true;
      if (reset) {
        this.status.indexedChunks = 0;
        this.status.embeddedChunks = 0;
      }
    }
    return true;
  }

  private docUnchanged(job: PendingDocJob): boolean {
    const existing = this.store.getDocChunkHashes(job.sourceKind, job.scopeId, job.docKey);
    if (existing.size !== job.drafts.length) return false;
    for (const draft of job.drafts) {
      if (existing.get(draft.chunkIndex) !== draft.chunkHash) return false;
    }
    return true;
  }

  /**
   * Indexes a batch of jobs and returns any jobs that could NOT be written due to embedder
   * unavailability/failure (excluding jobs already superseded by a newer mutation epoch).
   */
  private async indexJobs(jobs: readonly PendingDocJob[]): Promise<PendingDocJob[]> {
    if (!jobs.length || this.closed) return [];

    // Always apply deletes immediately without waiting for embedder readiness.
    const toIndex: PendingDocJob[] = [];
    for (const job of jobs) {
      if (this.closed) return [];
      if (this.isSuperseded(job)) continue;
      if (!job.drafts.length) {
        this.store.deleteDoc(job.sourceKind, job.scopeId, job.docKey);
        continue;
      }
      toIndex.push(job);
    }
    if (!toIndex.length) return [];

    if (!(await this.ensureSpace())) {
      return toIndex.filter((job) => !this.isSuperseded(job));
    }

    const changed: PendingDocJob[] = [];
    for (const job of toIndex) {
      if (this.closed) return [];
      if (this.isSuperseded(job)) continue;
      if (this.docUnchanged(job)) {
        this.status.reusedHashHits += job.drafts.length;
        continue;
      }
      changed.push(job);
    }
    if (!changed.length) return [];

    // Look up existing vectors by chunk_hash so moved/duplicated chunks never re-run inference.
    const allHashes = changed.flatMap((job) => job.drafts.map((d) => d.chunkHash));
    const knownByHash = this.store.getVectorsByHashes(allHashes);

    const missingByHash = new Map<string, string>();
    for (const job of changed) {
      for (const draft of job.drafts) {
        if (knownByHash.has(draft.chunkHash)) {
          this.status.reusedHashHits += 1;
        } else if (!missingByHash.has(draft.chunkHash)) {
          missingByHash.set(draft.chunkHash, draft.text);
        }
      }
    }

    const toEmbedEntries = [...missingByHash.entries()];
    let embedFailed = false;
    for (let i = 0; i < toEmbedEntries.length; i += EMBED_BATCH_SIZE) {
      if (this.closed) return [];
      const batch = toEmbedEntries.slice(i, i + EMBED_BATCH_SIZE);
      const vectors = await this.embedder.embedPassages(batch.map(([, text]) => text));
      let anySuccess = false;
      for (let j = 0; j < batch.length; j++) {
        const vec = vectors[j];
        if (vec && vec.length) {
          knownByHash.set(batch[j]![0], vec);
          this.status.embeddedChunks += 1;
          anySuccess = true;
        }
      }
      if (!anySuccess && batch.length > 0) {
        this.status.state = "degraded";
        embedFailed = true;
        break;
      }
      if (i + EMBED_BATCH_SIZE < toEmbedEntries.length) await yieldTick();
    }

    const failed: PendingDocJob[] = [];
    for (const job of changed) {
      if (this.closed) return [];
      // Epoch guard: if a concurrent delete/forget/edit happened while we were embedding, skip stale write!
      if (this.isSuperseded(job)) continue;
      const items: Array<{ draft: RagChunkDraft; vector: Float32Array }> = [];
      for (const draft of job.drafts) {
        const vector = knownByHash.get(draft.chunkHash);
        if (vector) items.push({ draft, vector });
      }
      if (items.length === job.drafts.length) {
        this.store.upsertDocChunks(job.sourceKind, job.scopeId, job.docKey, items);
        this.status.indexedChunks += items.length;
      } else {
        failed.push(job);
      }
    }

    if (embedFailed && !failed.length) {
      // Ensure caller knows embedding degraded even if all non-superseded jobs happened to be satisfied.
      this.status.state = "degraded";
    }
    return failed;
  }

  /** Performs initial or explicit full sync across memory files and messages. */
  async runFullSync(sources: RagSyncSources): Promise<RagSyncStatus> {
    if (this.closed) return this.getStatus();
    if (this.fullSyncPromise) return this.fullSyncPromise;

    this.fullSyncPromise = (async () => {
      const started = Date.now();
      this.status.state = "running";
      this.status.lastError = undefined;
      let anyFailed = false;
      try {
        if (!(await this.ensureSpace())) {
          this.status.state = "degraded";
          return this.getStatus();
        }

        // Capture a single epoch before reading any source so concurrent delete/edit/create
        // at any point during full sync can never be clobbered by a stale snapshot.
        const syncEpoch = this.mutationSeq;

        // 1. Memory files snapshot
        const memEpoch = syncEpoch;
        const memoryDocs = sources.listMemoryDocs();
        const memoryValid = new Set<string>();
        const memoryJobs: PendingDocJob[] = [];
        for (const doc of memoryDocs) {
          const drafts = chunkMemoryDocument(doc.botId, doc.path, doc.text, doc.mtimeMs);
          if (drafts.length) {
            memoryValid.add(`${doc.botId}\0${doc.path}`);
            memoryJobs.push({ sourceKind: "memory", scopeId: doc.botId, docKey: doc.path, drafts, epoch: memEpoch });
          }
        }
        this.status.prunedDocs += this.store.pruneSourceDocs(
          "memory",
          memoryValid,
          this.protectedDocKeysSince("memory", memEpoch),
        );
        const memFailed = await this.indexJobs(memoryJobs);
        if (memFailed.length) anyFailed = true;
        if (this.closed) return this.getStatus();
        await yieldTick();

        const msgValid = new Set<string>();
        for (const page of sources.listMessagePages()) {
          if (this.closed) return this.getStatus();
          const jobs: PendingDocJob[] = [];
          for (const msg of page) {
            const drafts = chunkMessageRecord(msg);
            if (!drafts.length) continue;
            msgValid.add(`${msg.threadId}\0${msg.messageId}`);
            jobs.push({ sourceKind: "message", scopeId: msg.threadId, docKey: msg.messageId, drafts, epoch: syncEpoch });
          }
          if ((await this.indexJobs(jobs)).length) anyFailed = true;
          await yieldTick();
          if (this.closed) return this.getStatus();
        }
        this.status.prunedDocs += this.store.pruneSourceDocs(
          "message",
          msgValid,
          this.protectedDocKeysSince("message", syncEpoch),
        );

        if (!this.closed && !anyFailed && (this.status.state as RagSyncStatus["state"]) !== "degraded") {
          const finished = Date.now();
          this.store.markFullSyncCompleted(finished);
          this.status.lastFullSyncAt = finished;
          this.status.lastFullSyncMs = finished - started;
          this.status.state = "done";
        }
      } catch (err) {
        this.status.state = "degraded";
        this.status.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        this.fullSyncPromise = null;
        this.maybeTrimEpochs();
      }
      return this.getStatus();
    })();

    return this.fullSyncPromise;
  }

  private enqueue(jobInput: Omit<PendingDocJob, "epoch">): void {
    if (this.closed || this.embedder.provider === "disabled") return;
    const epoch = this.recordDocMutation(jobInput.sourceKind, jobInput.scopeId, jobInput.docKey);
    const key = this.fullKey(jobInput.sourceKind, jobInput.scopeId, jobInput.docKey);
    if (!jobInput.drafts.length) {
      this.pending.delete(key);
      try {
        this.store.deleteDoc(jobInput.sourceKind, jobInput.scopeId, jobInput.docKey);
      } catch {
        // Ignore transient store error on incremental delete.
      }
      return;
    }
    this.setPendingBounded(key, { ...jobInput, epoch }, false);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.closed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPending();
    }, this.debounceMs);
    this.flushTimer.unref?.();
  }

  private scheduleRetryFlush(): void {
    if (this.retryTimer || this.closed || !this.pending.size) return;
    const embedderBackoff = this.embedder.retryAfterMs?.() ?? 0;
    const delay = embedderBackoff > 0 ? Math.min(60_000, embedderBackoff + 100) : this.retryFlushMs;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && this.pending.size > 0) {
        void this.flushPending();
      }
    }, delay);
    this.retryTimer.unref?.();
  }

  async flushPending(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.flushing = (async () => {
      while (this.pending.size > 0 && !this.closed) {
        const batch = [...this.pending.values()];
        this.pending.clear();
        let failed: PendingDocJob[] = [];
        try {
          failed = await this.indexJobs(batch);
        } catch (err) {
          this.status.state = "degraded";
          this.status.lastError = err instanceof Error ? err.message : String(err);
          failed = batch.filter((job) => job.drafts.length > 0 && !this.isSuperseded(job));
        }
        if (failed.length > 0) {
          for (const job of failed) {
            if (this.isSuperseded(job)) continue;
            const key = this.fullKey(job.sourceKind, job.scopeId, job.docKey);
            this.setPendingBounded(key, job, true);
          }
          this.scheduleRetryFlush();
          break;
        }
      }
    })();
    try {
      await this.flushing;
    } finally {
      this.flushing = null;
      this.maybeTrimEpochs();
    }
  }

  enqueueMemoryDoc(botId: string, path: string, searchableText: string, mtimeMs: number): void {
    this.enqueue({
      sourceKind: "memory",
      scopeId: botId,
      docKey: path,
      drafts: chunkMemoryDocument(botId, path, searchableText, mtimeMs),
    });
  }

  deleteMemoryDoc(botId: string, path: string): void {
    this.recordDocMutation("memory", botId, path);
    this.pending.delete(this.fullKey("memory", botId, path));
    try {
      this.store.deleteDoc("memory", botId, path);
    } catch {
      // Ignore delete error if DB unavailable.
    }
  }

  deleteBotMemory(botId: string): void {
    this.recordScopeMutation("memory", botId);
    const prefix = `memory\0${botId}\0`;
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key);
    try {
      this.store.deleteScope("memory", botId);
    } catch {
      // Ignore delete error if DB unavailable.
    }
  }

  enqueueMessage(msg: IndexableMessageInput): void {
    this.enqueue({
      sourceKind: "message",
      scopeId: msg.threadId,
      docKey: msg.messageId,
      drafts: chunkMessageRecord(msg),
    });
  }

  deleteMessages(threadId: string, messageIds: readonly string[]): void {
    for (const messageId of messageIds) {
      this.recordDocMutation("message", threadId, messageId);
      this.pending.delete(this.fullKey("message", threadId, messageId));
      try {
        this.store.deleteDoc("message", threadId, messageId);
      } catch {
        // Ignore delete error if DB unavailable.
      }
    }
  }

  deleteThreadMessages(threadId: string): void {
    this.recordScopeMutation("message", threadId);
    const prefix = `message\0${threadId}\0`;
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key);
    try {
      this.store.deleteScope("message", threadId);
    } catch {
      // Ignore delete error if DB unavailable.
    }
  }

  close(): void {
    this.closed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.pending.clear();
  }
}
