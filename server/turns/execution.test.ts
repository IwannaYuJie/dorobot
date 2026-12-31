import { afterEach, expect, it, vi } from "vitest";
import { newEventId, type ProviderInstance, type RuntimeEvent } from "../contracts.ts";
import { EventBus } from "../harness/bus.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { createTurnExecutions } from "./execution.ts";
import { observeRoomTurn, observeTurnEnds } from "./observe.ts";
import { createTurnOwnership } from "./ownership.ts";
import { prepareTurn } from "./prepare.ts";

const threadId = "sample";
const input = { threadId, text: "go" };
const task = (generation: string) => ({ threadId, generation });
const send = (engine: ProviderInstance) => engine.adapter.sendTurn(input);
const event = (turnId?: string) => ({
  threadId, turnId, provider: "fake", eventId: newEventId(), createdAt: new Date().toISOString(),
});
const end = (turnId?: string): RuntimeEvent => ({ ...event(turnId), type: "turn.completed", ok: true });
function hold() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture(resourceOwner?: () => ReturnType<typeof task>) {
  const driver = makeFakeDriver();
  const ended = vi.fn();
  const owners = createTurnOwnership(ended);
  const revision = vi.fn((engine: ProviderInstance) => engine.instanceId + "-1");
  const engines = createTurnExecutions(revision, owners);
  const events: RuntimeEvent[] = [];
  const bus = new EventBus(() => {}, raw => {
    engines.publish(raw, owned => bus.publish(owned), resourceOwner?.());
    return true;
  });
  observeTurnEnds(bus, owners.ignoreProviderEvent, e => {
    events.push(e);
    if (e.type === "turn.completed") owners.revokeInternalCapabilityForProviderEvent(e);
  }, () => {});
  for (const instanceId of ["a", "b"]) {
    await driver.driver.create({ instanceId, config: {}, environment: {}, enabled: true, displayName: undefined });
  }
  bus.attach([...driver.created.values()].map(source => source.instance));
  cleanup.push(async () => {
    bus.detachAll();
    await bus.flush();
    for (const { instance } of driver.created.values()) await instance.dispose();
    expect(engines.has(threadId)).toBe(false);
  });
  const a = driver.created.get("a")!, b = driver.created.get("b")!;
  function start(generation: string, engine = a.instance) {
    owners.beginInternalCapabilityGeneration(threadId, generation);
    return prepareTurn(task(generation), () => engine).dispatch(engines, send);
  }
  return { a, b, owners, ended, engines, events, start, revision, bus };
}

it("binds before sendTurn and closes a synchronous completion before its ACK", async () => {
  const { a, engines, start, ended, events } = await fixture();
  const ack = hold();
  a.instance.adapter.sendTurn = async () => {
    expect(engines.current(threadId)).toMatchObject({ ...task("first"), instanceId: "a", revision: "a-1" });
    a.emit(end("fast"));
    await ack.pending;
    return { turnId: "fast" };
  };
  const first = start("first");
  expect(ended).toHaveBeenCalledExactlyOnceWith(threadId, "first");
  expect(engines.has(threadId)).toBe(false);
  ack.release();
  expect((await first).turnId).toBe(events[0]!.turnId);
  expect(ended).toHaveBeenCalledTimes(1);
});

it("uses the dispatch channel for ID-less text and completion, including the first event before ACK", async () => {
  const { a, events, start, ended } = await fixture();
  const raw = end();
  a.instance.adapter.sendTurn = async () => {
    await Promise.resolve();
    a.emit({ ...event(), type: "item.completed", itemType: "assistant_text", text: "hello" });
    a.emit(raw);
    return { turnId: "later" };
  };
  const { execution, turnId } = await start("no-id");
  expect(turnId).toBe(execution.executionId);
  expect(events.map(e => [e.providerInstanceId, e.turnId])).toEqual([["a", turnId], ["a", turnId]]);
  expect(ended).toHaveBeenCalledExactlyOnceWith(threadId, "no-id");
  expect(raw.turnId).toBeUndefined();
});

