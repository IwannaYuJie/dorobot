import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { RuntimeCoordinator } from "../runtime-coordinator.ts";
import { openRuntimeStore } from "../runtime/store.ts";
import { RoutineManager } from "../routines.ts";
import { createReadAndDraft, READ_AND_DRAFT_REFUSAL } from "../read-and-draft.ts";
import { expect, it, vi } from "vitest";
import { newEventId, type RuntimeEvent } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { createTurnExecutions } from "./execution.ts";
import { createTurnOwnership } from "./ownership.ts";
import { prepareTurn } from "./prepare.ts";
import { createRevisionProxy } from "./revision-proxy.ts";
import { createTurnSettlement } from "./settle.ts";

const threadId = "chat";
const base = (turnId = "native") => ({
  threadId, turnId, provider: "fake", providerInstanceId: "logical", eventId: newEventId(), createdAt: new Date().toISOString(),
});
const ask = (): RuntimeEvent => ({
  ...base(), type: "request.opened", requestId: "q", requestType: "question", tool: "ask", summary: "Which?",
});
const done = (ok = true): RuntimeEvent => ({ ...base(), type: "turn.completed", ok });
const usage = (turnId: string, input: number) => ({
  ...base(turnId), type: "thread.token-usage.updated" as const, input, output: 1, contextTokens: input + 1,
});

async function endpoint() {
  const fake = makeFakeDriver();
  const instance = await fake.driver.create({ instanceId: "logical", config: {}, environment: {}, enabled: true, displayName: undefined });
  const answer = vi.fn(async () => "answered" as const);
  const stop = vi.fn(async () => {});
  const steer = vi.fn(async () => "steered" as const);
  const clear = vi.fn();
  Object.assign(instance.adapter, { respondToRequest: answer, interruptTurn: stop, steer, clearTemporaryTools: clear,
    sendTurn: async () => ({ turnId: "native" }) });
  return { instance, emit: fake.created.get("logical")!.emit, disposed: fake.disposed, answer, stop, steer, clear };
}

async function fixture(fold?: (event: RuntimeEvent) => void) {
  const a = await endpoint(), b = await endpoint();
  const turns = createTurnExecutions((): string => proxy.revision, createTurnOwnership(() => {}));
  const proxy = createRevisionProxy(a.instance, "a", { turns: () => turns, written: async () => {} });
  const events: RuntimeEvent[] = [];
  const late: RuntimeEvent[] = [];
  proxy.instance.adapter.onEvent(event => turns.publish(event, owned => {
    events.push(owned);
    fold?.(owned);
  }, undefined, event => late.push(event)));
  const start = (generation: string, runId?: string, assignmentId?: string) =>
    prepareTurn({ threadId, generation, runId, assignmentId }, () => proxy.instance)
      .dispatch(turns, engine => engine.adapter.sendTurn({ threadId, text: "test" }));
  const reply = (id: string) => turns.replies.respondToRequest(threadId, id, { behavior: "answer", message: "picked" });
  return { a, b, proxy, turns, start, events, late, reply };
}

it("does not send a late answer to the selected revision after the request has settled", async () => {
  const { a, b, proxy, start } = await fixture();
  await start("old");
  a.emit(ask());
  a.emit({ ...base(), type: "request.resolved", requestId: "q", behavior: "answer", source: "user" });
  a.emit(done());
  proxy.select("b", b.instance);
  await start("new");
  expect(await proxy.instance.adapter.respondToRequest(threadId, "q", { behavior: "answer" })).toBe("unavailable");
  expect(b.answer).not.toHaveBeenCalled();
  b.emit(done());
});

it("keeps usage and context with the original turn on the same thread", () => {
  const settlement = createTurnSettlement();
  settlement.record(usage("old", 7));
  settlement.record(usage("new", 23));
  const take = (turnId: string) => settlement.takeUsage({ ...base(turnId), type: "turn.completed", ok: true });
  expect(take("old")).toMatchObject({ tokens: { input: 7 }, lastContext: { tokens: 8 } });
  expect(take("new")).toMatchObject({ tokens: { input: 23 }, lastContext: { tokens: 24 } });
  expect(settlement.turnUsage.size + settlement.turnContext.size).toBe(0);
});

