// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatsSnapshot } from "../../shared/session-stats";
import {
  applyAuthoritativeSessionStats,
  clearSessionStatsStoreForTest,
  getThreadSessionStatsSnapshot,
  handleSessionStatsFrame,
  noteSessionStatsRuntimeEvent,
  resetThreadSessionStatsBaseline,
  resetThreadSessionStatsOnFreshStart,
  setSessionStatsClockForTest,
  useSessionStats,
} from "./session-stats";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function snap(messageTokens: number): SessionStatsSnapshot {
  const fixed = 5000;
  const windowTokens = 128_000;
  const usedTokens = fixed + messageTokens;
  return {
    threadId: "th-single",
    botId: "bot-chief",
    groupId: null,
    model: "gpt-6.1-sol",
    busy: false,
    activeTurnId: null,
    activeStepStartedAt: null,
    activeFirstTokenAt: null,
    updatedAt: Date.now(),
    timing: {
      turns: 2,
      steps: 4,
      modelDurationMs: 1000,
      toolDurationMs: 100,
      generationDurationMs: 500,
      avgTtftMs: 250,
      lastTtftMs: 200,
      ttftSamples: 2,
      outputTps: 80,
    },
    tokens: {
      totalTokens: 50_000,
      totalInputTokens: 45_000,
      uncachedInputTokens: 45_000,
      cachedReadTokens: 0,
      outputTokens: 5_000,
      reasoningTokens: 0,
      cacheHitPercent: 0,
    },
    context: {
      windowTokens,
      usedTokens,
      usedPercent: Math.round((usedTokens / windowTokens) * 100),
      systemPromptTokens: 3000,
      toolDefinitionTokens: 2000,
      messageTokens,
      exactWindowUsage: true,
    },
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  clearSessionStatsStoreForTest();
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
  }
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("session-stats reset on single-window fresh start", () => {
  it("immediately resets messageTokens to 0 and re-fetches stats on fresh start & compaction.fresh frame", async () => {
    let fetchCount = 0;
    let backendMsgTokens = 42_000;
    const fetchMock = vi.fn(async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(snap(backendMsgTokens)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    let latestCtxUsed = -1;
    let latestMsgTokens = -1;
    function Probe() {
      const s = useSessionStats({ threadId: "th-single", botId: "bot-chief" });
      latestCtxUsed = s.context.usedTokens;
      latestMsgTokens = s.context.messageTokens;
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Probe)));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(fetchCount).toBe(1);
    expect(latestMsgTokens).toBe(42_000);
    expect(latestCtxUsed).toBe(47_000);

    // Trigger immediate fresh-start reset (before backend HTTP response settles)
    backendMsgTokens = 0;
    act(() => resetThreadSessionStatsOnFreshStart("th-single", { botId: "bot-chief" }));
    expect(latestMsgTokens).toBe(0);
    expect(latestCtxUsed).toBe(5000);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(fetchCount).toBe(2);

    // Trigger via WS compaction.fresh message frame as well
    act(() => handleSessionStatsFrame({
      kind: "message",
      threadId: "th-single",
      message: {
        id: "m-fresh",
        who: "bot",
        kind: "compaction",
        compaction: {
          coveredCount: 10,
          coveredTokens: 42000,
          at: Date.now(),
          fresh: true,
        },
        text: "",
        at: Date.now(),
      },
    }));
    expect(fetchCount).toBe(3);
    expect(latestMsgTokens).toBe(0);
  });

  it("prevents token double-counting, diffs Codex cumulative output, compensates clock skew, avoids fake busy, and keeps getSnapshot pure", () => {
    let clientNow = 1_700_000_000_000;
    const serverSkewMs = -120_000;
    setSessionStatsClockForTest(() => clientNow);

    const threadId = "t-hardened";
    applyAuthoritativeSessionStats({
      threadId,
      botId: "b1",
      groupId: null,
      model: "codex/gpt-5",
      busy: false,
      activeTurnId: null,
      activeStepStartedAt: null,
      activeFirstTokenAt: null,
      updatedAt: clientNow + serverSkewMs,
      timing: {
        turns: 1,
        steps: 1,
        modelDurationMs: 2_000,
        toolDurationMs: 0,
        generationDurationMs: 1_000,
        avgTtftMs: 500,
        lastTtftMs: 500,
        ttftSamples: 1,
        outputTps: 100,
      },
      tokens: {
        totalTokens: 10_100,
        totalInputTokens: 10_000,
        uncachedInputTokens: 2_000,
        cachedReadTokens: 8_000,
        outputTokens: 100,
        reasoningTokens: 20,
        cacheHitPercent: 80,
      },
      context: {
        usedTokens: 10_000,
        windowTokens: 128_000,
        usedPercent: 8,
        systemPromptTokens: 2_000,
        toolDefinitionTokens: 1_000,
        messageTokens: 7_000,
        exactWindowUsage: true,
      },
    });

    // Late delta after authoritative idle snapshot must NOT spawn a phantom busy tracker
    noteSessionStatsRuntimeEvent({
      eventId: "late-delta",
      provider: "codex",
      createdAt: new Date(clientNow).toISOString(),
      type: "content.delta",
      threadId,
      turnId: "old-turn",
      streamKind: "assistant_text",
      delta: "stale chunk",
    });
    expect(getThreadSessionStatsSnapshot(threadId).busy).toBe(false);

    // Pure getSnapshot returns exact same reference even as client clock advances
    const snapA = getThreadSessionStatsSnapshot(threadId);
    clientNow += 5_000;
    const snapB = getThreadSessionStatsSnapshot(threadId);
    expect(snapA).toBe(snapB);

    // Turn 2: authoritative snapshot + runtime event must NOT double-count input/cached/reasoning
    noteSessionStatsRuntimeEvent({
      eventId: "t2-start",
      provider: "codex",
      createdAt: new Date(clientNow).toISOString(),
      type: "turn.started",
      threadId,
      turnId: "turn-2",
    });
    clientNow += 1_000;
    applyAuthoritativeSessionStats({
      threadId,
      botId: "b1",
      groupId: null,
      model: "codex/gpt-5",
      busy: true,
      activeTurnId: "turn-2",
      activeStepStartedAt: clientNow + serverSkewMs - 1_000,
      activeFirstTokenAt: null,
      updatedAt: clientNow + serverSkewMs,
      timing: {
        turns: 2,
        steps: 2,
        modelDurationMs: 3_000,
        toolDurationMs: 0,
        generationDurationMs: 1_500,
        avgTtftMs: 500,
        lastTtftMs: 500,
        ttftSamples: 1,
        outputTps: 100,
      },
      tokens: {
        totalTokens: 15_150,
        totalInputTokens: 15_000,
        uncachedInputTokens: 3_000,
        cachedReadTokens: 12_000,
        outputTokens: 150,
        reasoningTokens: 30,
        cacheHitPercent: 80,
      },
      context: {
        usedTokens: 15_000,
        windowTokens: 128_000,
        usedPercent: 12,
        systemPromptTokens: 2_000,
        toolDefinitionTokens: 1_000,
        messageTokens: 12_000,
        exactWindowUsage: true,
      },
    });
    noteSessionStatsRuntimeEvent({
      eventId: "t2-usage",
      provider: "codex",
      createdAt: new Date(clientNow).toISOString(),
      type: "thread.token-usage.updated",
      threadId,
      turnId: "turn-2",
      input: 15_000,
      cachedInput: 12_000,
      output: 150,
      reasoning: 30,
    });
    const duringTurn = getThreadSessionStatsSnapshot(threadId);
    expect(duringTurn.tokens.totalInputTokens).toBe(15_000);
    expect(duringTurn.tokens.cachedReadTokens).toBe(12_000);
    expect(duringTurn.tokens.reasoningTokens).toBe(30);
    expect(duringTurn.tokens.outputTokens).toBe(150);
    expect(getThreadSessionStatsSnapshot(threadId, { busy: false }).busy).toBe(false);

    // Turn 3 diffs Codex cumulative output (220 - 150 = +70, not +220)
    clientNow += 1_000;
    noteSessionStatsRuntimeEvent({
      eventId: "t3-start",
      provider: "codex",
      createdAt: new Date(clientNow).toISOString(),
      type: "turn.started",
      threadId,
      turnId: "turn-3",
    });
    noteSessionStatsRuntimeEvent({
      eventId: "t3-usage",
      provider: "codex",
      createdAt: new Date(clientNow).toISOString(),
      type: "thread.token-usage.updated",
      threadId,
      turnId: "turn-3",
      input: 20_000,
      cachedInput: 16_000,
      output: 220,
      reasoning: 40,
    });
    expect(getThreadSessionStatsSnapshot(threadId).tokens.outputTokens).toBe(220);

    setSessionStatsClockForTest(null);
  });

  it("optimistically clears cache hit on topic switch and applies server snapshot on baseline reset", async () => {
    const base = snap(42_000);
    base.tokens.cacheHitPercent = 84;
    base.tokens.cachedReadTokens = 37_800;
    base.tokens.uncachedInputTokens = 7_200;
    applyAuthoritativeSessionStats(base);

    const resetResponse = snap(42_000);
    resetResponse.tokens = {
      totalTokens: 0,
      totalInputTokens: 0,
      uncachedInputTokens: 0,
      cachedReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheHitPercent: null,
      scope: { reason: "reset", windowTurns: 20, includedTurns: 0, resetAt: 1_700_000_001_000, freshStartAt: null },
      lifetime: { ...base.tokens },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/stats/reset") && init?.method === "POST") {
        return new Response(JSON.stringify(resetResponse), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(base), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Fresh start optimistically clears current-scope tokens while retaining lifetime
    resetThreadSessionStatsOnFreshStart("th-single", { botId: "bot-chief" });
    const afterTopic = getThreadSessionStatsSnapshot("th-single");
    expect(afterTopic.tokens.cacheHitPercent).toBeNull();
    expect(afterTopic.tokens.totalTokens).toBe(0);
    expect(afterTopic.tokens.scope?.reason).toBe("topic");
    expect(afterTopic.tokens.lifetime?.totalTokens).toBe(50_000);

    // Manual baseline reset applies authoritative response from POST /stats/reset
    const result = await resetThreadSessionStatsBaseline("th-single", { botId: "bot-chief" });
    expect(result?.tokens.scope?.reason).toBe("reset");
    const afterReset = getThreadSessionStatsSnapshot("th-single");
    expect(afterReset.tokens.cacheHitPercent).toBeNull();
    expect(afterReset.tokens.scope?.reason).toBe("reset");
    expect(afterReset.tokens.lifetime?.cacheHitPercent).toBe(84);
  });
});
