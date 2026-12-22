export interface ParsedAcpUsage {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite?: number;
}

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Parses ACP prompt-result usage across agents (ACP, OpenCode, Gemini, Grok).
 * - Preserves explicit 0 for cachedReadTokens so genuine cold turns are not misclassified as unknown.
 * - Leaves cachedInput undefined when cachedReadTokens is absent.
 * - Extracts cache write tokens (cachedWriteTokens / cacheWriteTokens / cacheCreationInputTokens).
 */
export function parseAcpPromptUsage(raw: unknown): ParsedAcpUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  const rawInput = finiteNonNegative(usage.inputTokens);
  const rawOutput = finiteNonNegative(usage.outputTokens);
  if (rawInput === undefined && rawOutput === undefined) return null;

  const input = rawInput ?? 0;
  const output = rawOutput ?? 0;
  const cachedRead = finiteNonNegative(usage.cachedReadTokens);
  const cacheWrite =
    finiteNonNegative(usage.cachedWriteTokens) ??
    finiteNonNegative(usage.cacheWriteTokens) ??
    finiteNonNegative(usage.cacheCreationInputTokens);
  const totalTokens = finiteNonNegative(usage.totalTokens);

  const extraRead = cachedRead ?? 0;
  const extraWrite = cacheWrite ?? 0;
  const hasCacheParts = extraRead > 0 || extraWrite > 0;
  const exclusive =
    hasCacheParts &&
    (totalTokens === undefined || totalTokens >= input + output + extraRead + extraWrite);

  const totalInput = exclusive ? input + extraRead + extraWrite : input;
  return {
    input: totalInput,
    output,
    ...(cachedRead !== undefined
      ? { cachedInput: exclusive ? cachedRead : Math.min(cachedRead, totalInput) }
      : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0
      ? { cacheWrite: exclusive ? cacheWrite : Math.min(cacheWrite, totalInput) }
      : {}),
  };
}
