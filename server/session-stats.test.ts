import { appendFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync , readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatsSnapshot } from "../shared/session-stats.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createSessionStatsRoutes, type SessionStatsOwner } from "./routes/session-stats.ts";
import { PASS, type RouteContext } from "./routes/table.ts";
import { estimateTextTokens, SessionStatsEngine, type SessionStatsTarget } from "./session-stats.ts";

const origin = Date.parse("2026-11-18T00:00:00Z");
const threadId = "thread-1";
const target = { botId: "bot-1", groupId: null, model: "fixture" } satisfies SessionStatsTarget;
const active = () => target;
const encode = (...events: RuntimeEvent[]) => events.map((event) => JSON.stringify(event) + "\n").join("");

type StampedFields = "eventId" | "createdAt" | "threadId" | "provider";
type EventFields<T extends RuntimeEvent = RuntimeEvent> = T extends RuntimeEvent
  ? Omit<T, StampedFields> & Partial<Pick<T, StampedFields>> : never;

let serial = 0;
function frame(ms: number, event: EventFields): RuntimeEvent {
  return {
    eventId: `event-${++serial}`, createdAt: new Date(origin + ms).toISOString(), threadId, provider: "geminiAgent",
    turnId: "turn-a", ...event,
  };
}

const start = (ms: number, turnId = "turn-a") => frame(ms, { type: "turn.started", turnId });
const finish = (ms: number, turnId = "turn-a") => frame(ms, { type: "turn.completed", turnId, ok: true });
const delta = (ms: number, text = "reply") => frame(ms, { type: "content.delta", streamKind: "assistant_text", delta: text });
const toolStart = (ms: number, itemId: string) => frame(ms, { type: "item.started", itemType: "tool", itemId });
const toolEnd = (ms: number, itemId: string) => frame(ms, { type: "item.completed", itemType: "tool", itemId, ok: true });

let dataDir: string;
let log: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "session-stats-"));
  mkdirSync(join(dataDir, "events"));
  log = join(dataDir, "events", `${threadId}.ndjson`);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

function engine(): SessionStatsEngine {
  return new SessionStatsEngine({ dataDir });
}

function write(...events: RuntimeEvent[]): void {
  writeFileSync(log, encode(...events));
}

describe("session usage", () => {


  it.each(["claudeAgent", "claude"])("aggregates distinct %s calls, replacing repeated snapshots of the same call", async (provider) => {
    const usage = (ms: number, itemId: string, input: number, output: number, cachedInput: number) =>
      frame(ms, { type: "thread.token-usage.updated", provider, itemId, input, output, cachedInput, contextTokens: input });
    write(
      frame(0, { type: "turn.started", provider }),
      usage(100, "call-1", 10_000, 15, 7_000),
      usage(200, "call-1", 10_000, 60, 7_000),
      usage(300, "call-1", 10_000, 15, 7_000),
      frame(350, { type: "thread.token-usage.updated", provider, input: 10_000, output: 60 }),
      usage(400, "call-2", 12_000, 20, 10_000),
      frame(500, { type: "turn.completed", provider, ok: true, usage: { input: 22_000, output: 80 } }),
    );

    const result = await engine().snapshot(threadId, active);
    expect(result.tokens).toMatchObject({ totalInputTokens: 22_000, cachedReadTokens: 17_000, outputTokens: 80, cacheHitPercent: 77 });
    expect(result.context.usedTokens).toBe(12_000);
  });

  it("uses distinct call IDs on compatible engines and preserves the final summary fallback", async () => {
    write(
      frame(25, { type: "thread.token-usage.updated", provider: "openai-responses", itemId: "call-1", input: 20, output: 4 }),
      frame(50, { type: "thread.token-usage.updated", provider: "openai-responses", itemId: "call-2", input: 30, output: 8 }),
      frame(75, { type: "thread.token-usage.updated", provider: "openai-responses", input: 50, output: 12 }),
      frame(100, { type: "turn.completed", provider: "openai-responses", ok: true, usage: { input: 50, output: 12 } }),
      frame(150, { type: "turn.completed", provider: "openai-responses", turnId: "legacy", ok: true, usage: { input: 10, cachedInput: 5, output: 2 } }),
    );
    expect((await engine().snapshot(threadId, active)).tokens).toMatchObject({ totalInputTokens: 60, outputTokens: 14, cachedReadTokens: 5 });
  });

  it("differences Codex across turns and restarts, preserving optional counters across missing fields", async () => {
    const usage = (ms: number, turnId: string, input: number, output: number, cachedInput?: number, reasoning?: number) =>
      frame(ms, { type: "thread.token-usage.updated", provider: "codex", turnId, input, output, cachedInput, reasoning, contextTokens: 100 });
    write(
      frame(0, { type: "session.started", provider: "codex", sessionId: "old" }),
      usage(100, "turn-a", 800, 20, 400, 10),
      usage(200, "turn-a", 1_000, 35),
      usage(300, "turn-b", 1_800, 70, 1_000, 20),
      usage(400, "turn-b", 0, 0),
      usage(500, "turn-c", 250, 15, 100, 5),
      frame(600, { type: "session.started", provider: "codex", sessionId: "new-id" }),
      usage(700, "turn-d", 2_000, 40, 1_200, 10),
      usage(800, "turn-d", 2_000, 40, 1_200, 10),
    );

    const result = await engine().snapshot(threadId, active);
    expect(result.tokens).toMatchObject({ totalInputTokens: 4_050, cachedReadTokens: 2_300, outputTokens: 125, reasoningTokens: 35, cacheHitPercent: 57 });
    expect(result.context.usedTokens).toBe(100);
  });

  it("bounds cached reads to total input and leaves zero-input rates null", async () => {
    const stats = engine();
    expect((await stats.snapshot(threadId, active)).tokens.cacheHitPercent).toBeNull();
    write(frame(100, { type: "thread.token-usage.updated", input: 10, cachedInput: 30, output: 0 }));
    expect((await stats.snapshot(threadId, active)).tokens).toMatchObject({
      totalInputTokens: 10, cachedReadTokens: 10, uncachedInputTokens: 0, cacheHitPercent: 100,
    });
  });
});