it("rolls new work back while each outstanding card still reaches its original process exactly once", async () => {
  const { a, b, proxy, turns, start, events, reply } = await fixture();
  const old = await start("first");
  a.emit(ask());
  a.emit(done());
  expect(turns.has(threadId)).toBe(false);
  proxy.select("b", b.instance);
  const next = await start("second");
  b.emit(ask());
  b.emit(done());
  proxy.select("a", a.instance);
  const back = await start("back");
  const [first, second] = events.filter(event => event.type === "request.opened");
  expect(first.turnId).toBe(old.turnId);
  expect(second.turnId).toBe(next.turnId);
  expect(first.requestId).not.toBe(second.requestId);
  expect(back.execution.revision).toBe("a");
  expect(b.disposed).toHaveLength(0);
  expect(await reply(second.requestId!)).toBe("answered");
  expect(await reply(second.requestId!)).toBe("unavailable");
  expect(b.answer).toHaveBeenCalledExactlyOnceWith(threadId, "q", { behavior: "answer", message: "picked" });
  expect(b.disposed).toEqual(["logical"]);
  expect(a.answer).not.toHaveBeenCalled();
  expect(await reply(first.requestId!)).toBe("answered");
  expect(a.answer).toHaveBeenCalledTimes(1);
  expect(turns.current(threadId)).toBe(back.execution);
  a.emit(done());
  expect(turns.has(threadId)).toBe(false);
});

it("settles a late native timeout only on its own card without touching the new turn", async () => {
  const { a, b, proxy, turns, start, events, late, reply } = await fixture();
  await start("first");
  a.emit(ask());
  a.emit(done());
  proxy.select("b", b.instance);
  const next = await start("second");
  b.emit(ask());
  a.emit({ ...base(), type: "request.resolved", requestId: "q", behavior: "deny", source: "timeout" });
  expect(late.map(e => e.requestId)).toEqual([events[0].requestId]);
  expect(events.map(e => e.type)).toEqual(["request.opened", "turn.completed", "request.opened"]);
  expect(await reply(events[0].requestId!)).toBe("unavailable");
  expect(turns.current(threadId)).toBe(next.execution);
  expect(b.answer).not.toHaveBeenCalled();
  expect(await reply(events[2].requestId!)).toBe("answered");
  b.emit(done());
  expect(a.disposed).toEqual(["logical"]);
});

it("releases failed requests and in-flight grants on the same endpoint as steer and stop", async () => {
  const { a, b, turns, proxy, events, start, reply } = await fixture();
  const { execution } = await start("worker", undefined, "assignment-1");
  delete b.instance.adapter.steer;
  a.emit(ask());
  proxy.select("b", b.instance);
  const engine = turns.get(threadId)!;
  await turns.withEngine(threadId, engine, () => engine.adapter.steer!(threadId, "more"));
  await engine.adapter.interruptTurn(threadId);
  engine.adapter.clearTemporaryTools?.(threadId, "worker");
  expect(turns.current(threadId)?.assignmentId).toBe(execution.assignmentId);
  a.emit(done(false));
  expect(await reply(events[0].requestId!)).toBe("unavailable");
  for (const fn of [a.steer, a.stop, a.clear]) expect(fn).toHaveBeenCalledTimes(1);
  for (const fn of [b.steer, b.stop, b.clear, a.answer]) expect(fn).not.toHaveBeenCalled();
  expect(a.disposed).toEqual(["logical"]);
  expect(turns.has(threadId)).toBe(false);
});

it("keeps tool output paired by logical turn and releases unfinished items with their turn", () => {
  const s = createTurnSettlement();
  const tool = (id: string): RuntimeEvent => ({ ...base(id), type: "item.started", itemId: "same", itemType: "tool" });
  s.startTool(tool("first"), "old-card");
  s.startTool(tool("second"), "new-card");
  expect(s.finishTool(tool("first"))).toBe("old-card");
  expect(s.finishTool(tool("first"))).toBeUndefined();
  expect(s.finishTool(tool("second"))).toBe("new-card");
  s.startTool(tool("third"), "orphan");
  s.takeUsage({ ...base("third"), type: "turn.completed", ok: false });
  expect(s.finishTool(tool("third"))).toBeUndefined();
});