it("links a later unique ACK to the original ID-less stream across a transport callback", async () => {
  const { a, engines, events, start, ended } = await fixture();
  a.instance.adapter.sendTurn = async () => {
    a.emit({ ...event(), type: "turn.started" });
    return { turnId: "receipt" };
  };
  const { execution } = await start("transport");
  a.emit(end("receipt"));
  expect(events.map(e => e.turnId)).toEqual([execution.executionId, execution.executionId]);
  expect(ended).toHaveBeenCalledExactlyOnceWith(threadId, "transport");
  expect(engines.has(threadId)).toBe(false);
});

it("isolates repeated provider ids and a late completion even when the former generation was retired", async () => {
  const { a, engines, owners, ended, events, start } = await fixture();
  const first = await start("first");
  engines.run(first.execution, () => a.emit(end(first.turnId)));
  owners.retiredProviderTurns.retire(first.turnId);
  const next = await start("second");
  expect(next.turnId).not.toBe(first.turnId);
  engines.run(first.execution, () => a.emit(end(first.turnId)));
  expect(engines.current(threadId)).toBe(next.execution);
  engines.run(next.execution, () => a.emit(end(first.turnId)));
  expect(events.map(e => e.turnId)).toEqual([first.turnId, next.turnId]);
  expect(ended.mock.calls).toEqual([[threadId, "first"], [threadId, "second"]]);
});

it("does not guess an unscoped terminal or let an old asynchronous callback clear a new binding", async () => {
  const { a, engines, events, start } = await fixture();
  const late = hold();
  let oldEvent!: Promise<void>;
  a.instance.adapter.sendTurn = async () => {
    oldEvent = late.pending.then(() => a.emit(end()));
    return { turnId: "old" };
  };
  const old = await start("old");
  a.instance.adapter.sendTurn = async () => ({ turnId: "new" });
  const next = await start("new");
  late.release();
  await oldEvent;
  a.emit(end());
  a.emit(end("old"));
  expect(events).toEqual([]);
  expect(engines.current(threadId)).toBe(next.execution);
  engines.run(old.execution, () => a.emit(end("new")));
  expect(events.map(e => e.turnId)).toEqual(["new"]);
});

it("keeps a late startup callback from consuming the replacement’s identical ACK", async () => {
  const { a, engines, start, events, ended } = await fixture();
  const late = hold();
  a.instance.adapter.sendTurn = async () => {
    await late.pending;
    a.emit(end("shared"));
    return { turnId: "shared" };
  };
  const first = start("slow");
  a.instance.adapter.sendTurn = async () => ({ turnId: "shared" });
  const next = await start("next");
  late.release();
  const previous = await first;
  expect(previous.turnId).not.toBe(next.turnId);
  expect(events).toEqual([]);
  expect(engines.current(threadId)).toBe(next.execution);
  a.emit(end("shared"));
  expect(ended.mock.calls).toEqual([[threadId, "slow"], [threadId, "next"]]);
});

it("keeps two interleaved targets on one room thread separate before and after ACK", async () => {
  const { a, b, bus, engines, start, events } = await fixture();
  const ack = hold();
  a.instance.adapter.sendTurn = async () => {
    a.emit({ ...event("shared"), type: "turn.started" });
    await ack.pending;
    a.emit(end());
    return { turnId: "shared" };
  };
  const first = start("room-a");
  const replies: string[] = [];
  observeRoomTurn(bus, {
    threadId, turnId: () => undefined, ignore: e => e.providerInstanceId !== "b",
    observe: () => {}, text: text => replies.push(text), complete: () => replies.push("done"),
  });
  b.instance.adapter.sendTurn = async () => ({ turnId: "shared" });
  const second = await start("room-b", b.instance);
  engines.run(second.execution, () => b.emit({ ...event(), type: "item.completed", itemType: "assistant_text", text: "B" }));
  ack.release();
  const old = await first;
  expect(engines.get(threadId, "a")).toBeUndefined();
  expect(engines.get(threadId)).toBe(b.instance);
  expect(replies).toEqual(["B"]);
  engines.run(second.execution, () => b.emit(end()));
  expect(replies).toEqual(["B", "done"]);
  expect(old.turnId).not.toBe(second.turnId);
  expect(events.map(e => e.turnId)).toEqual([old.turnId, second.turnId, old.turnId, second.turnId]);
});