describe("session timing", () => {
  it("unions parallel tools and overlapping approvals, excludes approval time from TTFT, and computes streaming TPS", async () => {
    const ask = (ms: number, requestId: string) => frame(ms, { type: "request.opened", requestType: "permission", requestId, tool: "test", summary: "fixture" });
    const answer = (ms: number, requestId: string) => frame(ms, { type: "request.resolved", requestId, behavior: "allow", source: "user" });
    write(
      start(0), ask(100, "approval-before-token"), answer(400, "approval-before-token"),
      delta(600), ask(1_000, "approval-overlaps-tools"), toolStart(1_500, "tool-a"),
      ask(1_800, "approval-inside-tools"), toolStart(2_000, "tool-b"),
      answer(2_300, "approval-overlaps-tools"), toolEnd(3_500, "tool-a"),
      answer(4_000, "approval-inside-tools"), toolEnd(4_500, "tool-b"),
      frame(5_500, { type: "content.delta", streamKind: "reasoning_text", delta: "thinking" }), delta(6_500),
      frame(8_500, { type: "item.completed", itemType: "assistant_text", text: "final reply" }),
      frame(8_800, { type: "thread.token-usage.updated", input: 3_400, output: 340 }), finish(9_000),
    );

    expect((await engine().snapshot(threadId, active)).timing).toEqual({
      turns: 1, steps: 2, modelDurationMs: 5_200, toolDurationMs: 3_000, generationDurationMs: 3_400,
      avgTtftMs: 650, lastTtftMs: 1_000, ttftSamples: 2, outputTps: 100,
    });
  });

  it("counts 21 tool-only batches and the final non-streamed reply as 22 steps", async () => {
    const events = [start(0)];
    for (let i = 0; i < 21; i++) {
      events.push(toolStart(i * 1_000 + 100, `tool-${i}`), toolEnd(i * 1_000 + 200, `tool-${i}`));
    }
    events.push(
      frame(20_300, { type: "thread.token-usage.updated", input: 0, output: 0, contextTokens: 8_000 }),
      frame(21_000, { type: "item.completed", itemType: "assistant_text", text: "final" }),
      frame(21_500, { type: "thread.token-usage.updated", input: 5_000, output: 21 }),
      finish(22_000),
    );
    write(...events);
    expect((await engine().snapshot(threadId, active)).timing).toMatchObject({
      turns: 1, steps: 22, modelDurationMs: 19_900, toolDurationMs: 2_100, generationDurationMs: 0,
      lastTtftMs: 800, ttftSamples: 22, outputTps: null,
    });
  });

  it("leaves tool-only tails and synthetic provider text out of new steps", async () => {
    write(start(0), toolStart(10, "tool"), toolEnd(50, "tool"),
      frame(75, { type: "item.completed", itemType: "assistant_text", text: "provider error", synthetic: true }),
      frame(100, { type: "thread.token-usage.updated", input: 0, output: 0, contextTokens: 500 }),
      finish(200));
    expect((await engine().snapshot(threadId, active)).timing).toMatchObject({
      turns: 1, steps: 1, modelDurationMs: 160, toolDurationMs: 40, generationDurationMs: 0,
      ttftSamples: 1, outputTps: null,
    });
  });

  it("does not grow abandoned turns after restart and closes open tools at actual termination", async () => {
    write(start(0), toolStart(500, "pending"));
    const stats = new SessionStatsEngine({ dataDir, now: () => origin + 10_000 });
    const replayed = await stats.snapshot(threadId, active);
    expect(replayed.busy).toBe(false);
    expect(replayed.timing).toMatchObject({ modelDurationMs: 500, toolDurationMs: 0 });
    stats.observe(frame(1_500, { type: "runtime.error", message: "terminated", terminal: true }));
    const ended = await stats.snapshot(threadId, active);
    expect(ended.busy).toBe(false);
    expect(ended.timing).toMatchObject({ modelDurationMs: 500, toolDurationMs: 1_000 });
  });



  it("keeps simultaneous turn state independent", async () => {
    const stats = new SessionStatsEngine({ dataDir, now: () => origin + 1_000 });
    for (const event of [
      start(0), start(200, "turn-b"), delta(100),
      frame(300, { type: "content.delta", turnId: "turn-b", streamKind: "assistant_text", delta: "other" }),
      finish(400, "turn-b"),
    ]) stats.observe(event);
    const result = await stats.snapshot(threadId, active);
    expect(result).toMatchObject({ busy: true, activeTurnId: "turn-a", activeStepStartedAt: origin, activeFirstTokenAt: origin + 100 });
    expect(result.timing).toMatchObject({ turns: 2, steps: 2, ttftSamples: 2 });
  });
});

