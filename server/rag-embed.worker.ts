/**
 * Isolated child process for local ONNX text embedding via @huggingface/transformers.
 * Runs off the main server event loop so model loading, CPU inference, or native crashes
 * never block or terminate the main openmausbot server.
 */
import { mkdirSync } from "node:fs";

interface InitMsg {
  id: number;
  op: "init";
  modelId: string;
  dtype: "q8" | "fp32" | "q4";
  cacheDir: string;
  maxThreads: number;
  allowRemote?: boolean;
}

interface EmbedMsg {
  id: number;
  op: "embed";
  kind: "query" | "passage";
  texts: string[];
}

interface StatsMsg {
  id: number;
  op: "stats";
}

type WorkerRequest = InitMsg | EmbedMsg | StatsMsg;

type FeatureExtractionPipeline = (
  input: string | string[],
  options: { pooling: "cls" | "mean"; normalize: boolean; truncation?: boolean; max_length?: number },
) => Promise<{ data: Float32Array; dims: number[] }>;

let extractor: FeatureExtractionPipeline | null = null;
let loadedModelId = "";
let loadedDim = 0;

function formatInput(modelId: string, kind: "query" | "passage", text: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("e5")) {
    return kind === "query" ? `query: ${text}` : `passage: ${text}`;
  }
  if (kind === "query" && lower.includes("bge-") && lower.includes("-zh")) {
    return `为这个句子生成表示以用于检索相关文章：${text}`;
  }
  if (kind === "query" && lower.includes("bge-") && lower.includes("-en")) {
    return `Represent this sentence for searching relevant passages: ${text}`;
  }
  return text;
}

function poolingFor(modelId: string): "cls" | "mean" {
  const lower = modelId.toLowerCase();
  if (lower.includes("e5") || lower.includes("gte") || lower.includes("minilm")) return "mean";
  return "cls";
}

function reply(payload: Record<string, unknown>): void {
  if (typeof process.send === "function") process.send(payload);
}

async function handleInit(msg: InitMsg): Promise<void> {
  if (extractor && loadedModelId === msg.modelId && loadedDim > 0) {
    reply({ id: msg.id, ok: true, dim: loadedDim, rssBytes: process.memoryUsage().rss });
    return;
  }
  mkdirSync(msg.cacheDir, { recursive: true });
  const modName = "@huggingface/transformers";
  const transformers = (await import(modName)) as {
    env: {
      cacheDir: string;
      allowLocalModels: boolean;
      allowRemoteModels: boolean;
    };
    pipeline: (
      task: string,
      model: string,
      opts: Record<string, unknown>,
    ) => Promise<FeatureExtractionPipeline>;
  };
  transformers.env.cacheDir = msg.cacheDir;
  transformers.env.allowLocalModels = true;
  transformers.env.allowRemoteModels = msg.allowRemote !== false;

  const threads = Math.max(1, Math.min(4, Math.trunc(msg.maxThreads || 2)));
  extractor = await transformers.pipeline("feature-extraction", msg.modelId, {
    dtype: msg.dtype || "q8",
    session_options: {
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
  });
  loadedModelId = msg.modelId;
  // Probe dimension once so caller can verify/reset vector space before bulk sync.
  const probe = await extractor(formatInput(loadedModelId, "passage", "init"), {
    pooling: poolingFor(loadedModelId),
    normalize: true,
  });
  loadedDim = probe.dims[probe.dims.length - 1] ?? probe.data.length;
  reply({ id: msg.id, ok: true, dim: loadedDim, rssBytes: process.memoryUsage().rss });
}

async function handleEmbed(msg: EmbedMsg): Promise<void> {
  if (!extractor || !loadedModelId) {
    reply({ id: msg.id, error: "embedder not initialized" });
    return;
  }
  if (!msg.texts.length) {
    reply({ id: msg.id, ok: true, dim: loadedDim, vectorsBase64: [] });
    return;
  }
  const formatted = msg.texts.map((t) => formatInput(loadedModelId, msg.kind, t));
  // Sort by length and run micro-batches of 4 so padding stays minimal and ONNX RAM stays < 250 MB.
  const order = formatted.map((text, index) => ({ text, index })).sort((a, b) => a.text.length - b.text.length);
  const vectorsBase64 = Array.from<string>({ length: formatted.length });
  let dim = loadedDim;
  const MICRO_BATCH = 4;
  for (let start = 0; start < order.length; start += MICRO_BATCH) {
    const sliceItems = order.slice(start, start + MICRO_BATCH);
    const out = await extractor(sliceItems.map((item) => item.text), {
      pooling: poolingFor(loadedModelId),
      normalize: true,
      truncation: true,
      max_length: 256,
    });
    dim = out.dims[out.dims.length - 1] ?? loadedDim;
    loadedDim = dim;
    for (let i = 0; i < sliceItems.length; i++) {
      const vec = out.data.subarray(i * dim, (i + 1) * dim);
      const bytes = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
      vectorsBase64[sliceItems[i]!.index] = bytes.toString("base64");
    }
  }
  reply({ id: msg.id, ok: true, dim, vectorsBase64 });
}

let chain: Promise<void> = Promise.resolve();

process.on("message", (raw: unknown) => {
  const msg = raw as WorkerRequest | null;
  if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
  chain = chain
    .then(async () => {
      if (msg.op === "init") {
        await handleInit(msg);
      } else if (msg.op === "embed") {
        await handleEmbed(msg);
      } else if (msg.op === "stats") {
        const mem = process.memoryUsage();
        reply({
          id: msg.id,
          ok: true,
          ready: Boolean(extractor && loadedDim > 0),
          modelId: loadedModelId,
          dim: loadedDim,
          rssBytes: mem.rss,
          heapBytes: mem.heapUsed,
        });
      }
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      reply({ id: msg.id, error: message });
    });
});

process.on("disconnect", () => {
  process.exit(0);
});