it("releases an ended parent while waiting and consumes duplicate persisted reports once by assignment id after restart", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "reports-"));
  const { a, b, proxy, start, turns } = await fixture();
  const root = { botId: "chief", threadId };
  const resumes: string[] = [];
  const open = () => new RuntimeCoordinator({ dataDir, host: {
    validate: () => undefined, busy: () => false, chiefOf: () => true, levelOf: () => ({ level: "ask" }),
    names: node => ({ assignee: node.botId, requester: "chief", person: "owner" }),
    park() {}, report() {}, changed() {},
    async run(node, resumed, _signal, composed) {
      if (resumed) resumes.push(composed.text);
      return { ok: true, text: node.botId + " complete" };
    },
  } });
  let coordinator = open();
  try {
    await start("parent");
    coordinator.beginTurn({ id: "parent", address: root, brief: "Run the report", level: "ask", origin: { kind: "user", request: "Report" } });
    const { node } = coordinator.enqueue(root, "parent", undefined, { botId: "worker", threadId: "child" }, "Work", { rework: false });
    a.emit(done());
    coordinator.endTurn("parent", { ok: true, text: "" });
    proxy.select("b", b.instance);
    await setImmediate();
    expect(a.disposed).toEqual(["logical"]);
    expect(turns.has(threadId)).toBe(false);
    expect(coordinator.node("parent")?.status).toBe("waiting");
    coordinator.tick();
    await setImmediate();
    expect(coordinator.node(node.id)?.reported).toBe(true);
    coordinator.close();
    coordinator = open();
    expect(coordinator.node("parent")?.status).toBe("waiting");
    const db = openRuntimeStore(join(dataDir, "runtime.db"));
    try {
      const [report] = db.inbox({ threadId }, true);
      expect(report.assignmentId).toBe(node.id);
      db.addInbox({ ...report, id: newEventId() });
    } finally { db.close(); }
    coordinator.tick();
    coordinator.endTurn("parent", { ok: false, text: "late initial completion" });
    await setImmediate();
    coordinator.tick();
    expect(resumes).toHaveLength(1);
    expect(resumes[0].split(node.id)).toHaveLength(2);
    const state = coordinator.status("parent")!;
    expect(state.inbox.filter(i => i.assignmentId === node.id && i.deliveredAt)).toHaveLength(2);
    expect(state.assignment).toMatchObject({ status: "completed", executions: 2, result: "chief complete" });
  } finally {
    coordinator.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("dispatches the accepted routine snapshot and settles its run id even after another revision is selected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scheduled-"));
  let now = Date.now(), busy = true;
  const f = await fixture(e => manager.handleRuntimeEvent(e));
  const dispatched: string[] = [];
  const manager = new RoutineManager({
    file: join(dir, "routines.json"), now: () => now, emit() {}, botState: () => busy ? "busy" : "ready",
    createTask: () => ({ threadId }),
    directTurn: id => ({ routineRunId: f.turns.current(id)?.runId }),
    async startTurn(_bot, _thread, prompt, runOn, _trigger, _fail, runId) {
      dispatched.push(prompt, runOn);
      await f.start("routine", runId);
    },
  });
  try {
    const routine = manager.create({ name: "Daily", prompt: "Original work", botId: "reporter", runOn: "cloud",
      schedule: { type: "once", at: now + 60_000 } });
    now = routine.nextRunAt!;
    await manager.tick();
    const [accepted] = manager.listRuns();
    manager.update(routine.id, { name: "Changed", prompt: "Future work", runOn: "maus" });
    busy = false;
    await manager.tick();
    expect(dispatched).toEqual([expect.stringContaining("Original work"), "cloud"]);
    expect(f.turns.current(threadId)?.runId).toBe(accepted.id);
    f.proxy.select("b", f.b.instance);
    f.a.emit({ ...base(), type: "item.completed", itemType: "assistant_text", text: "Original result" });
    f.a.emit({ ...base(), type: "turn.completed", ok: true, cost: 0.25 });
    await setImmediate();
    expect(manager.listRuns()[0]).toMatchObject({ id: accepted.id, routineName: "Daily", output: "Original result", status: "completed", cost: 0.25 });
    expect(f.turns.has(threadId)).toBe(false);
    expect(f.a.disposed).toEqual(["logical"]);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps an unversioned adapter's native id and consumes the public answer only once during delivery", async () => {
  const native = await endpoint();
  const turns = createTurnExecutions(() => "built-in", createTurnOwnership(() => {}));
  const binding = turns.bind({ threadId, generation: "first" }, native.instance);
  turns.identify(binding, "native");
  const events: RuntimeEvent[] = [];
  turns.publish(ask(), e => events.push(e));
  const id = events[0].requestId!;
  const decision = { behavior: "answer" as const, message: "chosen" };
  const first = turns.replies.respondToRequest(threadId, id, decision);
  expect(await turns.replies.respondToRequest(threadId, id, decision)).toBe("unavailable");
  expect(await first).toBe("answered");
  expect(native.answer).toHaveBeenCalledExactlyOnceWith(threadId, "q", decision);
  turns.publish(done(), e => events.push(e));
  expect(turns.has(threadId)).toBe(false);
});

it("drops an abandoned request by its card id and releases only that revision", async () => {
  const { a, b, proxy, start, turns, reply, events } = await fixture();
  await start("old");
  a.emit(ask());
  a.emit(done());
  proxy.select("b", b.instance);
  await start("new");
  b.emit(ask());
  const [old, next] = events.filter(e => e.type === "request.opened");
  turns.replies.close(old.requestId!);
  await setImmediate();
  expect(a.disposed).toEqual(["logical"]);
  expect(await reply(old.requestId!)).toBe("unavailable");
  expect(await reply(next.requestId!)).toBe("answered");
  expect(b.answer).toHaveBeenCalledTimes(1);
  b.emit(done());
});