describe("context breakdown", () => {
  const emptyTarget: SessionStatsTarget = {
    ...target,
    catalog: { default: "fixture", options: [{ id: "fixture", label: "fixture", contextWindow: 262_144 }] },
    prompt: { soul: "系统提示", memory: "remember this", files: true, coordination: true, browser: true, customMcpCount: 1 },
  };

  it("returns a tool and system baseline for a blank direct or room conversation", () => {
    expect(estimateTextTokens("中Japanese")).toBe(3);
    const { context, timing } = engine().emptySnapshot(threadId, emptyTarget);
    expect(timing).toMatchObject({ turns: 0, steps: 0, avgTtftMs: null, lastTtftMs: null, outputTps: null });
    expect(context).toMatchObject({ windowTokens: 262_144, usedPercent: 4, toolDefinitionTokens: 7_700, messageTokens: 0, exactWindowUsage: false });
    expect(context.systemPromptTokens).toBeGreaterThan(3_650);
    expect(context.usedTokens).toBe(context.systemPromptTokens + context.toolDefinitionTokens);
    expect(engine().emptySnapshot(threadId, { ...emptyTarget, groupId: "room-1" }).groupId).toBe("room-1");
  });

  it("adds pending input to the last measured context and scales the baseline to close exactly", async () => {
    write(
      start(0), frame(500, { type: "thread.token-usage.updated", input: 0, output: 0, contextTokens: 1_000, contextWindow: 1_000 }),
      frame(700, { type: "thread.token-usage.updated", input: 8_000, output: 500 }), finish(900),
    );
    const messages: SessionStatsTarget["messages"] = () => [
      { at: origin + 100, text: "previous request", pendingInput: true },
      { at: origin + 800, text: "already generated", pendingInput: false },
      { at: origin + 950, text: "用户新输入", pendingInput: true },
    ];
    const { context } = await engine().snapshot(threadId, () => ({ ...emptyTarget, messages }));
    expect(context).toMatchObject({ usedTokens: 1_004, messageTokens: 4, usedPercent: 100, exactWindowUsage: true });
    expect(context.usedTokens).toBe(context.systemPromptTokens + context.toolDefinitionTokens + context.messageTokens);
  });

  it("uses latest call input when available and active-path estimates after native compaction", async () => {
    const stats = engine();
    const usage = frame(500, { type: "thread.token-usage.updated", input: 25_000, output: 300 });
    write(start(0), usage, finish(800));
    expect((await stats.snapshot(threadId, () => emptyTarget)).context).toMatchObject({ usedTokens: 25_000, exactWindowUsage: true });
    appendFileSync(log, encode(frame(900, { type: "context.compacted" })));
    const messages: SessionStatsTarget["messages"] = () => [{ at: origin + 900, text: "新消息", pendingInput: true }];
    expect((await stats.snapshot(threadId, () => ({ ...emptyTarget, messages }))).context).toMatchObject({ messageTokens: 3, exactWindowUsage: false });
  });
});

