import { fork, type ChildProcess } from "node:child_process";

import { AGENTS_NODE_FLAG, resolveProxy } from "./proxy-paths.ts";
import { l2Normalize } from "./rag-store.ts";

export interface RagEmbedderStats {
  provider: "local" | "openai" | "disabled";
  modelId: string;
  ready: boolean;
  dim: number;
  rssBytes?: number;
  lastError?: string;
  recentStderr?: string[];
}

export interface RagEmbedder {
  readonly provider: "local" | "openai" | "disabled";
  readonly modelId: string;
  /** Ensures the underlying model/endpoint is reachable and resolves its vector dimension. Returns 0 on failure. */
  ensureReady(timeoutMs?: number): Promise<number>;
  /** Embeds a single search query. Returns null immediately if unavailable or timed out (never throws). */
  embedQuery(text: string, timeoutMs?: number): Promise<Float32Array | null>;
  /** Embeds a batch of document chunks for indexing. Returns null entries or empty on failure (never throws). */
  embedPassages(texts: readonly string[], timeoutMs?: number): Promise<Array<Float32Array | null>>;
  isReady(): boolean;
  isBusy?(): boolean;
  dim(): number;
  /** Remaining backoff window in ms (0 if eligible to retry now). */
  retryAfterMs?(): number;
  stats(): Promise<RagEmbedderStats>;
  close(): Promise<void>;
}

