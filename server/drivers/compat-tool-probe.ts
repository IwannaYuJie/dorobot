import type { CompatToolProbe } from "../../shared/compat-tool-probe.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { FETCH_LIMIT_MS, fetchPastLimit } from "./openai-chat-fetch.ts";

interface Connection {
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  requestBody(model: string, messages: OpenAIChatMessage[], stream: boolean): Record<string, unknown>;
}

const sample = {
  type: "function",
  function: {
    name: "sample_echo", description: "Return the sample word. This example has no side effects.",
    parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false },
  },
};

interface Reply {
  error?: unknown;
  choices?: Array<{ finish_reason?: string; message?: {
    content?: unknown; function_call?: unknown;
    tool_calls?: Array<{ type?: string; function?: { name?: string; arguments?: unknown } }>;
  } }>;
}

function classify(reply: Reply): CompatToolProbe {
  const choice = reply?.choices?.[0];
  const message = choice?.message;
  if (reply?.error || !message || (choice.finish_reason !== "stop" && choice.finish_reason !== "tool_calls")) {
    return { status: "failed", reason: "incomplete" };
  }
  const calls = message.tool_calls;
  if (choice.finish_reason === "stop" && !message.function_call && (calls == null || (Array.isArray(calls) && !calls.length))
      && typeof message.content === "string" && message.content.trim()) return { status: "text" };
  const call = Array.isArray(calls) && calls.length === 1 ? calls[0] : undefined;
  if (choice.finish_reason === "tool_calls" && call?.type === "function" && call.function?.name === sample.function.name
      && typeof call.function.arguments === "string") {
    try {
      const args = JSON.parse(call.function.arguments);
      if (args?.word === "ping" && Object.keys(args).length === 1) return { status: "tool" };
    } catch { return { status: "failed", reason: "invalid-call" }; }
  }
  return { status: "failed", reason: "invalid-call" };
}

export async function probeCompatTool(connection: Connection, model: string): Promise<CompatToolProbe> {
  if (!connection.apiKey) return { status: "failed", reason: "configuration" };
  const signal = AbortSignal.timeout(connection.timeoutMs);
  try {
    const body = connection.requestBody(model, [{ role: "user", content: 'Call sample_echo once with word "ping".' }], false);
    const send = connection.timeoutMs > FETCH_LIMIT_MS ? fetchPastLimit : fetch;
    const response = await send(`${connection.apiUrl}/chat/completions`, {
      method: "POST", signal,
      headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, tools: [sample], max_tokens: 96 }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: "failed", reason: "request" };
    }
    const result = await response.json() as Reply;
    signal.throwIfAborted();
    return classify(result);
  } catch {
    return { status: "failed", reason: signal.aborted ? "timeout" : "request" };
  }
}
