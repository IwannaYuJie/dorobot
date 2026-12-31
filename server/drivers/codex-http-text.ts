import type { TextGenerationOptions, TextGenerationUsage } from "../contracts.ts";

export interface CodexHttpTextInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  options?: TextGenerationOptions;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 512_000;
const MAX_SSE_TEXT_BYTES = 256_000;
const MAX_SSE_WIRE_BYTES = 8 * 1024 * 1024;

function extractUsage(usage: unknown, model: string): TextGenerationUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const input = num(u.input_tokens) ?? num(u.prompt_tokens);
  const output = num(u.output_tokens) ?? num(u.completion_tokens);
  const cached = num((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens)
    ?? num((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  if (input === undefined && output === undefined) return undefined;
  return {
    model,
    input,
    output,
    ...(cached !== undefined ? { cachedInput: cached } : {}),
  };
}

function parseResponsesJson(payload: unknown, model: string): { text: string; usage?: TextGenerationUsage } {
  if (!payload || typeof payload !== "object") throw new Error("Codex HTTP response was not a JSON object");
  const obj = payload as Record<string, unknown>;
  const output = Array.isArray(obj.output) ? obj.output : [];
  for (const item of output) {
    if (item && typeof item === "object" && (item as Record<string, unknown>).type === "function_call") {
      throw new Error("Codex HTTP text call returned unexpected tool call");
    }
  }
  let text = typeof obj.output_text === "string" ? obj.output_text : "";
  if (!text) {
    const parts: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if ((b.type === "output_text" || b.type === "text") && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
    }
    text = parts.join("");
  }
  return { text: text.trim(), usage: extractUsage(obj.usage, model) };
}

interface SseParseState {
  deltaText: string;
  deltaBytes: number;
  completedPayload: unknown;
}

function consumeSseLine(line: string, state: SseParseState): void {
  if (!line.startsWith("data:")) return;
  const data = line.slice(5).trim();
  if (!data || data === "[DONE]") return;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return;
  }
  if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
    state.deltaBytes += Buffer.byteLength(event.delta);
    if (state.deltaBytes > MAX_SSE_TEXT_BYTES) {
      throw new Error("Codex HTTP text response exceeded size limit");
    }
    state.deltaText += event.delta;
  } else if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
    const item = event.item as Record<string, unknown> | undefined;
    if (item?.type === "function_call") {
      throw new Error("Codex HTTP text call returned unexpected tool call");
    }
  } else if (event.type === "response.completed" && event.response) {
    state.completedPayload = event.response;
  } else if (event.type === "error") {
    const msg = (event.error as Record<string, unknown> | undefined)?.message ?? event.message ?? "stream error";
    throw new Error(`Codex HTTP responses stream error: ${String(msg)}`);
  }
}

function finalizeSseState(state: SseParseState, model: string): { text: string; usage?: TextGenerationUsage } {
  if (state.completedPayload) {
    const parsed = parseResponsesJson(state.completedPayload, model);
    if (Buffer.byteLength(parsed.text) > MAX_SSE_TEXT_BYTES) {
      throw new Error("Codex HTTP text response exceeded size limit");
    }
    return { text: parsed.text || state.deltaText.trim(), usage: parsed.usage };
  }
  return { text: state.deltaText.trim() };
}

function parseResponsesSse(raw: string, model: string): { text: string; usage?: TextGenerationUsage } {
  const state: SseParseState = { deltaText: "", deltaBytes: 0, completedPayload: undefined };
  for (const line of raw.split(/\r?\n/)) {
    consumeSseLine(line, state);
  }
  return finalizeSseState(state, model);
}