export interface LocalEmbedderOptions {
  modelId: string;
  dtype: "q8" | "fp32" | "q4";
  cacheDir: string;
  maxThreads: number;
  queryTimeoutMs: number;
  initTimeoutMs?: number;
  allowRemote?: boolean;
  workerPath?: string;
  /** Consecutive query RPC timeouts/failures before watchdog kills and backs off the worker (default: 2). */
  maxConsecutiveTimeouts?: number;
  /** Override backoff ladder (ms) for deterministic testing. */
  backoffMs?: readonly number[];
  /** Optional stderr logger sink (defaults to rate-limited console.warn). */
  onStderrLine?: (line: string) => void;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function decodeBase64Float32(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64");
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

const BACKOFF_MS = [30_000, 60_000, 180_000, 300_000];
const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 2;
const STDERR_RING_LIMIT = 8;
const STDERR_LINE_MAX_CHARS = 240;
const STDERR_BUFFER_MAX_CHARS = 2_048;
const STDERR_LOG_WINDOW_MS = 60_000;
const STDERR_LOG_MAX_PER_WINDOW = 10;
const SIGKILL_ESCALATION_MS = 2_000;

export class LocalWorkerEmbedder implements RagEmbedder {
  readonly provider = "local" as const;
  readonly modelId: string;

  private readonly opts: LocalEmbedderOptions;
  private readonly backoffLadder: readonly number[];
  private readonly maxConsecutiveTimeouts: number;
  private child: ChildProcess | null = null;
  private seq = 0;
  private pending = new Map<number, PendingRpc>();
  private readyFlag = false;
  private vectorDim = 0;
  private initInFlight: Promise<number> | null = null;
  private failureCount = 0;
  private consecutiveTimeouts = 0;
  private retryAfter = 0;
  private lastError: string | undefined;
  private recentStderr: string[] = [];
  private stderrLogWindowStart = 0;
  private stderrLoggedInWindow = 0;
  private closed = false;

  constructor(opts: LocalEmbedderOptions) {
    this.opts = opts;
    this.modelId = opts.modelId;
    this.backoffLadder = opts.backoffMs?.length ? opts.backoffMs : BACKOFF_MS;
    this.maxConsecutiveTimeouts = Math.max(1, opts.maxConsecutiveTimeouts ?? DEFAULT_MAX_CONSECUTIVE_TIMEOUTS);
  }

  isReady(): boolean {
    return this.readyFlag && this.vectorDim > 0 && Boolean(this.child && this.child.connected);
  }

  isBusy(): boolean {
    return this.pending.size > 0 || this.initInFlight !== null;
  }

  dim(): number {
    return this.vectorDim;
  }

  retryAfterMs(): number {
    return Math.max(0, this.retryAfter - Date.now());
  }

  private recordFailure(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err);
    const delay = this.backoffLadder[Math.min(this.failureCount, this.backoffLadder.length - 1)]!;
    this.failureCount += 1;
    this.retryAfter = Date.now() + delay;
  }

  private rejectAllPending(reason: string): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private killChild(reason: string): void {
    const child = this.child;
    this.child = null;
    this.readyFlag = false;
    this.consecutiveTimeouts = 0;
    this.rejectAllPending(reason);
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited process.
      }
      // If a native ONNX call is wedged and ignores SIGTERM, escalate to SIGKILL after 2s.
      const escalate = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore already-exited process.
          }
        }
      }, SIGKILL_ESCALATION_MS);
      escalate.unref?.();
    }
  }

  private recordStderrLine(raw: string): void {
    const clean = raw.replace(/\r/g, "").trim();
    if (!clean) return;
    const clipped = clean.length > STDERR_LINE_MAX_CHARS ? `${clean.slice(0, STDERR_LINE_MAX_CHARS)}…` : clean;
    this.recentStderr.push(clipped);
    if (this.recentStderr.length > STDERR_RING_LIMIT) {
      this.recentStderr.shift();
    }
    if (this.opts.onStderrLine) {
      try {
        this.opts.onStderrLine(clipped);
      } catch {
        // Never allow sink errors to interrupt stderr draining.
      }
      return;
    }
    const now = Date.now();
    if (now - this.stderrLogWindowStart >= STDERR_LOG_WINDOW_MS) {
      this.stderrLogWindowStart = now;
      this.stderrLoggedInWindow = 0;
    }
    if (this.stderrLoggedInWindow < STDERR_LOG_MAX_PER_WINDOW) {
      this.stderrLoggedInWindow += 1;
      console.warn(`[rag-worker] ${clipped}`);
    }
  }

  private attachStderrDrain(child: ChildProcess): void {
    const stream = child.stderr;
    if (!stream) return;
    stream.setEncoding("utf8");
    let partial = "";
    stream.on("data", (chunk: string) => {
      partial += chunk;
      let nl = partial.indexOf("\n");
      while (nl !== -1) {
        this.recordStderrLine(partial.slice(0, nl));
        partial = partial.slice(nl + 1);
        nl = partial.indexOf("\n");
      }
      if (partial.length > STDERR_BUFFER_MAX_CHARS) {
        this.recordStderrLine(partial.slice(0, STDERR_LINE_MAX_CHARS));
        partial = "";
      }
    });
    stream.on("end", () => {
      if (partial) {
        this.recordStderrLine(partial);
        partial = "";
      }
    });
    stream.on("error", () => {
      // Ignore broken pipe on child shutdown.
    });
  }

  private ensureChild(): ChildProcess {
    if (this.child && this.child.connected) return this.child;
    const script = this.opts.workerPath ?? resolveProxy("rag-embed.worker");
    const child = fork(script, [], {
      execArgv: [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...process.env, ...AGENTS_NODE_FLAG },
    });
    child.unref();
    this.child = child;
    this.attachStderrDrain(child);
    child.on("message", (raw: unknown) => {
      if (this.child !== child || !raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      const id = typeof msg.id === "number" ? msg.id : -1;
      const req = this.pending.get(id);
      if (!req) return;
      clearTimeout(req.timer);
      this.pending.delete(id);
      if (typeof msg.error === "string") req.reject(new Error(msg.error));
      else req.resolve(msg);
    });
    child.on("error", (err) => {
      if (this.child === child) {
        this.recordFailure(err);
        this.killChild(`worker error: ${err.message}`);
      }
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) {
        if (!this.closed) this.recordFailure(`worker exited (${signal ?? code ?? "unknown"})`);
        this.child = null;
        this.readyFlag = false;
        this.consecutiveTimeouts = 0;
        this.rejectAllPending("rag worker exited");
      }
    });
    return child;
  }

  private rpc(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("embedder closed"));
    const child = this.ensureChild();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rag worker rpc timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.send({ ...payload, id });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureReady(timeoutMs = this.opts.initTimeoutMs ?? 120_000): Promise<number> {
    if (this.closed) return 0;
    if (this.isReady()) return this.vectorDim;
    if (Date.now() < this.retryAfter) return 0;
    if (this.initInFlight) return this.initInFlight;

    this.initInFlight = (async () => {
      try {
        const res = await this.rpc(
          {
            op: "init",
            modelId: this.opts.modelId,
            dtype: this.opts.dtype,
            cacheDir: this.opts.cacheDir,
            maxThreads: this.opts.maxThreads,
            allowRemote: this.opts.allowRemote !== false,
          },
          timeoutMs,
        );
        const dim = Number(res.dim ?? 0);
        if (!dim || !Number.isFinite(dim)) throw new Error("invalid embedding dimension");
        this.vectorDim = dim;
        this.readyFlag = true;
        this.failureCount = 0;
        this.consecutiveTimeouts = 0;
        this.retryAfter = 0;
        this.lastError = undefined;
        return dim;
      } catch (err) {
        this.recordFailure(err);
        this.killChild("init failed");
        return 0;
      } finally {
        this.initInFlight = null;
      }
    })();

    return this.initInFlight;
  }

  async embedQuery(text: string, timeoutMs = this.opts.queryTimeoutMs): Promise<Float32Array | null> {
    if (this.closed || !text.trim()) return null;
    // Fast 0 ms fallback during backoff window so hung/restarting worker never stalls chat turns.
    if (Date.now() < this.retryAfter) return null;
    // Never stall live chat turns waiting for cold model download; trigger warm-up asynchronously instead.
    if (!this.isReady()) {
      if (!this.initInFlight) {
        void this.ensureReady();
      }
      return null;
    }
    try {
      const res = await this.rpc({ op: "embed", kind: "query", texts: [text] }, timeoutMs);
      const list = Array.isArray(res.vectorsBase64) ? (res.vectorsBase64 as string[]) : [];
      if (!list.length) return null;
      this.consecutiveTimeouts = 0;
      this.failureCount = 0;
      this.retryAfter = 0;
      this.lastError = undefined;
      return l2Normalize(decodeBase64Float32(list[0]!));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.consecutiveTimeouts += 1;
      const disconnected = !this.child || !this.child.connected;
      if (disconnected || this.consecutiveTimeouts >= this.maxConsecutiveTimeouts) {
        this.recordFailure(err);
        this.killChild(`watchdog tripped (${this.consecutiveTimeouts} timeouts): ${message}`);
      }
      return null;
    }
  }

  async embedPassages(texts: readonly string[], timeoutMs = 60_000): Promise<Array<Float32Array | null>> {
    if (this.closed || !texts.length) return [];
    if (Date.now() < this.retryAfter) return texts.map(() => null);
    const dim = await this.ensureReady();
    if (!dim) return texts.map(() => null);
    try {
      const res = await this.rpc({ op: "embed", kind: "passage", texts: [...texts] }, timeoutMs);
      const list = Array.isArray(res.vectorsBase64) ? (res.vectorsBase64 as string[]) : [];
      if (list.length !== texts.length) return texts.map(() => null);
      this.consecutiveTimeouts = 0;
      this.failureCount = 0;
      this.retryAfter = 0;
      this.lastError = undefined;
      return list.map((b64) => l2Normalize(decodeBase64Float32(b64)));
    } catch (err) {
      this.recordFailure(err);
      this.killChild(`passage embed failed: ${err instanceof Error ? err.message : String(err)}`);
      return texts.map(() => null);
    }
  }

  async stats(): Promise<RagEmbedderStats> {
    let rssBytes: number | undefined;
    if (this.isReady()) {
      try {
        const res = await this.rpc({ op: "stats" }, 1_500);
        if (typeof res.rssBytes === "number") rssBytes = res.rssBytes;
      } catch {
        // Ignore transient stats timeout.
      }
    }
    return {
      provider: "local",
      modelId: this.modelId,
      ready: this.isReady(),
      dim: this.vectorDim,
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.recentStderr.length ? { recentStderr: [...this.recentStderr] } : {}),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.killChild("embedder shutdown");
  }
}

