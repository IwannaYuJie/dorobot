import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { runControlOmb } from "../../scripts/control-omb.ts";
import { request } from "../../scripts/mcp-server.ts";
import type { WireBot, WireMessage } from "../../shared/wire.ts";
import { newEventId, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener } from "../contracts.ts";
import { Handoffs } from "../delta-context.ts";
import { EventBus } from "../harness/bus.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { createGoalTurns } from "../host/goal-turns.ts";
import { LiveTurns } from "../live-turns.ts";
import { ProviderTurnGenerationRegistry } from "../turn-dispatch-guard.ts";
import { TurnResources } from "../turn-resources.ts";
import { makeFakeDriver } from "./fake-driver.ts";
import { launchRestartableServer } from "./restartable-server.ts";
import { openSse } from "./sse.ts";
import { playStreamScript } from "./stream-script.ts";
import { grantFixture } from "./turn-access-fixture.ts";

const threadId = "sample";
const event = (turnId?: string) => ({
  eventId: newEventId(), provider: "fake", threadId, createdAt: new Date().toISOString(), turnId,
});

type Source = { instance: ProviderInstance; emit: RuntimeEventListener };

async function withAdapter(run: (bus: EventBus, source: Source) => Promise<void>) {
  const fake = makeFakeDriver();
  const bus = new EventBus(() => {});
  const instance = await fake.driver.create({ instanceId: "local", enabled: true, config: {}, environment: {}, displayName: undefined });
  bus.attach([instance]);
  try {
    await run(bus, fake.created.get("local")!);
  } finally {
    bus.detachAll();
    await bus.flush();
    await instance.dispose();
  }
}

it("keeps an early terminal receipt separate from a later bound result on the same thread", () =>
  withAdapter(async (bus, { instance, emit }) => {
    const turns = new ProviderTurnGenerationRegistry<boolean>();
    const order: string[] = [];
    let text = "";
    bus.subscribe(e => {
      if (e.type === "content.delta") text += e.delta;
      if (e.type !== "turn.completed" || !e.turnId) return;
      const owner = turns.complete(e.threadId, e.turnId, e.ok);
      order.push([e.turnId, e.ok, owner?.generation ?? "unbound"].join("/"));
    });
    instance.adapter.sendTurn = ({ text }) => new Promise(resolve => {
      emit({ ...event("early"), type: "turn.started" });
      playStreamScript({ steps: [{ say: text }], chars: 3, ms: 0 }, {
        chunk: (_, delta) => emit({ ...event("early"), type: "content.delta", streamKind: "assistant_text", delta }),
        end() {},
        cancelled: () => false,
        done() {
          emit({ ...event("early"), type: "turn.completed", ok: true });
          resolve({ turnId: "early" });
        },
      });
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "First result" });
    order.push("returned/" + turnId);
    expect(text).toBe("First result");
    expect(turns.bind(threadId, "one", turnId)).toBe(false);
    expect(turns.bind(threadId, "two", "late")).toBe(true);
    expect(turns.takeEarlyCompletion("other", turnId)).toBeUndefined();
    expect(turns.takeEarlyCompletion(threadId, "late")).toBeUndefined();
    expect(turns.takeEarlyCompletion(threadId, turnId)).toBe(true);
    emit({ ...event(turnId), type: "turn.completed", ok: true });
    expect(turns.takeEarlyCompletion(threadId, turnId)).toBeUndefined();
    emit({ ...event("late"), type: "turn.completed", ok: false });
    expect(order).toEqual(["early/true/unbound", "returned/early", "early/true/unbound", "late/false/two"]);
    expect(turns.takeEarlyCompletion(threadId, "late")).toBeUndefined();
  }));

it("distinguishes a thread handoff, a live turn and ambiguous goal turns without a provider turn id", () =>
  withAdapter(async (bus, { emit }) => {
    const live = new LiveTurns(() => true);
    const replies: string[] = [];
    const handoffs = new Handoffs({
      order: () => [], read: () => undefined, write() {},
      replies: (_, id) => { replies.push(id); return []; },
    });
    const start = { sent: [] };
    handoffs.begin(threadId, "current", {
      botId: "bot", instanceId: "local", config: "fixture", resumeCursor: undefined,
      started: start, recovery: start, resumed: start, placed: [], carried: [], own: [],
    });
    handoffs.dispatching(threadId, "current");
    handoffs.bindTurn(threadId, "current", "known");
    const goals = createGoalTurns({ retireProviderTurn() {} });
    const first = goals.begin(threadId);
    const seen: RuntimeEvent[] = [];
    bus.subscribe(e => { live.onEvent(e); handoffs.onEvent(e); seen.push(e); });
    emit({ ...event("known"), type: "turn.started" });
    emit({ ...event(), type: "turn.completed", ok: true });
    const terminal = seen.at(-1)!;
    expect(terminal).toMatchObject({ type: "turn.completed", providerInstanceId: "local", threadId });
    expect(terminal.turnId).toBeUndefined();
    expect(live.running(threadId)).toBe("known");
    expect(handoffs.current(threadId)).toBeUndefined();
    expect(replies).toEqual(["known"]);
    expect(goals.forEvent(terminal)).toBe(first);
    const second = goals.begin(threadId);
    expect(goals.forEvent(terminal)).toBeUndefined();
    goals.remove(threadId, first);
    goals.remove(threadId, second);
    emit({ ...event("known"), type: "turn.completed", ok: true });
    expect(live.running(threadId)).toBeUndefined();
    expect(replies).toEqual(["known"]);
  }));