describe("event log and SSE", () => {
  it("tails partial NDJSON, ignores damaged records and deduplicates live frames appearing on disk", async () => {
    const first = start(0);
    const large = delta(500, "界".repeat(23_000));
    const serialized = Buffer.from(encode(large), "utf8");
    const split = serialized.length - 2;
    const stats = new SessionStatsEngine({ dataDir, now: () => origin + 800 });
    write(first);
    appendFileSync(log, "{bad}\n");
    appendFileSync(log, serialized.subarray(0, split));
    expect((await stats.snapshot(threadId, active)).timing).toMatchObject({ turns: 1, ttftSamples: 0 });
    stats.observe(first);
    stats.observe(large);
    appendFileSync(log, serialized.subarray(split));
    const usage = frame(900, { type: "thread.token-usage.updated", input: 400, output: 25 });
    stats.observe(usage);
    stats.observe(usage);
    appendFileSync(log, encode(first, large, usage, finish(1_000)));
    const result = await stats.snapshot(threadId, active);
    expect(result.timing).toMatchObject({ turns: 1, steps: 1, ttftSamples: 1 });
    expect(result.tokens).toMatchObject({ totalTokens: 425 });
    expect(await stats.snapshot(threadId, active)).toEqual(result);
  });

  it("rebuilds after atomic rotation while retaining events not yet on disk", async () => {
    write(start(0), finish(100));
    const stats = engine();
    expect((await stats.snapshot(threadId, active)).timing.turns).toBe(1);
    stats.observe(start(200, "turn-b"));
    const replacement = log + ".replacement";
    writeFileSync(replacement, encode(start(150, "turn-c"), finish(180, "turn-c")));
    renameSync(replacement, log);
    const result = await stats.snapshot(threadId, active);
    expect(result.timing.turns).toBe(2);
    expect(result.activeTurnId).toBe("turn-b");
  });

  it("keeps an active turn live when a rotated log retains its start", async () => {
    const first = start(0);
    const stats = engine();
    stats.observe(first);
    write(first);
    expect((await stats.snapshot(threadId, active)).busy).toBe(true);
    const replacement = log + ".replacement";
    writeFileSync(replacement, encode(first));
    renameSync(replacement, log);
    expect((await stats.snapshot(threadId, active)).busy).toBe(true);
  });

  it("throttles per thread, publishes trailing output, and flushes use and completion immediately", async () => {
    vi.useFakeTimers({ now: origin });
    const sent: SessionStatsSnapshot[] = [];
    const stats = new SessionStatsEngine({ dataDir, target: active, broadcast: (_id, snapshot) => sent.push(snapshot) });
    await stats.snapshot(threadId, active);
    stats.observe(start(0));
    vi.advanceTimersByTime(100);
    stats.observe(delta(100, "a fragment of streamed content"));
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ activeFirstTokenAt: origin + 100, busy: true, timing: { outputTps: 26.7 } });
    stats.observe(delta(400, "next fragment"));
    stats.observe(frame(410, { type: "thread.token-usage.updated", input: 50, output: 15 }));
    expect(sent).toHaveLength(3);
    expect(sent[2].tokens.outputTokens).toBe(15);
    stats.observe(finish(420));
    expect(sent).toHaveLength(4);
    expect(sent[3].busy).toBe(false);
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(4);
    await stats.snapshot(threadId, active);
  });

  it("publishes both immediate frames when a fast turn finishes during initial replay", async () => {
    const sent: SessionStatsSnapshot[] = [];
    const stats = new SessionStatsEngine({ dataDir, target: active, broadcast: (_id, snapshot) => sent.push(snapshot) });
    const initial = start(0);
    const usage = frame(100, { type: "thread.token-usage.updated", input: 50, output: 15 });
    const terminal = finish(200);
    stats.observe(initial);
    stats.observe(usage);
    stats.observe(terminal);
    write(initial, usage, terminal);
    expect((await stats.snapshot(threadId, active)).tokens.outputTokens).toBe(15);
    expect(sent.map(({ busy, tokens }) => [busy, tokens.outputTokens])).toEqual([[true, 0], [true, 15], [false, 15]]);
  });
});

