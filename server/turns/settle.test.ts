import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { EventBus } from "../harness/bus.ts";
import { saveSoon } from "../save-batch.ts";
import { afterCommit, observeRoomTurn, observeTurnEnds, observeTurnFold } from "./observe.ts";
import { createTurnSettlement } from "./settle.ts";

const base = { threadId: "chat", turnId: "a", provider: "sample", createdAt: "2026-01-01T00:00:00Z" };
const completed = { ...base, type: "turn.completed", eventId: "done", ok: true } as const;
const answer = { ...base, type: "item.completed", itemType: "assistant_text", itemId: "1", text: "hello", eventId: "answer" } as const;
const keep = () => false;

it("keeps the two early slots, trace and fold synchronous through a nested answer and one batched save", async () => {
  const bus = new EventBus(() => {});
  const order: string[] = [];
  const save = () => saveSoon(order, () => order.push("saved"));
  observeTurnEnds(bus, keep, (e) => order.push("watch " + e.type), () => order.push("memory"));
  bus.subscribe((e) => order.push("middle " + e.type));
  observeTurnFold(bus, keep, createTurnSettlement(), (e) => order.push("trace " + e.type), (e) => {
    save();
    if (e.type === "request.opened") {
      order.push("card");
      afterCommit(() => {
        order.push("question");
        bus.publish({ ...base, type: "request.resolved", requestId: "q", eventId: "r", behavior: "answer", source: "user" });
      });
      order.push("return");
    } else if (e.type === "request.resolved") order.push(e.behavior);
  });
  bus.publish({ ...base, type: "request.opened", requestId: "q", eventId: "q", requestType: "question", tool: "ask", summary: "Name?" });
  expect(order).toEqual([
    "watch request.opened", "middle request.opened", "trace request.opened", "card", "question",
    "watch request.resolved", "middle request.resolved", "trace request.resolved", "answer", "return", "saved",
  ]);
  await bus.flush();
});

it("merges deltas, saves each reply once and books the final total once before notifying", async () => {
  const bus = new EventBus(() => {});
  const settlement = createTurnSettlement();
  const order: string[] = [];
  observeTurnEnds(bus, keep, (e) => { if (e.type === "turn.completed") order.push("end"); }, () => order.push("memory"));
  observeTurnFold(bus, keep, settlement, (e) => {
    if (e.type === "turn.completed") order.push("trace");
  }, (e) => {
    if (e.type === "content.delta") order.push(e.delta);
    if (e.type === "item.completed") order.push("message");
    if (e.type === "thread.token-usage.updated") settlement.record(e);
    if (e.type === "turn.completed") {
      const { tokens, lastContext } = settlement.takeUsage(e);
      order.push("usage " + tokens?.input + "/" + lastContext?.tokens);
      afterCommit(() => {
        order.push("notify");
        bus.publish({ ...completed, eventId: "nested" });
      });
    }
  });
  for (const delta of ["he", "llo"]) bus.publish({ ...base, type: "content.delta", itemId: "1", streamKind: "assistant_text", eventId: delta, delta });
  bus.publish(answer);
  bus.publish({ ...answer, eventId: "again" });
  for (const input of [3, 5]) bus.publish({ ...base, type: "thread.token-usage.updated", input, output: 1, contextTokens: 10, eventId: String(input) });
  bus.publish({ ...completed, usage: { input: 8, output: 1 } });
  bus.publish(completed);
  bus.publish({ ...base, type: "session.exited", eventId: "exit" });
  await bus.flush();
  expect(order).toEqual(["hello", "message", "end", "memory", "trace", "usage 8/10", "notify"]);
  expect(settlement.turnUsage.size + settlement.turnContext.size).toBe(0);
});

it("uses the last report after a terminal error and does not let a notification failure change the outcome", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const settlement = createTurnSettlement();
    const results: unknown[] = [];
    for (const input of [4, 9]) settlement.record({ ...base, type: "thread.token-usage.updated", eventId: String(input), input, output: 1 });
    const error: RuntimeEvent = { ...base, eventId: "error", type: "runtime.error", terminal: true, message: "ended" };
    for (const e of [error, error, { ...completed, ok: false }, completed, { ...completed, turnId: "b" }]) {
      settlement.apply(e, (event) => {
        if (event.type === "runtime.error") results.push(event.message);
        if (event.type !== "turn.completed") return;
        results.push(event.ok, settlement.takeUsage(event).tokens?.input);
        afterCommit(() => { throw new Error("offline"); });
        results.push("released");
      });
    }
    afterCommit(async () => { throw new Error("offline"); });
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(results).toEqual(["ended", false, 9, "released", true, undefined, "released"]);
  } finally {
    warn.mockRestore();
  }
});

it("observes only the current room speaker, unsubscribes before a nested terminal and supports early cancellation", async () => {
  const bus = new EventBus(() => {});
  const seen: string[] = [];
  const options = {
    threadId: base.threadId, turnId: () => base.turnId, ignore: keep, observe: () => {},
    text: (s: string) => seen.push(s),
    complete: () => {
      seen.push("end");
      bus.publish(completed);
    },
  };
  observeRoomTurn(bus, options);
  bus.publish({ ...answer, turnId: "old" });
  bus.publish({ ...answer, threadId: "other" });
  bus.publish(answer);
  bus.publish({ ...answer, eventId: "duplicate" });
  bus.publish(completed);
  observeRoomTurn(bus, options)();
  bus.publish({ ...answer, itemId: "later" });
  await bus.flush();
  expect(seen).toEqual(["hello", "end"]);
});