export interface OpenAIEmbedderOptions {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  dimensions?: number;
  queryTimeoutMs: number;
  fetchImpl?: typeof fetch;
}

export class OpenAIEmbeddingProvider implements RagEmbedder {
  readonly provider = "openai" as const;
  readonly modelId: string;

  private readonly opts: OpenAIEmbedderOptions;
  private vectorDim: number;
  private readyFlag = false;
  private lastError: string | undefined;
  private failureCount = 0;
  private retryAfter = 0;

  constructor(opts: OpenAIEmbedderOptions) {
    this.opts = opts;
    this.modelId = opts.modelId;
    this.vectorDim = opts.dimensions ?? 0;
  }

  isReady(): boolean {
    return this.readyFlag && this.vectorDim > 0;
  }

  dim(): number {
    return this.vectorDim;
  }

  retryAfterMs(): number {
    return Math.max(0, this.retryAfter - Date.now());
  }

  private endpoint(): string {
    const clean = this.opts.baseUrl.replace(/\/+$/, "");
    return clean.endsWith("/embeddings") ? clean : `${clean}/embeddings`;
  }

  private recordFailure(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err);
    const delay = BACKOFF_MS[Math.min(this.failureCount, BACKOFF_MS.length - 1)]!;
    this.failureCount += 1;
    this.retryAfter = Date.now() + delay;
  }

  private async request(inputs: readonly string[], timeoutMs: number): Promise<Float32Array[] | null> {
    if (!inputs.length || !this.opts.baseUrl || !this.opts.apiKey) return null;
    if (Date.now() < this.retryAfter) return null;
    const fetchFn = this.opts.fetchImpl ?? fetch;
    try {
      const body: Record<string, unknown> = {
        model: this.opts.modelId,
        input: inputs.length === 1 ? inputs[0] : [...inputs],
      };
      if (this.opts.dimensions) body.dimensions = this.opts.dimensions;
      const res = await fetchFn(this.endpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        this.recordFailure(`HTTP ${res.status}`);
        return null;
      }
      const json = (await res.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      const items = Array.isArray(json.data) ? [...json.data] : [];
      if (items.length !== inputs.length) {
        this.recordFailure("embedding response length mismatch");
        return null;
      }
      items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors: Float32Array[] = [];
      for (const item of items) {
        if (!Array.isArray(item.embedding) || !item.embedding.length) {
          this.recordFailure("empty embedding vector");
          return null;
        }
        vectors.push(l2Normalize(Float32Array.from(item.embedding)));
      }
      this.vectorDim = vectors[0]!.length;
      this.readyFlag = true;
      this.failureCount = 0;
      this.retryAfter = 0;
      this.lastError = undefined;
      return vectors;
    } catch (err) {
      this.recordFailure(err);
      return null;
    }
  }

  async ensureReady(timeoutMs = 10_000): Promise<number> {
    if (this.isReady()) return this.vectorDim;
    const vecs = await this.request(["init"], timeoutMs);
    return vecs?.[0]?.length ?? 0;
  }

  async embedQuery(text: string, timeoutMs = this.opts.queryTimeoutMs): Promise<Float32Array | null> {
    const vecs = await this.request([text], timeoutMs);
    return vecs?.[0] ?? null;
  }

  async embedPassages(texts: readonly string[], timeoutMs = 30_000): Promise<Array<Float32Array | null>> {
    const vecs = await this.request(texts, timeoutMs);
    return vecs ?? texts.map(() => null);
  }

  async stats(): Promise<RagEmbedderStats> {
    return {
      provider: "openai",
      modelId: this.modelId,
      ready: this.isReady(),
      dim: this.vectorDim,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async close(): Promise<void> {
    this.readyFlag = false;
  }
}

export class NoopEmbedder implements RagEmbedder {
  readonly provider = "disabled" as const;
  readonly modelId = "disabled";
  async ensureReady(): Promise<number> { return 0; }
  async embedQuery(): Promise<Float32Array | null> { return null; }
  async embedPassages(texts: readonly string[]): Promise<Array<Float32Array | null>> { return texts.map(() => null); }
  isReady(): boolean { return false; }
  dim(): number { return 0; }
  retryAfterMs(): number { return 0; }
  async stats(): Promise<RagEmbedderStats> {
    return { provider: "disabled", modelId: "disabled", ready: false, dim: 0 };
  }
  async close(): Promise<void> {}
}