describe("stats route visibility", () => {
  const auth = { kind: "loopback", scopes: ["admin", "client"] } satisfies RequestAuth;

  function route() {
    const stats = engine();
    const snapshot = vi.spyOn(stats, "snapshot");
    const empty = vi.spyOn(stats, "emptySnapshot");
    const refusal = vi.fn<(_auth: RequestAuth, id: string) => string | null>().mockReturnValue(null);
    const visible = vi.fn<(_auth: RequestAuth, owner: SessionStatsOwner) => boolean>().mockReturnValue(true);
    const owner = vi.fn((id: string) => id === threadId ? { bot: "bot-1" } : undefined);
    const resolve = vi.fn((value: SessionStatsOwner) => "group" in value
      ? (value.group === "room-1" ? { ...target, groupId: value.group } : null)
      : (value.bot === "bot-1" ? target : null));
    const handler = createSessionStatsRoutes({ engine: stats, owner, target: resolve, refusal, visible });

    async function request(path: string, method = "GET") {
      const setHeader = vi.fn();
      const json = vi.fn();
      const url = new URL(path, "http://127.0.0.1");
      const res = { setHeader } as unknown as RouteContext["res"];
      const result = await handler({ req: {} as RouteContext["req"], res, url, path: url.pathname, method, auth, json, readBody: vi.fn() });
      return { result, json, res, setHeader };
    }

    return { request, snapshot, empty, resolve, refusal, visible };
  }

  it("uses the same admin scope as the events inspector", () => {
    expect(requiredScope("GET", `/api/threads/${threadId}/stats`)).toBe("admin");
    expect(requiredScope("GET", `/api/threads/${threadId}/stats`)).toBe(requiredScope("GET", `/api/threads/${threadId}/events`));
  });

  it("rejects hidden or Cloud-restricted threads before touching their telemetry, even with a visible bot hint", async () => {
    const { request, snapshot, empty, refusal, visible } = route();
    const url = `/api/threads/${threadId}/stats?botId=visible`;
    refusal.mockReturnValueOnce("cloud outsider");
    const cloud = await request(url);
    expect(cloud.json).toHaveBeenCalledWith(cloud.res, 403, expect.objectContaining({ error: expect.any(String) }));
    visible.mockReturnValueOnce(false);
    const hidden = await request(url);
    expect(hidden.json).toHaveBeenCalledWith(hidden.res, 403, expect.anything());
    expect(snapshot).not.toHaveBeenCalled();
    expect(empty).not.toHaveBeenCalled();
  });

  it("checks permission again after async replay", async () => {
    const { request, refusal } = route();
    refusal.mockReturnValueOnce(null).mockReturnValueOnce("revoked");
    const reply = await request(`/api/threads/${threadId}/stats`);
    expect(reply.json).toHaveBeenCalledWith(reply.res, 403, expect.anything());
  });

  it("uses trusted ownership for existing threads and only estimates authorized unknown threads", async () => {
    const { request, snapshot, empty, resolve, visible } = route();
    const known = await request(`/api/threads/${threadId}/stats?groupId=unrelated`);
    expect(known.json).toHaveBeenCalledWith(known.res, 200, expect.objectContaining({ botId: "bot-1", groupId: null }));
    expect(resolve).toHaveBeenLastCalledWith({ bot: "bot-1" }, threadId);
    expect(known.setHeader).toHaveBeenCalledWith("cache-control", "no-store");

    writeFileSync(join(dataDir, "events", "blank.ndjson"), encode({ ...start(0), threadId: "blank" }));
    const blank = await request("/api/threads/blank/stats?groupId=room-1");
    expect(blank.json).toHaveBeenCalledWith(blank.res, 200, expect.objectContaining({ groupId: "room-1", timing: expect.objectContaining({ turns: 0 }) }));
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(empty).toHaveBeenCalledTimes(1);

    visible.mockReturnValueOnce(false);
    const restricted = await request("/api/threads/new/stats?groupId=room-other");
    expect(restricted.json).toHaveBeenCalledWith(restricted.res, 403, expect.anything());
    const unknown = await request("/api/threads/new/stats");
    expect(unknown.json).toHaveBeenCalledWith(unknown.res, 404, expect.anything());
    expect((await request("/api/threads/new/stats", "POST")).result).toBe(PASS);
  });
});

it("publishes a fresh context baseline immediately and accepts new engine readings on the new page", async () => {
  write(start(0), frame(100, { type: "thread.token-usage.updated", input: 0, output: 0, contextTokens: 40_000 }), finish(150));
  let current: SessionStatsTarget = { ...target, prompt: { files: true } };
  const broadcast = vi.fn();
  const stats = new SessionStatsEngine({ dataDir, target: () => current, broadcast });
  expect((await stats.snapshot(threadId, () => current)).context.usedTokens).toBe(40_000);
  current = { ...current, freshStartAt: origin + 100, rewound: true, messages: () => [] };
  await stats.publish(threadId);
  const fresh = broadcast.mock.lastCall?.[1] as SessionStatsSnapshot;
  expect(fresh.context).toMatchObject({ usedTokens: 5_000, messageTokens: 0, exactWindowUsage: false });
  current = { ...current, rewound: false };
  expect((await stats.snapshot(threadId, () => current)).context.usedTokens).toBe(5_000);
  appendFileSync(log, encode(start(200, "new-turn"), frame(250, {
    type: "thread.token-usage.updated", turnId: "new-turn", input: 0, output: 0, contextTokens: 6_500,
  })));
  expect((await stats.snapshot(threadId, () => current)).context.usedTokens).toBe(6_500);
});