it("releases the former target without folding its completion into the replacement's resources", async () => {
  let owner = task("prior");
  const { engines, a, b, start, events } = await fixture(() => owner);
  const prior = await start("prior");
  owner = task("next");
  const next = await start("next", b.instance);
  engines.run(prior.execution, () => a.emit(end()));
  expect(events).toEqual([]);
  expect(engines.get(threadId, "a")).toBeUndefined();
  expect(engines.current(threadId)).toBe(next.execution);
  engines.run(next.execution, () => b.emit(end()));
  expect(events.map(e => e.turnId)).toEqual([next.turnId]);
});

it("selects only on first dispatch and steers the selected instance even after the default changes", async () => {
  const { a, b, engines, events, revision } = await fixture();
  let chosen = a.instance;
  const select = vi.fn(() => chosen);
  const queued = prepareTurn({ ...task("queued"), runId: "run", assignmentId: "assignment" }, select);
  expect(select).not.toHaveBeenCalled();
  expect(revision).not.toHaveBeenCalled();
  expect(engines.has(threadId)).toBe(false);
  chosen = b.instance;
  const { execution, turnId } = await queued.dispatch(engines, send);
  expect(execution).toMatchObject({ ...task("queued"), instanceId: "b", runId: "run", assignmentId: "assignment", revision: "b-1" });
  expect(Object.isFrozen(execution)).toBe(true);
  chosen = a.instance;
  revision.mockReturnValue("b-2");
  b.instance.adapter.steer = vi.fn(async () => {
    b.emit(end());
    return "steered" as const;
  });
  const live = engines.get(threadId)!;
  await engines.withEngine(threadId, live, () => live.adapter.steer!(threadId, "more"));
  expect(b.instance.adapter.steer).toHaveBeenCalledExactlyOnceWith(threadId, "more");
  expect(events[0]?.turnId).toBe(turnId);
  expect(execution.revision).toBe("b-1");
  expect(select).toHaveBeenCalledTimes(1);
});

it.each([false, true])("stops during setup only on the same generation, replaced=%s", async replaced => {
  const { a, owners, engines, start } = await fixture();
  const ack = hold();
  const stop = vi.fn(async () => {});
  owners.startDirect(task("stop"));
  a.instance.adapter.sendTurn = async () => { await ack.pending; return { turnId: "stopped" }; };
  let stopped = false;
  const dispatch = owners.guardDirectDispatch(task("stop"), start("stop"), () => stopped, stop);
  stopped = true;
  owners.revokeInternalCapabilityGeneration(threadId, "stop");
  if (replaced) {
    owners.startDirect(task("next"));
    a.instance.adapter.sendTurn = async () => ({ turnId: "next" });
    await start("next");
  }
  ack.release();
  const result = await dispatch;
  expect(result.cancelled).toBe(true);
  engines.settle(result.value.execution);
  expect(stop).toHaveBeenCalledTimes(replaced ? 0 : 1);
  expect(engines.current(threadId)?.generation).toBe(replaced ? "next" : undefined);
  if (replaced) a.emit(end("next"));
});

it("returns only its own binding on a synchronous throw or a delayed startup failure", async () => {
  const { a, engines, start } = await fixture();
  a.instance.adapter.sendTurn = () => { throw new Error("sync"); };
  await expect(start("sync")).rejects.toThrow("sync");
  expect(engines.has(threadId)).toBe(false);
  const gate = hold();
  a.instance.adapter.sendTurn = async () => { await gate.pending; throw new Error("late"); };
  const failed = start("failed");
  a.instance.adapter.sendTurn = async () => ({ turnId: "latest" });
  const latest = await start("latest");
  gate.release();
  await expect(failed).rejects.toThrow("late");
  expect(engines.current(threadId)).toBe(latest.execution);
  a.emit(end("latest"));
});

it("recognizes a unique second receipt on a socket opened by an ID-less first turn", async () => {
  const { a, engines, start, events, ended } = await fixture();
  a.instance.adapter.sendTurn = async () => {
    a.emit(end());
    return { turnId: "" };
  };
  const first = await start("no-id");
  a.instance.adapter.sendTurn = async () => ({ turnId: "unique" });
  const second = await start("second");
  engines.run(first.execution, () => a.emit(end(second.turnId)));
  expect(events.map(e => e.turnId)).toEqual([first.execution.executionId, "unique"]);
  expect(ended.mock.calls).toEqual([[threadId, "no-id"], [threadId, "second"]]);
  expect(engines.has(threadId)).toBe(false);
});
