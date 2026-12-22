import { EXCERPT_SUMMARY_HEADER } from "../shared/wire.ts";
import { boundedContextText, MAX_SUMMARY_BYTES, type ReplayEntry } from "./context-rebuild.ts";
import {
  assembleModelSummary,
  buildRollingSummaryPrompt,
  FOREGROUND_SUMMARY_TIMEOUT_MS,
  IDLE_SUMMARY_TIMEOUT_MS,
  redactCompactionSecrets,
  type RollingPromptOptions,
} from "./doro-compaction.ts";

export type CompactionSummaryVia = "engine" | "helper" | "fallback";

export interface CompactionDraftMeta {
  summary: string;
  via: CompactionSummaryVia;
  attemptedVia: "engine" | "helper" | "none";
  durationMs: number;
  inputBytes: number;
  outputBytes: number;
  error?: string;
}

export interface DraftSummaryOptions {
  generateText?: (prompt: string, options?: { signal?: AbortSignal }) => Promise<string>;
  signal: AbortSignal;
  timeoutMs?: number;
  via?: "engine" | "helper";
  helperWindow?: number;
  toolLines?: readonly string[];
  log?: (event: CompactionDraftMeta) => void;
}

/** Preserve recent exchanges verbatim. The caller excludes the incoming
 * request, so compaction never folds a turn that has not executed yet. */
export function foldPoint(history: readonly ReplayEntry[], keepExchanges = 2): { folded: ReplayEntry[]; firstKeptId: string } | null {
  if (!Number.isSafeInteger(keepExchanges) || keepExchanges < 1) throw new Error("invalid number of exchanges to retain");
  const users = history.flatMap((entry, index) => entry.role === "user" ? [index] : []);
  if (users.length <= keepExchanges) return null;
  const cut = users[users.length - keepExchanges]!;
  return cut > 0 ? { folded: history.slice(0, cut), firstKeptId: history[cut]!.id } : null;
}

/** A provider-independent fallback: reserves budget for priorSummary first so rolling fallback never drops earlier decisions,
 * then packs newest source excerpts with provenance. */
export function deterministicSummary(history: readonly ReplayEntry[], maxBytes = MAX_SUMMARY_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512) throw new Error("invalid summary budget");
  let available = maxBytes - Buffer.byteLength(EXCERPT_SUMMARY_HEADER) - 96;

  const priorIndices: number[] = [];
  const otherIndices: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const entry = history[i]!;
    if (!entry.text.trim()) continue;
    const prior = entry.priorSummary?.replace(EXCERPT_SUMMARY_HEADER, (m, at) => at === 0 ? "" : m).trim() || undefined;
    if (prior) priorIndices.push(i);
    else otherIndices.push(i);
  }

  // Reserve space for prior summaries first (up to 60% when newer messages also exist, 100% if only prior summaries exist).
  const priorLines: string[] = [];
  if (priorIndices.length) {
    const priorReserve = otherIndices.length ? Math.min(Math.floor(available * 0.6), Math.max(128, available - 128)) : available;
    let priorAvailable = Math.min(available, priorReserve);
    for (let j = priorIndices.length - 1; j >= 0; j--) {
      const entry = history[priorIndices[j]!]!;
      const prior = entry.priorSummary!.replace(EXCERPT_SUMMARY_HEADER, (m, at) => at === 0 ? "" : m).trim();
      const sanitizedPrior = redactCompactionSecrets(prior);
      if (priorAvailable < 128) continue;
      const line = boundedContextText(sanitizedPrior, Math.min(MAX_SUMMARY_BYTES, priorAvailable));
      priorLines.unshift(line);
      const cost = Buffer.byteLength(line) + 1;
      priorAvailable -= cost;
      available -= cost;
    }
  }

  const recentLines: string[] = [];
  let omitted = 0;
  for (let j = otherIndices.length - 1; j >= 0; j--) {
    const entry = history[otherIndices[j]!]!;
    const cleanText = redactCompactionSecrets(entry.text);
    const text = `${entry.role === "user" ? "User message" : "Assistant/record"}: ${JSON.stringify(cleanText)}`;
    if (available < 128) {
      omitted++;
      continue;
    }
    const line = boundedContextText(text, Math.min(1_600, available));
    recentLines.unshift(line);
    available -= Buffer.byteLength(line) + 1;
  }

  return [
    EXCERPT_SUMMARY_HEADER,
    ...priorLines,
    ...(omitted ? [`[${omitted} earlier excerpts omitted]`] : []),
    ...recentLines,
  ].join("\n");
}

export function summaryPrompt(history: readonly ReplayEntry[], options?: RollingPromptOptions): string {
  return buildRollingSummaryPrompt(history, options);
}

/** Timeout aborts the helper; Stop aborts the whole operation rather than commit a late summary. */
export async function draftSummaryWithMeta(
  history: readonly ReplayEntry[],
  options: DraftSummaryOptions,
): Promise<CompactionDraftMeta> {
  options.signal.throwIfAborted();
  const startedAt = Date.now();
  let cachedFallback: string | undefined;
  const getFallback = () => (cachedFallback ??= deterministicSummary(history));
  if (!options.generateText) {
    const fallback = getFallback();
    const meta: CompactionDraftMeta = {
      summary: fallback,
      via: "fallback",
      attemptedVia: "none",
      durationMs: Date.now() - startedAt,
      inputBytes: 0,
      outputBytes: Buffer.byteLength(fallback),
      error: "no_text_generator",
    };
    options.log?.(meta);
    return meta;
  }

  const prompt = summaryPrompt(history, {
    helperWindow: options.helperWindow,
    toolLines: options.toolLines,
  });
  const inputBytes = Buffer.byteLength(prompt);
  const attemptedVia = options.via ?? "helper";
  const scaledForegroundTimeout = Math.min(
    IDLE_SUMMARY_TIMEOUT_MS,
    FOREGROUND_SUMMARY_TIMEOUT_MS + Math.floor(inputBytes / 100_000) * 15_000,
  );
  const timeoutMs = options.timeoutMs ?? scaledForegroundTimeout;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, timeout]);
  let model: string | undefined;
  let failureReason: string | undefined;
  let abort: (() => void) | undefined;

  try {
    // Race even a provider that ignores cancellation: its result is never applied after the abort.
    model = await new Promise<string>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve().then(() => options.generateText!(prompt, { signal }))
        .then(resolve, reject);
    });
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }

  options.signal.throwIfAborted();
  if (!model?.trim()) {
    const fallback = getFallback();
    const meta: CompactionDraftMeta = {
      summary: fallback,
      via: "fallback",
      attemptedVia,
      durationMs: Date.now() - startedAt,
      inputBytes,
      outputBytes: Buffer.byteLength(fallback),
      error: failureReason || "empty_model_output",
    };
    options.log?.(meta);
    return meta;
  }

  const summary = assembleModelSummary(model.trim(), history, {
    maxBytes: MAX_SUMMARY_BYTES,
    toolLines: options.toolLines,
  });
  const meta: CompactionDraftMeta = {
    summary,
    via: attemptedVia,
    attemptedVia,
    durationMs: Date.now() - startedAt,
    inputBytes,
    outputBytes: Buffer.byteLength(summary),
  };
  options.log?.(meta);
  return meta;
}

export async function draftSummary(history: readonly ReplayEntry[], options: DraftSummaryOptions): Promise<string> {
  return (await draftSummaryWithMeta(history, options)).summary;
}