it("does not fall back to modelDurationMs on sub-200ms generation windows, keeps fast pure streams uncapped, and checkpoints large logs", async () => {
  const deltaFor = (ms: number, turnId: string, text: string) =>
    frame(ms, { type: "content.delta", turnId, streamKind: "assistant_text", delta: text });

  write(
    start(0, "t-short"),
    deltaFor(100, "t-short", "a"),
    deltaFor(200, "t-short", "b"),
    frame(250, { type: "thread.token-usage.updated", turnId: "t-short", input: 100, output: 400 }),
    finish(300, "t-short"),
  );
  const shortSnap = await engine().snapshot(threadId, active);
  expect(shortSnap.timing.generationDurationMs).toBe(100);
  expect(shortSnap.timing.outputTps).toBeNull();

  write(
    start(0, "t-fast"),
    deltaFor(100, "t-fast", "word ".repeat(80)),
    deltaFor(1_100, "t-fast", "word ".repeat(80)),
    frame(1_150, { type: "thread.token-usage.updated", turnId: "t-fast", input: 100, output: 400 }),
    finish(1_200, "t-fast"),
  );
  const fastSnap = await engine().snapshot(threadId, active);
  expect(fastSnap.timing.generationDurationMs).toBe(1_000);
  expect(fastSnap.timing.outputTps).toBe(400);

  const padding = "x".repeat(4_000);
  const bigEvents: RuntimeEvent[] = [start(0, "t-big")];
  for (let i = 0; i < 20; i += 1) {
    bigEvents.push(deltaFor(100 + i * 50, "t-big", padding));
  }
  bigEvents.push(frame(1_200, { type: "thread.token-usage.updated", turnId: "t-big", input: 500, output: 1_200 }));
  bigEvents.push(finish(1_300, "t-big"));
  write(...bigEvents);

  const first = await engine().snapshot(threadId, active);
  const ckptPath = join(dataDir, "events", `${threadId}.stats-checkpoint.json`);
  expect(existsSync(ckptPath)).toBe(true);
  const reloaded = await engine().snapshot(threadId, active);
  expect(reloaded.timing.turns).toBe(first.timing.turns);
  expect(reloaded.tokens.outputTokens).toBe(1_200);
  expect(reloaded.timing.outputTps).toBe(first.timing.outputTps);
});