async function readBoundedResponse(
  response: Response,
  model: string,
): Promise<{ ok: boolean; status: number; parsed?: { text: string; usage?: TextGenerationUsage }; errorText?: string }> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const declaredSse = contentType.includes("text/event-stream");

  if (!response.body || typeof response.body.getReader !== "function") {
    const body = await response.text();
    const looksSse = declaredSse || body.trimStart().startsWith("event:") || body.trimStart().startsWith("data:");
    if (!looksSse && Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
      throw new Error("Codex HTTP text response exceeded size limit");
    }
    if (looksSse && Buffer.byteLength(body) > MAX_SSE_WIRE_BYTES) {
      throw new Error("Codex HTTP text response exceeded size limit");
    }
    if (!response.ok) return { ok: false, status: response.status, errorText: body.slice(0, 300) };
    return {
      ok: true,
      status: response.status,
      parsed: looksSse ? parseResponsesSse(body, model) : parseResponsesJson(JSON.parse(body), model),
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let mode: "unknown" | "sse" | "json" = declaredSse && response.ok ? "sse" : "unknown";
  let wireBytes = 0;
  let buffered = "";
  const sseState: SseParseState = { deltaText: "", deltaBytes: 0, completedPayload: undefined };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      wireBytes += value.byteLength;
      const chunk = decoder.decode(value, { stream: true });

      if (!response.ok) {
        if (buffered.length < 300) buffered += chunk;
        if (wireBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
        continue;
      }

      let appended = false;
      if (mode === "unknown") {
        buffered += chunk;
        appended = true;
        const trimmed = buffered.trimStart();
        if (trimmed.length >= 6) {
          mode = trimmed.startsWith("event:") || trimmed.startsWith("data:") ? "sse" : "json";
        }
      }

      if (mode === "sse") {
        if (wireBytes > MAX_SSE_WIRE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("Codex HTTP text response exceeded size limit");
        }
        const combined = appended ? buffered : buffered + chunk;
        const lines = combined.split(/\r?\n/);
        buffered = lines.pop() ?? "";
        for (const line of lines) consumeSseLine(line, sseState);
      } else {
        if (wireBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("Codex HTTP text response exceeded size limit");
        }
        if (!appended) buffered += chunk;
      }
    }

    const tail = decoder.decode();
    if (!response.ok) {
      return { ok: false, status: response.status, errorText: (buffered + tail).slice(0, 300) };
    }
    buffered += tail;
    if (mode === "unknown") {
      const trimmed = buffered.trimStart();
      mode = trimmed.startsWith("event:") || trimmed.startsWith("data:") ? "sse" : "json";
    }
    if (mode === "sse") {
      for (const line of buffered.split(/\r?\n/)) consumeSseLine(line, sseState);
      return { ok: true, status: response.status, parsed: finalizeSseState(sseState, model) };
    }
    return { ok: true, status: response.status, parsed: parseResponsesJson(JSON.parse(buffered), model) };
  } finally {
    reader.releaseLock();
  }
}

export function codexEndpointText(baseUrl: string, direct: boolean, environment: Record<string, string>,
  defaultModel: string, prompt: string, options: TextGenerationOptions) {
  const apiKey = direct ? environment.OPENMAUSBOT_CODEX_API_KEY : environment.OPENMAUSBOT_COMPANY_API_KEY;
  if (!apiKey) {
    throw new Error(direct
      ? "Direct API key is missing for this Codex endpoint."
      : "Company model access is unavailable. Reconnect your organization; personal billing will not be used.");
  }
  const model = options.model ?? options.fallback?.model ?? defaultModel;
  if (!model) throw new Error("Codex endpoint has no model configured for lightweight text generation.");
  return runCodexHttpText({ baseUrl, apiKey, model, prompt, options });
}

/** Lightweight tool-free HTTP POST /responses call for routed/CPA Codex endpoints without spawning CLI processes. */
export async function runCodexHttpText(input: CodexHttpTextInput): Promise<string> {
  const { options } = input;
  const timeoutMs = input.timeoutMs ?? options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const fetcher = input.fetchImpl ?? fetch;
  const url = `${input.baseUrl.replace(/\/+$/, "")}/responses`;

  const response = await fetcher(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.apiKey}`,
    },
    body: JSON.stringify({
      model: input.model,
      input: [{ role: "user", content: input.prompt }],
      tools: [],
      reasoning: { effort: "low" },
      store: false,
      stream: false,
    }),
    signal,
  });

  const result = await readBoundedResponse(response, input.model);
  if (!result.ok) {
    throw new Error(`Codex HTTP responses failed (${result.status}): ${result.errorText ?? ""}`);
  }
  const parsed = result.parsed!;

  if (!parsed.text) {
    throw new Error("Codex HTTP responses returned empty text");
  }
  if (parsed.usage) {
    options?.onUsage?.(parsed.usage);
  }
  return parsed.text;
}
