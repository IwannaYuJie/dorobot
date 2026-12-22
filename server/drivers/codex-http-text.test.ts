import { expect, it, vi } from "vitest";
import { runCodexHttpText } from "./codex-http-text.ts";

it("posts a tool-free low-effort /responses request and reports usage from JSON response", async () => {
  const usages: unknown[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe("https://codex-direct.example.com/v1/responses");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: "codex/gpt-6.1-terra",
      tools: [],
      reasoning: { effort: "low" },
      store: false,
      stream: false,
    });
    return new Response(JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text: "1 当前目标\n完成压缩升级" }] }],
      usage: { input_tokens: 320, output_tokens: 180, input_tokens_details: { cached_tokens: 64 } },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const text = await runCodexHttpText({
    baseUrl: "https://codex-direct.example.com/v1/",
    apiKey: "test-key",
    model: "codex/gpt-6.1-terra",
    prompt: "总结对话",
    options: { onUsage: (u) => usages.push(u) },
    fetchImpl,
  });

  expect(text).toBe("1 当前目标\n完成压缩升级");
  expect(usages).toEqual([{ model: "codex/gpt-6.1-terra", input: 320, output: 180, cachedInput: 64 }]);
});

it("parses SSE responses and rejects unexpected tool calls", async () => {
  const sseFetch = vi.fn(async () => new Response([
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"中文摘要"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"中文摘要完整"}]}],"usage":{"input_tokens":100,"output_tokens":50}}}',
  ].join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;

  expect(await runCodexHttpText({
    baseUrl: "https://codex-direct.example.com/v1",
    apiKey: "test-key",
    model: "codex/gpt-6.1-terra",
    prompt: "总结",
    fetchImpl: sseFetch,
  })).toBe("中文摘要完整");

  const toolFetch = vi.fn(async () => new Response(JSON.stringify({
    output: [{ type: "function_call", name: "shell", arguments: "{}" }],
  }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

  await expect(runCodexHttpText({
    baseUrl: "https://codex-direct.example.com/v1",
    apiKey: "test-key",
    model: "codex/gpt-6.1-terra",
    prompt: "总结",
    fetchImpl: toolFetch,
  })).rejects.toThrow(/unexpected tool call/);
});


it("streams large SSE responses over 512KB wire size without false truncation while capping oversized JSON", async () => {
  const events: string[] = [];
  for (let i = 0; i < 4_500; i++) {
    events.push(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "中", sequence_number: i, item_id: "msg_1234567890abcdef" })}\n\n`);
  }
  const sseBody = events.join("") + `data: [DONE]\n\n`;
  expect(Buffer.byteLength(sseBody)).toBeGreaterThan(550_000);

  const sseText = await runCodexHttpText({
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    model: "gpt-test",
    prompt: "summarize",
    fetchImpl: async () => new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  expect(sseText).toHaveLength(4_500);

  const hugeJson = JSON.stringify({ output_text: "a".repeat(600_000) });
  await expect(runCodexHttpText({
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    model: "gpt-test",
    prompt: "summarize",
    fetchImpl: async () => new Response(hugeJson, { status: 200, headers: { "content-type": "application/json" } }),
  })).rejects.toThrow("exceeded size limit");
});