describe("recent 20-turn window, topic switch, and lossless baseline reset", () => {
  it("computes rolling last-20-turn cache hit while preserving lifetime totals and accurate TPS across v2 checkpoints", async () => {
    const events: RuntimeEvent[] = [];
    // First 5 turns: 0% cache hit (10,000 input, 0 cached, 100 output each)
    for (let i = 1; i <= 5; i += 1) {
      const baseMs = i * 1_000;
      const tid = `old-${i}`;
      events.push(
        start(baseMs, tid),
        frame(baseMs + 100, { type: "content.delta", turnId: tid, streamKind: "assistant_text", delta: "a".repeat(200) }),
        frame(baseMs + 600, { type: "content.delta", turnId: tid, streamKind: "assistant_text", delta: "b".repeat(200) }),
        frame(baseMs + 700, { type: "thread.token-usage.updated", turnId: tid, input: 10_000, cachedInput: 0, output: 100 }),
        finish(baseMs + 800, tid),
      );
    }
    // Next 20 turns: 90% cache hit (10,000 input, 9,000 cached, 200 output each)
    for (let i = 6; i <= 25; i += 1) {
      const baseMs = i * 1_000;
      const tid = `recent-${i}`;
      events.push(
        start(baseMs, tid),
        frame(baseMs + 100, { type: "content.delta", turnId: tid, streamKind: "assistant_text", delta: "x".repeat(2_000) }),
        frame(baseMs + 600, { type: "content.delta", turnId: tid, streamKind: "assistant_text", delta: "y".repeat(2_000) }),
        frame(baseMs + 700, { type: "thread.token-usage.updated", turnId: tid, input: 10_000, cachedInput: 9_000, output: 200 }),
        finish(baseMs + 800, tid),
      );
    }
    write(...events);

    const first = await engine().snapshot(threadId, active);
    expect(first.tokens).toMatchObject({
      totalInputTokens: 200_000,
      cachedReadTokens: 180_000,
      uncachedInputTokens: 20_000,
      outputTokens: 4_000,
      totalTokens: 204_000,
      cacheHitPercent: 90,
      scope: { reason: "rolling", windowTurns: 20, includedTurns: 20, resetAt: null, freshStartAt: null },
      lifetime: {
        totalInputTokens: 250_000,
        cachedReadTokens: 180_000,
        outputTokens: 4_500,
        totalTokens: 254_500,
        cacheHitPercent: 72,
      },
    });
    // TPS aligns lifetime output (4,500) with lifetime generationDurationMs (25 * 500ms = 12.5s -> 360 tok/s)
    expect(first.timing.outputTps).toBe(360);

    // Reload via fresh engine instance (reads v2 checkpoint when > 64KB)
    const ckptPath = join(dataDir, "events", `${threadId}.stats-checkpoint.json`);
    expect(existsSync(ckptPath)).toBe(true);
    const reloaded = await engine().snapshot(threadId, active);
    expect(reloaded.tokens).toEqual(first.tokens);
    expect(reloaded.timing.outputTps).toBe(360);
  });

  it("persists lossless baseline reset across restarts without modifying raw NDJSON and resumes counting on new turns", async () => {
    write(
      start(0, "t1"),
      frame(100, { type: "thread.token-usage.updated", turnId: "t1", input: 10_000, cachedInput: 5_000, output: 500 }),
      finish(200, "t1"),
    );
    const rawBefore = readFileSync(log, "utf8");
    const sent: SessionStatsSnapshot[] = [];
    let clock = origin + 500;
    const stats = new SessionStatsEngine({
      dataDir,
      target: active,
      now: () => clock,
      broadcast: (_id, snap) => sent.push(snap),
    });

    const beforeReset = await stats.snapshot(threadId, active);
    expect(beforeReset.tokens.cacheHitPercent).toBe(50);

    const afterReset = await stats.resetBaseline(threadId, active);
    expect(readFileSync(log, "utf8")).toBe(rawBefore);
    expect(existsSync(join(dataDir, "events", `${threadId}.stats-baseline.json`))).toBe(true);
    expect(afterReset.tokens).toMatchObject({
      totalTokens: 0,
      totalInputTokens: 0,
      cachedReadTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheHitPercent: null,
      scope: { reason: "reset", windowTurns: 20, includedTurns: 0, resetAt: clock, freshStartAt: null },
      lifetime: { totalTokens: 10_500, totalInputTokens: 10_000, cachedReadTokens: 5_000, outputTokens: 500, cacheHitPercent: 50 },
    });
    expect(sent.at(-1)?.tokens.scope?.reason).toBe("reset");

    // Simulate server restart with a brand new SessionStatsEngine instance
    const restarted = new SessionStatsEngine({ dataDir, now: () => origin + 1_000 });
    const persisted = await restarted.snapshot(threadId, active);
    expect(persisted.tokens.cacheHitPercent).toBeNull();
    expect(persisted.tokens.totalTokens).toBe(0);
    expect(persisted.tokens.scope?.reason).toBe("reset");
    expect(persisted.tokens.lifetime?.totalTokens).toBe(10_500);

    // Append a new turn after reset: cache hit reflects only the post-reset turn
    appendFileSync(log, encode(
      start(1_100, "t2"),
      frame(1_200, { type: "thread.token-usage.updated", turnId: "t2", input: 10_000, cachedInput: 9_000, output: 300 }),
      finish(1_300, "t2"),
    ));
    const afterNewTurn = await restarted.snapshot(threadId, active);
    expect(afterNewTurn.tokens).toMatchObject({
      totalTokens: 10_300,
      totalInputTokens: 10_000,
      cachedReadTokens: 9_000,
      outputTokens: 300,
      cacheHitPercent: 90,
      scope: { reason: "reset", windowTurns: 20, includedTurns: 1, resetAt: origin + 500, freshStartAt: null },
      lifetime: { totalTokens: 20_800, totalInputTokens: 20_000, cachedReadTokens: 14_000, outputTokens: 800, cacheHitPercent: 70 },
    });
  });

  it("takes max(last 20 turns, freshStartAt, resetAt) across topic switches and manual resets", async () => {
    write(
      start(0, "t1"),
      frame(100, { type: "thread.token-usage.updated", turnId: "t1", input: 10_000, cachedInput: 2_000, output: 100 }),
      finish(150, "t1"),
    );
    let clock = origin + 300;
    const stats = new SessionStatsEngine({ dataDir, now: () => clock });

    // 1. Topic switch excludes old topic turns
    const topicTarget = (): SessionStatsTarget => ({ ...target, freshStartAt: origin + 200 });
    const onTopic = await stats.snapshot(threadId, topicTarget);
    expect(onTopic.tokens.cacheHitPercent).toBeNull();
    expect(onTopic.tokens.scope).toMatchObject({ reason: "topic", includedTurns: 0, freshStartAt: origin + 200 });

    // 2. New turn in new topic reflects only new topic
    appendFileSync(log, encode(
      start(250, "t2"),
      frame(280, { type: "thread.token-usage.updated", turnId: "t2", input: 10_000, cachedInput: 8_000, output: 200 }),
      finish(290, "t2"),
    ));
    const afterTopicTurn = await stats.snapshot(threadId, topicTarget);
    expect(afterTopicTurn.tokens.cacheHitPercent).toBe(80);
    expect(afterTopicTurn.tokens.scope).toMatchObject({ reason: "topic", includedTurns: 1 });

    // 3. Manual reset after topic switch takes precedence (resetAt > freshStartAt)
    clock = origin + 400;
    const afterManual = await stats.resetBaseline(threadId, topicTarget);
    expect(afterManual.tokens.cacheHitPercent).toBeNull();
    expect(afterManual.tokens.scope).toMatchObject({ reason: "reset", includedTurns: 0, resetAt: origin + 400, freshStartAt: origin + 200 });

    // 4. Subsequent topic switch after manual reset takes precedence (freshStartAt > resetAt)
    const newerTopicTarget = (): SessionStatsTarget => ({ ...target, freshStartAt: origin + 500 });
    appendFileSync(log, encode(
      start(420, "t3"),
      frame(450, { type: "thread.token-usage.updated", turnId: "t3", input: 10_000, cachedInput: 6_000, output: 100 }),
      finish(460, "t3"),
    ));
    const afterNewerTopic = await stats.snapshot(threadId, newerTopicTarget);
    expect(afterNewerTopic.tokens.cacheHitPercent).toBeNull();
    expect(afterNewerTopic.tokens.scope).toMatchObject({ reason: "topic", includedTurns: 0, freshStartAt: origin + 500 });

    // 5. After 21 turns post-topic, window rolls over cleanly to rolling 20 turns
    const bulk: RuntimeEvent[] = [];
    for (let i = 1; i <= 21; i += 1) {
      const baseMs = 600 + i * 100;
      const tid = `post-${i}`;
      bulk.push(
        start(baseMs, tid),
        frame(baseMs + 50, { type: "thread.token-usage.updated", turnId: tid, input: 1_000, cachedInput: i === 1 ? 0 : 950, output: 50 }),
        finish(baseMs + 80, tid),
      );
    }
    appendFileSync(log, encode(...bulk));
    const rolled = await stats.snapshot(threadId, newerTopicTarget);
    expect(rolled.tokens.scope).toMatchObject({ reason: "rolling", windowTurns: 20, includedTurns: 20 });
    expect(rolled.tokens.cacheHitPercent).toBe(95);
  });

  it("enforces admin scope and visibility on POST /api/threads/:threadId/stats/reset", async () => {
    expect(requiredScope("POST", `/api/threads/${threadId}/stats/reset`)).toBe("admin");

    write(
      start(0, "t1"),
      frame(100, { type: "thread.token-usage.updated", turnId: "t1", input: 5_000, cachedInput: 4_000, output: 100 }),
      finish(150, "t1"),
    );
    const stats = engine();
    const resetSpy = vi.spyOn(stats, "resetBaseline");
    const refusal = vi.fn<(_auth: RequestAuth, id: string) => string | null>().mockReturnValue(null);
    const visible = vi.fn<(_auth: RequestAuth, owner: SessionStatsOwner) => boolean>().mockReturnValue(true);
    const owner = vi.fn((id: string) => (id === threadId ? { bot: "bot-1" } : undefined));
    const resolve = vi.fn(() => target);
    const handler = createSessionStatsRoutes({ engine: stats, owner, target: resolve, refusal, visible });
    const auth = { kind: "loopback", scopes: ["admin", "client"] } satisfies RequestAuth;

    const call = async (path: string, method = "POST") => {
      const setHeader = vi.fn();
      const json = vi.fn();
      const url = new URL(path, "http://127.0.0.1");
      const res = { setHeader } as unknown as RouteContext["res"];
      const result = await handler({ req: {} as RouteContext["req"], res, url, path: url.pathname, method, auth, json, readBody: vi.fn() });
      return { result, json, res, setHeader };
    };

    // Forbidden when refused or hidden (never calls resetBaseline)
    refusal.mockReturnValueOnce("restricted");
    expect((await call(`/api/threads/${threadId}/stats/reset`)).json).toHaveBeenCalledWith(expect.anything(), 403, expect.anything());
    visible.mockReturnValueOnce(false);
    expect((await call(`/api/threads/${threadId}/stats/reset`)).json).toHaveBeenCalledWith(expect.anything(), 403, expect.anything());
    expect(resetSpy).not.toHaveBeenCalled();

    // Unknown thread without hint returns 404
    expect((await call("/api/threads/missing/stats/reset")).json).toHaveBeenCalledWith(expect.anything(), 404, expect.anything());

    // Authorized POST resets baseline and returns no-store reset snapshot
    const ok = await call(`/api/threads/${threadId}/stats/reset`);
    expect(ok.setHeader).toHaveBeenCalledWith("cache-control", "no-store");
    expect(ok.json).toHaveBeenCalledWith(ok.res, 200, expect.objectContaining({
      threadId,
      tokens: expect.objectContaining({
        totalTokens: 0,
        cacheHitPercent: null,
        scope: expect.objectContaining({ reason: "reset", includedTurns: 0 }),
      }),
    }));
    expect(resetSpy).toHaveBeenCalledTimes(1);
  });
});
