import type { ModelCatalog } from "./contracts.ts";
import { modelContextWindow } from "./model-context-window.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const SINGLE_WINDOW_KEEP_EXCHANGES = 4;
export const MANUAL_COMPACT_KEEP_EXCHANGES = 2;
export const SINGLE_WINDOW_IDLE_MIN_TOKENS = 48_000;
export const SINGLE_WINDOW_IDLE_MAX_TOKENS = 80_000;
export const SINGLE_WINDOW_IDLE_MS = 15 * 60_000;
export const MIN_REBUILD_BYTES = 24_000;
export const MAX_REBUILD_BYTES = 320_000;

export function singleWindowCompactBudget(window: number): number {
  return Math.min(200_000, Math.floor(window * 0.35));
}

export function singleWindowIdleBudget(window: number): number {
  const fg = singleWindowCompactBudget(window);
  return Math.min(fg, SINGLE_WINDOW_IDLE_MAX_TOKENS, Math.max(SINGLE_WINDOW_IDLE_MIN_TOKENS, Math.floor(fg * 0.6)));
}

const positive = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Scales context rebuild budget by window (24KB–320KB) so a 16KB summary never crowds out retained recent exchanges; explicit cfg.context.rebuildBytes always wins. */
export function rebuildBytesForWindow(window: number, configured?: number): number {
  if (positive(configured)) return Math.floor(configured);
  if (!positive(window)) return MIN_REBUILD_BYTES;
  return Math.max(MIN_REBUILD_BYTES, Math.min(MAX_REBUILD_BYTES, Math.floor(window * 0.32)));
}

/** Ensures an active compaction's summary + retained exchanges never fall into a gap between foldedThroughId and firstKeptId. */
export function rebuildBudgetForCompaction(
  window: number,
  baseBudgetBytes: number,
  requiredKeptBytes: number,
  configured?: number,
): number {
  if (positive(configured)) return Math.floor(configured);
  if (!positive(requiredKeptBytes) || requiredKeptBytes <= baseBudgetBytes) return baseBudgetBytes;
  // Cap at ~35% of the model context window in bytes (1 token ≈ 4 bytes => window * 1.4 bytes), never below baseBudgetBytes.
  const windowCap = positive(window) ? Math.max(baseBudgetBytes, Math.floor(window * 1.4)) : baseBudgetBytes;
  return Math.min(windowCap, Math.ceil(requiredKeptBytes));
}

export function contextWindowFor(model: string | undefined, catalog?: ModelCatalog, reported?: number): number {
  if (positive(reported)) return reported;
  const declared = catalog?.options.find((option) => option.id === model)?.contextWindow;
  if (positive(declared)) return declared;
  const inferred = model ? modelContextWindow(model) : undefined;
  return positive(inferred) ? inferred : DEFAULT_CONTEXT_WINDOW;
}

/** A "meter" reading (an ACP agent's own usage_update) is shown only for foreground compaction; it never interrupts hot chat. */
export function compactionReading<T>(capabilities: { contextReading?: "meter" } | undefined, reading: T | undefined): T | undefined {
  return capabilities?.contextReading === "meter" ? undefined : reading;
}

/**
 * Returns a single-window conversation's real measured context size (including ACP "meter" engines whose tool
 * outputs inflate live context beyond pure chat text) when eligible for background idle slimming, or undefined
 * when guardrails block it (no foldable turns, rewound, or measurement not strictly newer than the last boundary).
 */
export function singleWindowIdleMeasuredTokens(input: {
  measuredTokens?: number;
  measuredAt?: number;
  lastBoundaryAt?: number;
  rewound?: boolean;
  hasFoldableExchanges: boolean;
  allowMissingMeasuredAt?: boolean;
}): number | undefined {
  if (!input.hasFoldableExchanges || input.rewound) return undefined;
  if (!positive(input.measuredTokens)) return undefined;
  if (input.lastBoundaryAt !== undefined) {
    if (input.measuredAt === undefined) {
      if (!input.allowMissingMeasuredAt) return undefined;
    } else if (input.measuredAt <= input.lastBoundaryAt) {
      return undefined;
    }
  }
  return input.measuredTokens;
}

/** Leave headroom even for a small local model: an 8k floor would make compaction unreachable on an 8k window. */
export function compactBudget(window: number, compactAt?: number, nativeCompactAt?: number): number {
  if (!positive(window)) throw new Error("invalid model context window");
  const configured = positive(compactAt) ? (compactAt < 1 ? window * compactAt : compactAt) : window * 0.8;
  return Math.max(1, Math.floor(Math.min(configured, window * 0.9, positive(nativeCompactAt) ? nativeCompactAt * 0.9 : Infinity)));
}

export function shouldCompact(input: {
  contextTokens?: number;
  hardLimitTokens?: number;
  estimatedBytes: number;
  budget: number;
  floor?: number;
  window: number;
  nativeCompactAt?: number;
}): boolean {
  // Regrowth avoids refolding an irreducible prompt but never passes a known provider-native compaction boundary.
  const ceiling = compactBudget(input.window, input.window, input.nativeCompactAt);
  if (positive(input.hardLimitTokens) && input.hardLimitTokens >= ceiling) return true;
  // Summed input across tool rounds is NOT a context-window measurement.
  const size = positive(input.contextTokens) ? input.contextTokens : Math.ceil(input.estimatedBytes / 4);
  const threshold = Math.min(ceiling, positive(input.floor) ? Math.max(input.budget, input.floor * 1.25) : input.budget);
  return size >= threshold;
}

/** A harness fold keeps only the last two exchanges and summarizes the rest, so a reading taken after it should sit far
 * below what the fold measured. A reading back this close to the fold's own `tokensBefore` means the context refills
 * every turn — something in it (a file that was read, a tool's output) is too large to fold away — and folding again
 * only thrashes: fold, refill, fold, within a few turns each time. */
export function foldThrashing(tokensBefore: number | undefined, tokensNow: number | undefined): boolean {
  return positive(tokensBefore) && positive(tokensNow) && tokensNow >= tokensBefore * 0.9;
}

/** Resolves the current context reading compared against a previous harness fold's `tokensBefore`. */
export function compactionThrashTokens(input: {
  singleWindowMode?: boolean;
  hardLimitTokens?: number;
  contextTokens?: number;
  historyTokens: number;
  measuredTokens?: number;
}): number | undefined {
  return input.singleWindowMode
    ? (input.hardLimitTokens ?? input.contextTokens ?? input.historyTokens)
    : input.measuredTokens;
}