it("disposes the same-name adapter before reclaiming its exclusive resource and drops its late events", async () => {
  const resources = new TurnResources();
  const fake = makeFakeDriver();
  const registry = new ProviderRegistry([fake.driver], { npmAvailable: () => false });
  const bus = new EventBus(() => {});
  const seen: string[] = [];
  const lifecycle: string[] = [];
  const create = fake.driver.create;
  fake.driver.create = async input => {
    const owner = { threadId, generation: String(input.config.version) };
    if (!resources.claim("browser:fixture", owner)) throw new Error("Resource already in use");
    lifecycle.push("claim " + owner.generation);
    const instance = await create(input);
    const dispose = instance.dispose;
    instance.dispose = async () => {
      await dispose();
      resources.release(owner);
      lifecycle.push("release " + owner.generation);
    };
    return instance;
  };
  const load = async (version: number) => {
    await registry.load({ local: { driver: "fake", config: { version } } });
    const current = registry.get("local");
    expect(current).toBeTruthy();
    bus.attach([current!]);
    return fake.created.get("local")!;
  };
  bus.subscribe(e => seen.push([e.providerInstanceId, e.turnId, e.type].join("/")));
  try {
    const old = await load(1);
    old.emit({ ...event("old"), type: "turn.started" });
    const next = { threadId, generation: "2" };
    expect(resources.claim("browser:fixture", next)).toBe(false);
    expect(resources.claim("browser:other", next)).toBe(true);
    bus.detach("local");
    const current = await load(2);
    expect(current.instance).not.toBe(old.instance);
    expect(fake.disposed).toEqual(["local"]);
    expect(lifecycle).toEqual(["claim 1", "release 1", "claim 2"]);
    resources.release({ threadId, generation: "1" });
    expect(resources.owns("browser:fixture", next)).toBe(true);
    current.emit({ ...event("new"), type: "turn.started" });
    old.emit({ ...event("old"), type: "turn.completed", ok: true });
    current.emit({ ...event("new"), type: "turn.completed", ok: true });
    expect(seen).toEqual(["local/old/turn.started", "local/new/turn.started", "local/new/turn.completed"]);
  } finally {
    bus.detachAll();
    await bus.flush();
    await registry.disposeAll();
  }
  expect(resources.free("browser:fixture")).toBe(true);
  expect(resources.free("browser:other")).toBe(true);
});

it("delivers the first SSE segment before release and records a settings reload as an interruption", async () => {
  const f = await launchRestartableServer({ scripted: true });
  const api = (path: string, method = "GET", body?: unknown) => request(path, { method, body: JSON.stringify(body) }, f.url);
  try {
    const { bot } = await api("/api/bots", "POST", { name: "Trace" }) as { bot: WireBot };
    grantFixture(f.dataDir, { botId: bot.id }, ["mcp:agents:list_room_targets"]);
    const gate = join(f.dataDir, "continue");
    const held = join(f.dataDir, "held");
    writeFileSync(f.planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "visible", match: ["Count samples"], progress: "First batch.", gateFile: gate, reply: "Last batch." },
      { key: "held", match: ["Hold samples"], progress: "Initial sample.", gateFile: held, reply: "Old ending." },
      { key: "new", match: ["New samples"], reply: "New ending." },
    ] } }));
    const send = (text: string) => api("/api/bots/" + bot.id + "/messages", "POST", { threadId: bot.threadId, text });
    const settled = async () => {
      const result = await runControlOmb(["wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30", "--url", f.url]);
      expect(result).toMatchObject({ status: "settled" });
    };
    const stream = await openSse(f.url + "/api/events");
    try {
      const receive = (text: string) => stream.until(frame =>
        frame.kind === "message" && frame.threadId === bot.threadId && frame.message.text === text, 20_000);
      await send("Count samples");
      const first = await receive("First batch.");
      expect(first.message.turnId).toBeTruthy();
      expect(stream.frames.some(frame => frame.message?.text === "Last batch.")).toBe(false);
      writeFileSync(gate, "go");
      const last = await receive("Last batch.");
      expect(last.seq).toBeGreaterThan(first.seq);
      expect(last.message.turnId).toBe(first.message.turnId);
      await settled();

      await send("Hold samples");
      const old = await receive("Initial sample.");
      expect(old.message.turnId).toBeTruthy();
      await api("/api/config", "PATCH", { anthropic: { key: "fixture-anthropic-key" } });
      writeFileSync(held, "go");
      await send("New samples");
      const next = await receive("New ending.");
      await settled();
      expect(next.message.turnId).toBeTruthy();
      expect(new Set([first.message.turnId, old.message.turnId, next.message.turnId]).size).toBe(3);
      expect(stream.frames.some(frame => frame.message?.text === "Old ending.")).toBe(false);
      const { messages } = await api("/api/threads/" + bot.threadId + "/messages") as { messages: WireMessage[] };
      const interrupted = messages.filter(m => m.tool?.name.includes("provider settings changed"));
      expect(interrupted).toMatchObject([{ kind: "activity", tool: { ok: false } }]);
      expect(messages.filter(m => m.turnId === old.message.turnId).map(m => m.text)).toEqual(["Initial sample."]);
      expect(messages.some(m => m.text === "Old ending.")).toBe(false);
      expect(messages.filter(m => m.turnTerminal).map(m => [m.turnId, m.text, m.turnSucceeded])).toEqual([
        [first.message.turnId, "Last batch.", true], [next.message.turnId, "New ending.", true],
      ]);
      console.info("SSE sequences", first.seq, last.seq, old.seq, next.seq, interrupted[0].tool?.name);
    } finally {
      stream.close();
    }
  } finally {
    await f.close();
  }
}, 90_000);
