import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createExtensionHost } from "../boot/extensions.ts";
import { newEventId, type ProviderInstance, type RuntimeEvent } from "../contracts.ts";
import { EventBus, type EventLogAppend } from "../harness/bus.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { compatDrivers, providerWorkers } from "../host/extensions/provider.ts";
import { importPresetStickerPack } from "../preset-stickers.ts";
import { createStickerDelivery } from "../sticker-gate.ts";
import { QuickModelFallback } from "../quick-model-fallback.ts";
import { recordEvents } from "../testing/events.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createTurnExecutions } from "./execution.ts";
import { createTurnOwnership } from "./ownership.ts";
import { prepareTurn } from "./prepare.ts";
import { withRevisionChange } from "./revision-proxy.ts";

const old = "1.0.0", next = "1.0.1";
const configs = { logical: { driver: "fake" } };
const base = (threadId: string, turnId = threadId) => ({
  threadId, turnId, provider: "fake", eventId: newEventId(), createdAt: new Date().toISOString(),
});
const words = (threadId: string, delta: string, turnId?: string): RuntimeEvent =>
  ({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
const end = (threadId: string, turnId?: string): RuntimeEvent => ({ ...base(threadId, turnId), type: "turn.completed", ok: true });
const ask = (threadId: string): RuntimeEvent => ({
  ...base(threadId), type: "request.opened", requestId: "question", requestType: "question", tool: "pick", summary: "Choose",
});
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

function hold() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

type StickerFixture = { db: DatabaseSync; ready: Promise<void> };
function wire(append: EventLogAppend = () => {}, sticker?: StickerFixture) {
  const engines = createTurnExecutions(engine => registry.revision(engine)!, createTurnOwnership(() => {}));
  const deliver = (event: RuntimeEvent) => engines.publish(event, owned => bus.publish(owned));
  const delivery = sticker && createStickerDelivery(event => event.type === "item.completed" && event.itemType === "assistant_text" ? {
    db: sticker.db, threadId: event.threadId, enabled: true, text: event.text,
    config: { enabled: true, frequency: "high", packIds: [] },
  } : undefined, async eligible => { await sticker.ready; return eligible[0]; }, deliver);
  const publish = delivery?.send ?? deliver;
  let quick: QuickModelFallback | undefined;
  const bus = new EventBus(append, event => {
    if (!quick?.take(event)) publish(event);
    return true;
  });
  let registry: ProviderRegistry;
  const seen: RuntimeEvent[] = [];
  bus.subscribe(e => seen.push(e));
  function attach(target: ProviderRegistry) {
    registry = target;
    bus.attach(registry.instances());
    const live = registry.get("logical")!;
    const start = (threadId: string) => prepareTurn({ threadId, generation: newEventId() }, () => live)
      .dispatch(engines, engine => engine.adapter.sendTurn({ threadId, text: "go", model: threadId }));
    function fallback(file: string) {
      quick = new QuickModelFallback({ file, publish, stopped: () => false });
      return quick;
    }
    return { live, start, fallback };
  }
  return { bus, seen, engines, attach, context: { turns: () => engines, pending: delivery?.pending, written: () => bus.written() } };
}

async function fixture(append?: EventLogAppend, second = makeFakeDriver(), sticker?: StickerFixture) {
  const first = makeFakeDriver();
  const { bus, seen, engines, attach, context } = wire(append, sticker);
  let selected = old;
  const drivers = () => [selected === old ? first.driver : second.driver];
  const registry = new ProviderRegistry(drivers(), { compat: { ...context, current: () => selected, drivers } });
  const sends: string[] = [];
  const decorate = (instance: ProviderInstance) => {
    const version = selected;
    instance.adapter.sendTurn = async ({ threadId }) => {
      sends.push(version + "/" + threadId);
      return { turnId: threadId };
    };
    return instance;
  };
  await registry.load(configs, decorate);
  const { live, start, fallback } = attach(registry);
  const change = async (version = next) => {
    selected = version;
    expect(await registry.reloadRevision(version, configs, decorate)).toEqual([]);
    expect(registry.get("logical")).toBe(live);
    expect(registry.revision(live)).toBe(version);
  };
  cleanups.push(async () => {
    bus.detachAll();
    await bus.flush();
    await registry.disposeAll();
    expect(registry.instances()).toEqual([]);
  });
  return { live, start, fallback, change, first, second, a: first.created.get("logical")!, b: () => second.created.get("logical")!,
    sends, bus, seen, engines, registry };
}

it("rejects an unavailable candidate without retiring the old endpoint or disturbing a new dispatch", async () => {
  const f = await fixture(undefined, makeFakeDriver({ answer: { state: "unavailable", reason: "bad revision" } }));
  await f.start("held");
  await expect(f.change()).rejects.toThrow("bad revision");
  expect(f.second.disposed).toEqual(["logical"]);
  expect(f.first.disposed).toEqual([]);
  expect((await f.start("later")).execution.revision).toBe(old);
  f.a.emit(end("held"));
  f.a.emit(end("later"));
  expect(f.sends).toEqual(["1.0.0/held", "1.0.0/later"]);
  expect(f.seen.map(e => e.turnId)).toEqual(["held", "later"]);
});

it("switches only new turns and reselects a draining revision while the newer turn finishes", async () => {
  const f = await fixture();
  const oldTurn = await f.start("a");
  f.a.emit(words("a", "before"));
  await f.change();
  const newTurn = await f.start("b");
  await f.change(old);
  const back = await f.start("c");
  expect([oldTurn, newTurn, back].map(r => r.execution.revision)).toEqual([old, next, old]);
  expect(f.first.created.get("logical")).toBe(f.a);
  expect(f.sends).toEqual(["1.0.0/a", "1.0.1/b", "1.0.0/c"]);
  f.a.emit(words("a", " after"));
  f.a.emit(end("a"));
  f.a.emit(end("c"));
  expect(f.second.disposed).toEqual([]);
  expect(f.engines.current("b")).toBe(newTurn.execution);
  f.b().emit(words("b", "new"));
  f.b().emit(end("b"));
  await f.bus.flush();
  expect(f.seen.filter(e => e.type === "turn.completed").map(e => e.threadId)).toEqual(["a", "c", "b"]);
  expect(f.seen.filter(e => e.type === "content.delta").map(e => e.delta).join("")).toBe("before afternew");
  expect(f.second.disposed).toEqual(["logical"]);
  expect(f.first.disposed).toEqual([]);
  console.info("rollback", f.sends, "completed=3", "new endpoint closed", f.second.disposed);
});

it("drains a switched endpoint after its queued sticker and terminal write without holding the next instance", async () => {
  const db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "revision-sticker-"));
  const search = hold(), disk = hold();
  try {
    importPresetStickerPack(db, dir);
    const f = await fixture(async (_, data) => { if (data.includes('"threadId":"a"')) await disk.promise; },
      makeFakeDriver(), { db, ready: search.promise });
    await f.start("a");
    f.a.emit({ ...base("a"), type: "item.completed", itemType: "assistant_text", itemId: "1", text: "你好 【表情：抱抱】" });
    f.a.emit(end("a"));
    await f.change();
    await f.start("b");
    f.b().emit(end("b"));
    expect(f.seen.map(e => e.threadId)).toEqual(["b"]);
    expect(f.engines.has("a")).toBe(true);
    search.resolve();
    await vi.waitFor(() => expect(f.engines.has("a")).toBe(false));
    expect(f.seen.map(e => e.type)).toEqual(["turn.completed", "item.completed", "turn.completed"]);
    expect(f.first.disposed).toEqual([]);
    disk.resolve();
    await f.bus.flush();
    expect(f.first.disposed).toEqual(["logical"]);
  } finally {
    search.resolve();
    disk.resolve();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps an old question, its in-flight answer and buffered final text until the last append finishes", async () => {
  const disk = hold(), answer = hold();
  const lines: string[] = [];
  const f = await fixture(async (_, data) => { await disk.promise; lines.push(data); });
  const reply = vi.fn(async () => { await answer.promise; return "answered" as const; });
  f.a.instance.adapter.respondToRequest = reply;
  await f.start("ask");
  f.a.emit(ask("ask"));
  await f.change();
  const responding = f.live.adapter.respondToRequest("ask", "question", { behavior: "answer", message: "A" });
  f.a.emit({ ...base("ask"), type: "request.resolved", requestId: "question", behavior: "answer", source: "user" });
  f.a.emit(words("ask", "last"));
  f.a.emit(end("ask"));
  expect(reply).toHaveBeenCalledTimes(1);
  expect(f.first.disposed).toEqual([]);
  answer.resolve();
  expect(await responding).toBe("answered");
  expect(f.first.disposed).toEqual([]);
  expect(f.seen.map(e => e.type)).toEqual(["request.opened", "request.resolved", "content.delta", "turn.completed"]);
  disk.resolve();
  await f.bus.flush();
  expect(lines.join("")).toContain('"delta":"last"');
  expect(f.first.disposed).toEqual(["logical"]);
});

it("keeps a pending native request addressable after its completion until the answer returns", async () => {
  const f = await fixture();
  f.a.instance.adapter.respondToRequest = vi.fn(async () => "answered" as const);
  await f.start("ask");
  f.a.emit(ask("ask"));
  f.a.emit(end("ask"));
  await f.change();
  await f.bus.flush();
  expect(f.first.disposed).toEqual([]);
  expect(await f.live.adapter.respondToRequest("ask", "question", { behavior: "answer" })).toBe("answered");
  expect(f.first.disposed).toEqual(["logical"]);
});

it("isolates interleaved text, tool output and progress for reused IDs on one thread", async () => {
  const f = await fixture();
  const send = () => f.live.adapter.sendTurn({ threadId: "shared", text: "go" });
  await send();
  await f.change();
  await send();
  const a = f.a, b = f.b();
  const tool = { ...base("shared"), itemId: "reused", itemType: "tool" as const };
  for (const [source, name] of [[a, "old"], [b, "new"]] as const) {
    source.emit({ ...tool, type: "item.started", title: "Bash", summary: "python3 " + name + ".py" });
    source.emit({ ...tool, type: "item.output", text: name });
    source.emit(words("shared", name));
  }
  expect(f.seen.filter(e => e.type === "turn.progress").map(e => e.target)).toEqual(["old.py", "new.py"]);
  expect(f.bus.liveSteps("shared").map(s => s.tail)).toEqual([["old"], ["new"]]);
  a.emit(words("shared", "-end"));
  a.emit(end("shared"));
  expect(f.bus.liveSteps("shared")).toMatchObject([{ tail: ["new"] }]);
  b.emit(words("shared", "-end"));
  b.emit(end("shared"));
  await f.bus.flush();
  const deltas = f.seen.filter(e => e.type === "content.delta");
  expect(deltas.map(e => e.delta)).toEqual(["old-end", "new-end"]);
  expect(deltas[0].itemId).not.toBe(deltas[1].itemId);
  expect(f.bus.liveSteps("shared")).toEqual([]);
});

it("retains the endpoint through a synchronous completion and delayed ACK, releasing failed sends too", async () => {
  const f = await fixture();
  const ack = hold();
  f.a.instance.adapter.sendTurn = async () => {
    f.a.emit(end("fast"));
    await ack.promise;
    return { turnId: "fast" };
  };
  const sending = f.start("fast");
  await f.change();
  await f.bus.flush();
  expect(f.first.disposed).toEqual([]);
  ack.resolve();
  await sending;
  expect(f.first.disposed).toEqual(["logical"]);
  f.b().instance.adapter.sendTurn = async () => { throw new Error("no start"); };
  await expect(f.start("bad")).rejects.toThrow("no start");
  await f.change(old);
  expect(f.second.disposed).toEqual(["logical"]);
  expect(f.engines.has("bad")).toBe(false);
});

it("routes steer and an explicit stop once to the original adapter and preserves explicit disposal", async () => {
  const f = await fixture();
  const stop = vi.fn(async () => {});
  const steer = vi.fn(async () => "steered" as const);
  f.a.instance.adapter.interruptTurn = stop;
  f.a.instance.adapter.steer = steer;
  await f.start("held");
  await f.change();
  f.b().instance.adapter.steer = vi.fn(async () => "refused" as const);
  await f.live.adapter.steer!("held", "more");
  await f.live.adapter.interruptTurn("held");
  expect(steer).toHaveBeenCalledExactlyOnceWith("held", "more", undefined);
  expect(stop).toHaveBeenCalledExactlyOnceWith("held", undefined);
  expect(f.b().instance.adapter.steer).not.toHaveBeenCalled();
  f.a.emit(end("held"));
  await f.bus.flush();
  await f.registry.dispose("logical");
  expect(f.registry.get("logical")).toBeNull();
  expect(f.first.disposed).toEqual(["logical"]);
  expect(f.second.disposed).toEqual(["logical"]);
});

it("keeps a quick model retry pinned to the same execution across a switch", async () => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), "revision-quick-"));
  try {
    const quick = f.fallback(join(dir, "models.json"));
    const threadId = "quick";
    const retry = hold();
    const calls: string[] = [];
    f.a.instance.adapter.sendTurn = async input => {
      calls.push(input.model!);
      if (input.model === "own") retry.resolve();
      return { turnId: input.model! };
    };
    await prepareTurn({ threadId, generation: "one" }, () => f.live).dispatch(f.engines, engine =>
      quick.sendTurn(engine, { threadId, model: "fast", text: "go" }, { model: "fast", own: { model: "own" }, onFallback() {} }));
    await f.change();
    f.a.emit({ ...base(threadId, "fast"), type: "turn.completed", ok: false, stopReason: "unknown model fast" });
    await retry.promise;
    f.a.emit(end(threadId, "own"));
    await f.bus.flush();
    expect(calls).toEqual(["fast", "own"]);
    expect(f.sends).toEqual([]);
    expect(f.seen.map(e => e.turnId)).toEqual(["fast"]);
    expect(f.engines.has(threadId)).toBe(false);
    expect(f.first.disposed).toEqual(["logical"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps questions, answers and completion in a saturated log", async () => {
  const lines: string[] = [];
  const bus = new EventBus((_, data) => { lines.push(data); });
  for (let i = 0; i < 4096; i++) bus.publish({ ...base("full"), type: "turn.started" });
  bus.publish(ask("full"));
  bus.publish({ ...base("full"), type: "request.resolved", requestId: "question", behavior: "answer", source: "user" });
  bus.publish(end("full"));
  await bus.flush();
  const types = lines.join("").trim().split("\n").slice(-3).map(line => JSON.parse(line).type);
  expect(types).toEqual(["request.opened", "request.resolved", "turn.completed"]);
});

it("keeps one logical compat instance across real worker rollback and isolates a worker exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "revision-"));
  const root = join(dir, "extensions");
  const host = createExtensionHost(dir);
  const catalog = createExtensionCatalog(root, probeEntry);
  const key = (version: string) => ({ kind: "executor" as const, id: "compat", version });
  const held = new Map<string, ServerResponse>();
  const calls: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url?.endsWith("/models")) return void res.end(JSON.stringify({ data: [{ id: "mock" }] }));
    if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    calls.push(model);
    held.set(model, res);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "written-" + model }, finish_reason: null }] }) + "\n\n");
  });
  const finish = (model: string) => held.get(model)!.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const file = join(dir, "events.ndjson");
  const f = wire((_, data) => writeFileSync(file, data, { flag: "a" }));
  const drivers = () => compatDrivers(root);
  const registry = new ProviderRegistry(Object.assign([], { current: drivers }), {
    compat: { ...f.context, drivers, current: () => host.current("compat") },
  });
  try {
    const [low, high] = (process.env.OMB_TEST_PORTS ?? "24150-24189").split("-").map(Number);
    const port = await freePortBlock([0], low, high - low);
    await new Promise<void>(ready => upstream.listen(port, "127.0.0.1", ready));
    const config = { logical: { driver: "openai-compat", config: { url: "http://127.0.0.1:" + port + "/v1" },
      environment: { OPENAI_COMPAT_API_KEY: "fixture-only" } } };
    execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "compat", "--out", dir]);
    const source = join(dir, "compat", old);
    catalog.stage(source, key(old));
    const bad = "1.0.2";
    for (const version of [next, bad]) {
      const target = join(dir, "compat", version);
      cpSync(source, target, { recursive: true });
      const manifest = join(target, "manifest.json");
      writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }));
      const rows = join(target, "providers.json");
      if (version === bad) writeFileSync(rows, JSON.stringify(JSON.parse(readFileSync(rows, "utf8")).slice(1)));
      catalog.stage(target, key(version));
    }
    await host.change("activate", key(old));
    await registry.load(config);
    const { live, start } = f.attach(registry);
    const events = recordEvents(live.adapter);
    const change = withRevisionChange(host, async version => {
      expect(await registry.reloadRevision(version, config)).toEqual([]);
    }).change;
    const started = async (id: string) => {
      const turn = await start(id);
      await events.until(e => e.type === "content.delta" && e.threadId === id);
      return turn.execution.revision;
    };
    const completed = (id: string) => events.until(e => e.type === "turn.completed" && e.threadId === id);
    expect(await started("held")).toBe(old);
    const original = providerWorkers()[0];
    await expect(change("activate", key(bad))).rejects.toThrow("Missing driver");
    expect(host.current("compat")).toBe(old);
    expect(providerWorkers()).toEqual([original]);
    await change("activate", key(next));
    expect(await started("new")).toBe(next);
    expect(await started("fault")).toBe(next);
    const workers = providerWorkers();
    expect(workers).toHaveLength(2);
    const newer = workers.find(w => w.entry.includes(next))!;
    await change("rollback", key(old));
    expect(registry.get("logical")).toBe(live);
    expect(providerWorkers()).toEqual(workers);
    expect(await started("back")).toBe(old);
    finish("new");
    expect(await completed("new")).toMatchObject({ ok: true });
    expect(f.engines.has("fault")).toBe(true);
    await f.bus.flush();
    expect(readFileSync(file, "utf8")).toContain("written-fault");
    process.kill(newer.pid!, "SIGKILL");
    expect(await completed("fault")).toMatchObject({ ok: false });
    expect(f.engines.has("fault")).toBe(false);
    expect(f.engines.has("held")).toBe(true);
    expect(f.engines.has("back")).toBe(true);
    expect(providerWorkers()).toEqual([original]);
    finish("back");
    finish("held");
    for (const id of ["back", "held"]) expect(await completed(id)).toMatchObject({ ok: true });
    await f.bus.flush();
    const log: RuntimeEvent[] = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(log.filter(e => e.type === "runtime.error").map(e => e.threadId)).toEqual(["fault"]);
    expect(log.filter(e => e.type === "content.delta").map(e => e.delta)).toContain("written-fault");
    expect(log.filter(e => e.type === "turn.completed")).toHaveLength(4);
    expect(calls).toEqual(["held", "new", "fault", "back"]);
    expect(calls.some(id => f.engines.has(id))).toBe(false);
    console.info("compat", { port, pids: workers.map(w => w.pid), calls, failed: "fault", readable: true, remaining: 0 });
    events.stop();
  } finally {
    f.bus.detachAll();
    await f.bus.flush();
    await registry.disposeAll();
    await host.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
    expect(providerWorkers()).toEqual([]);
  }
}, 30000);