it("routes a read-and-draft refusal to the native request without interrupting the turn", async () => {
  const native = await endpoint();
  const answer = vi.fn(async (_thread: string, id: string) => id === "q" ? "rejected" as const : "unavailable" as const);
  native.instance.adapter.respondToRequest = answer;
  const turns = createTurnExecutions(() => "built-in", createTurnOwnership(() => {}));
  const binding = turns.bind({ threadId, generation: "brief" }, native.instance);
  turns.identify(binding, "native");
  const release = vi.fn();
  const fence = createReadAndDraft({
    runFor: () => ({ id: "run", routineId: "daily", routineName: "Daily", target: "bot", botId: "chief", runOn: "maus",
      scheduledFor: 0, status: "running", manual: false, createdAt: 0, threadId, access: "read-and-draft" }),
    adapter: () => turns.replyAdapter(native.instance),
    stale: () => false, decide() {}, release, mayDraft: () => false, drafted() {},
  });
  const bot = { id: "chief", name: "Chief", modelSelection: { instanceId: "logical" } };
  let id = "";
  turns.publish({ ...base(), type: "request.opened", requestId: "q", requestType: "permission", tool: "Write", summary: "Write" }, event => {
    if (event.type !== "request.opened") return;
    id = event.requestId!;
    expect(fence.answers(event, bot, vi.fn())).toBe(true);
  });
  await setImmediate();
  expect(id).not.toBe("q");
  expect(release).toHaveBeenCalledExactlyOnceWith(threadId);
  expect.soft(native.stop).not.toHaveBeenCalled();
  expect.soft(answer).toHaveBeenCalledExactlyOnceWith(threadId, "q", { behavior: "deny", message: READ_AND_DRAFT_REFUSAL });
  expect(await turns.replies.respondToRequest(threadId, id, { behavior: "deny" })).toBe("unavailable");
  turns.settle(binding.execution);
});

it("answers an unscoped native request after a reused turn id falls back to the execution id", async () => {
  const native = await endpoint();
  const turns = createTurnExecutions(() => "built-in", createTurnOwnership(() => {}));
  const start = (generation: string) => prepareTurn({ threadId, generation }, () => native.instance)
    .dispatch(turns, engine => engine.adapter.sendTurn({ threadId, text: "test" }));
  turns.settle((await start("previous")).execution);
  const next = await start("current");
  expect(next.turnId).toBe(next.execution.executionId);
  const events: RuntimeEvent[] = [];
  turns.publish(ask(), event => events.push(event));
  const card = events[0];
  expect.soft(card.turnId).toBe(next.turnId);
  expect.soft(card.requestId).not.toBe("q");
  expect(await turns.replies.respondToRequest(threadId, card.requestId!, { behavior: "answer" })).toBe("answered");
  expect(native.answer).toHaveBeenCalledExactlyOnceWith(threadId, "q", { behavior: "answer" });
  turns.settle(next.execution);
});

it.each(["early", "reused"])("settles only the matching late native resolution (%s request)", async mode => {
  const native = await endpoint();
  const ownership = createTurnOwnership(() => {});
  if (mode === "reused") ownership.claimProviderId("native");
  const turns = createTurnExecutions(() => "built-in", ownership);
  const binding = turns.bind({ threadId, generation: "old" }, native.instance);
  const events: RuntimeEvent[] = [];
  if (mode === "reused") turns.identify(binding, "native");
  turns.publish({ ...ask(), turnId: mode === "early" ? undefined : "native" }, event => events.push(event));
  const turnId = turns.identify(binding, "native");
  expect(turnId).toBe(binding.execution.executionId);
  turns.settle(binding.execution, true);
  const next = turns.bind({ threadId, generation: "new" }, native.instance);
  turns.identify(next, "next");
  const late = vi.fn();
  const deliver = vi.fn();
  const resolved: RuntimeEvent = { ...base(), type: "request.resolved", requestId: "q", behavior: "deny", source: "timeout" };
  turns.publish({ ...resolved, providerInstanceId: "other" }, deliver, undefined, late);
  turns.publish({ ...resolved, turnId: "other" }, deliver, undefined, late);
  turns.publish({ ...resolved, turnId: "next" }, deliver, undefined, late);
  expect(late).not.toHaveBeenCalled();
  turns.publish(resolved, deliver, undefined, late);
  turns.publish(resolved, deliver, undefined, late);
  expect(late).toHaveBeenCalledExactlyOnceWith({ ...resolved, turnId, requestId: events[0].requestId });
  expect(deliver).not.toHaveBeenCalled();
  expect(await turns.replies.respondToRequest(threadId, events[0].requestId!, { behavior: "answer" })).toBe("unavailable");
  expect(native.answer).not.toHaveBeenCalled();
  expect(turns.current(threadId)).toBe(next.execution);
  turns.settle(next.execution);
});
