import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { mergeStreamingOpenAIUsage, parseOpenAIChatUsage } from "./drivers/openai-usage-parse.ts";
import { PiRunUsage } from "./drivers/pi-usage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { appendUsage, flushUsageLedger, readUsage } from "./usage-ledger.ts";
import { createTraceRecorder } from "./usage-trace/recorder.ts";
import { flushSpans } from "./usage-trace/spans.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await flushSpans(dir);
    await removeTempDir(dir);
  }
});

describe("usage cache anomaly fixes", () => {
  it("extracts cachedInput and cacheWrite across OpenAI-compat gateway dialects", () => {
    expect(parseOpenAIChatUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800 }))
      .toEqual({ input: 1000, output: 50, cachedInput: 800 });
    expect(parseOpenAIChatUsage({ prompt_tokens: 1200, completion_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 300 }))
      .toEqual({ input: 1200, output: 40, cachedInput: 900, cacheWrite: 300 });
    expect(parseOpenAIChatUsage({ prompt_tokens: 500, completion_tokens: 20, cached_tokens: 0 }))
      .toEqual({ input: 500, output: 20, cachedInput: 0 });
    expect(parseOpenAIChatUsage({ prompt_tokens: 500, completion_tokens: 20 }))
      .toEqual({ input: 500, output: 20 });
  });

  it("preserves previously parsed cache fields when a later SSE usage chunk omits them", () => {
    const first = parseOpenAIChatUsage({ prompt_tokens: 2000, completion_tokens: 10, prompt_cache_hit_tokens: 1500, cache_creation_input_tokens: 200 });
    const trailing = parseOpenAIChatUsage({ prompt_tokens: 2000, completion_tokens: 80 });
    expect(mergeStreamingOpenAIUsage(first, trailing)).toEqual({
      input: 2000,
      output: 80,
      cachedInput: 1500,
      cacheWrite: 200,
    });
  });



  it("records cacheWrite for claudeAgent turns in TraceRecorder and usage ledger", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-cache-write-"));
    dirs.push(dataDir);
    const recorder = createTraceRecorder({ dataDir });
    const base = { eventId: "e1", createdAt: "2026-11-29T10:00:00.000Z", provider: "claudeAgent", threadId: "t-1", turnId: "turn-1" };
    recorder.observe({ ...base, type: "turn.started" });
    recorder.observe({
      ...base,
      eventId: "e2",
      createdAt: "2026-11-29T10:00:02.000Z",
      type: "thread.token-usage.updated",
      itemId: "msg-1",
      input: 109491,
      output: 6871,
      cachedInput: 109483,
      cacheWrite: 41432,
      contextTokens: 150923,
    });
    recorder.observe({
      ...base,
      eventId: "e3",
      createdAt: "2026-11-29T10:00:03.000Z",
      type: "turn.completed",
      ok: true,
      usage: { input: 150923, output: 6871, cachedInput: 109483, cacheWrite: 41432 },
    });
    const settled = recorder.settle("t-1");
    expect(settled.cacheWrite).toBe(41432);
    expect(settled.usageStatus).toBe("complete");

    await appendUsage(dataDir, {
      at: "2026-11-29T10:00:03.000Z",
      botId: "b1",
      botName: "Claude",
      threadId: "t-1",
      instanceId: "claude",
      driverKind: "claudeAgent",
      model: "claude-opus-5-5",
      input: 150923,
      output: 6871,
      cachedInput: 109483,
      cacheWrite: settled.cacheWrite,
      costUsd: 0.49,
      trigger: { kind: "user", label: "Chrome" },
    });
    await flushUsageLedger(dataDir);
    const rows = readUsage(dataDir, { from: new Date("2026-11-29T00:00:00Z"), to: new Date("2026-11-29T23:59:59Z") });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cacheWrite).toBe(41432);
  });

  it("tracks cacheWrite in PiRunUsage", () => {
    const pi = new PiRunUsage();
    pi.endTurn({ input: 100, output: 20, cacheRead: 800, cacheWrite: 150 });
    expect(pi.usage).toEqual({ input: 1050, output: 20, cachedInput: 800, cacheWrite: 150 });
  });


});
