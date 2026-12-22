export interface ParsedOpenAIUsage {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite?: number;
}

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const asObj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Extracts cached read tokens across OpenAI Chat/Responses and OpenAI-compatible gateways
 * (OpenAI, DeepSeek prompt_cache_hit_tokens, Anthropic/New-API cache_read_input_tokens, etc.).
 */
export function extractOpenAICachedInput(usage: unknown): number | undefined {
  const u = asObj(usage);
  if (!u) return undefined;
  const promptDetails = asObj(u.prompt_tokens_details);
  const inputDetails = asObj(u.input_tokens_details);
  return (
    finiteNonNegative(promptDetails?.cached_tokens) ??
    finiteNonNegative(inputDetails?.cached_tokens) ??
    finiteNonNegative(u.prompt_cache_hit_tokens) ??
    finiteNonNegative(u.cache_read_input_tokens) ??
    finiteNonNegative(u.cached_tokens) ??
    finiteNonNegative(u.cached_prompt_tokens)
  );
}

/**
 * Extracts cache creation / write tokens across OpenAI-compatible gateways
 * (Anthropic-via-OpenAI, New API, OpenRouter, etc.).
 */
export function extractOpenAICacheWrite(usage: unknown): number | undefined {
  const u = asObj(usage);
  if (!u) return undefined;
  const promptDetails = asObj(u.prompt_tokens_details);
  const inputDetails = asObj(u.input_tokens_details);
  const raw =
    finiteNonNegative(promptDetails?.cache_write_tokens) ??
    finiteNonNegative(inputDetails?.cache_write_tokens) ??
    finiteNonNegative(u.cache_creation_input_tokens) ??
    finiteNonNegative(u.cache_write_tokens);
  return raw !== undefined && raw > 0 ? raw : undefined;
}

/**
 * Parses one Chat Completions usage envelope into normalized Usage.
 */
export function parseOpenAIChatUsage(usage: unknown): ParsedOpenAIUsage | null {
  const u = asObj(usage);
  if (!u) return null;
  const cachedInput = extractOpenAICachedInput(u);
  const cacheWrite = extractOpenAICacheWrite(u);
  return {
    input: finiteNonNegative(u.prompt_tokens) ?? finiteNonNegative(u.input_tokens) ?? 0,
    output: finiteNonNegative(u.completion_tokens) ?? finiteNonNegative(u.output_tokens) ?? 0,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/**
 * Merges a streaming usage chunk with a previously observed chunk so a trailing
 * summary chunk that omits cache details never wipes out already-reported cache metrics.
 */
export function mergeStreamingOpenAIUsage(
  previous: ParsedOpenAIUsage | null,
  incoming: ParsedOpenAIUsage | null,
): ParsedOpenAIUsage | null {
  if (!incoming) return previous;
  if (!previous) return incoming;
  return {
    input: incoming.input > 0 ? incoming.input : previous.input,
    output: incoming.output > 0 ? incoming.output : previous.output,
    ...(incoming.cachedInput !== undefined
      ? { cachedInput: incoming.cachedInput }
      : previous.cachedInput !== undefined
        ? { cachedInput: previous.cachedInput }
        : {}),
    ...(incoming.cacheWrite !== undefined
      ? { cacheWrite: incoming.cacheWrite }
      : previous.cacheWrite !== undefined
        ? { cacheWrite: previous.cacheWrite }
        : {}),
  };
}
