import { expect, it, vi } from "vitest";
import { createTurnOwnership } from "./ownership.ts";
import { createTurnRelease } from "./release.ts";

const old = { threadId: "thread", generation: "old" };
const next = { threadId: "thread", generation: "new" };

it("retires a stopped provider id on replacement, even if Stop already ended its grant", () => {
  const end = vi.fn();
  const turns = createTurnOwnership(end);
  turns.startDirect(old);
  turns.beginInternalCapabilityGeneration("thread", "old");
  turns.bindInternalCapabilityToProviderTurn("thread", "old", "p1");
  turns.revokeInternalCapabilityGeneration("thread", "old");
  turns.startDirect(next, "p1");
  turns.beginInternalCapabilityGeneration("thread", "new");
  turns.bindInternalCapabilityToProviderTurn("thread", "new", "p2");
  expect(turns.ignoreProviderEvent({ threadId: "thread", turnId: "p1" })).toBe(true);
  turns.revokeInternalCapabilityForProviderEvent({ threadId: "thread", turnId: "p1" });
  turns.revokeInternalCapabilityForProviderEvent({ threadId: "other", turnId: "p2" });
  turns.revokeInternalCapabilityGeneration("thread", "old");
  expect(end.mock.calls).toEqual([["thread", "old"]]);
  expect(turns.activeInternalGenerationByThread.get("thread")).toBe("new");
  const event = { threadId: "thread", turnId: "p2" };
  expect(turns.ignoreProviderEvent(event)).toBe(false);
  turns.revokeInternalCapabilityForProviderEvent(event);
  turns.revokeInternalCapabilityForProviderEvent(event);
  expect(end.mock.calls).toEqual([["thread", "old"], ["thread", "new"]]);
});

it("closes a synchronous terminal event at bind, without assigning unknown events to the current turn", () => {
  const end = vi.fn();
  const turns = createTurnOwnership(end);
  turns.beginInternalCapabilityGeneration("thread", "old");
  turns.revokeInternalCapabilityForProviderEvent({ threadId: "thread", turnId: "early" });
  expect(end).not.toHaveBeenCalled();
  turns.bindInternalCapabilityToProviderTurn("thread", "old", "early");
  turns.beginInternalCapabilityGeneration("thread", "new");
  turns.bindInternalCapabilityToProviderTurn("thread", "old", "delayed");
  turns.revokeInternalCapabilityForProviderEvent({ threadId: "thread", turnId: "delayed" });
  expect(end).toHaveBeenCalledExactlyOnceWith("thread", "old");
  expect(turns.activeInternalGenerationByThread.get("thread")).toBe("new");
});

it.each([false, true])("cancels during startup without stopping a successor, replaced=%s", async replaced => {
  const turns = createTurnOwnership(vi.fn());
  const stop = vi.fn(async () => {});
  turns.startDirect(old);
  const pending = turns.pendingCancelledProviderHandshakes;
  pending.mark("thread", "direct:old");
  const clear = pending.waitForClear("thread");
  const ack = turns.guardDirectDispatch(old, Promise.resolve("p1"), () => true, stop);
  if (replaced) turns.startDirect(next);
  const result = await ack;
  expect(result.cancelled).toBe(true);
  expect(stop).toHaveBeenCalledTimes(replaced ? 0 : 1);
  turns.retiredProviderTurns.retire(result.value);
  pending.clear("thread", "direct:old");
  await clear;
  expect(pending.has("thread")).toBe(false);
  expect(turns.ignoreProviderEvent({ threadId: "thread", turnId: "p1" })).toBe(true);
  expect(turns.ignoreProviderEvent({ threadId: "thread", turnId: "p2" })).toBe(false);
});

it("keeps the new device, tool waiters and settlement when the previous reply returns late", () => {
  const cancel = vi.fn(), stop = vi.fn();
  const seats = createTurnRelease(cancel, stop);
  const resources = seats.turnResources;
  const first = seats.beginResources("thread", "old");
  expect(resources.claim("desktop", first)).toBe(true);
  resources.startWaiting("browser", first);
  seats.teamComputerTurns.set("thread", { owner: first, computerId: "old-pc", botId: "a" });
  const replacement = seats.beginResources("thread", "new");
  expect(resources.waitPosition("browser", first)).toBeUndefined();
  expect(resources.claim("desktop", replacement)).toBe(true);
  resources.startWaiting("browser", replacement);
  seats.turnComputerResources.set("thread", { owner: next, resource: "desktop" });
  seats.autoVmClaims.set("thread", { owner: next, claim: async () => {}, attempts: 0 });
  seats.teamComputerTurns.set("thread", { owner: next, computerId: "new-pc", botId: "b" });
  seats.settlingResourceOwners.set("thread", "new");
  seats.releaseTurnResources(old);
  seats.releaseTurnComputer(old);
  expect(cancel).toHaveBeenCalledExactlyOnceWith("thread", "old");
  expect(stop).toHaveBeenCalledExactlyOnceWith("a", "thread");
  expect(seats.currentOwner(next)).toBe(true);
  expect(resources.owns("desktop", next)).toBe(true);
  expect(resources.waitPosition("browser", next)).toBe(1);
  expect(seats.autoVmClaims.get("thread")?.owner).toEqual(next);
  expect(seats.turnComputerResources.get("thread")?.owner).toEqual(next);
  expect(seats.teamComputerTurns.get("thread")?.computerId).toBe("new-pc");
  expect(seats.settlingResourceOwners.get("thread")).toBe("new");
  seats.releaseTurnResources(replacement);
  expect(resources.free("desktop")).toBe(true);
  expect(resources.waitPosition("browser", next)).toBeUndefined();
  expect(stop).toHaveBeenCalledTimes(2);
});

it("cleans holders and queues even when cancelling a device request fails", () => {
  const seats = createTurnRelease(() => { throw new Error("cancel failed"); }, vi.fn());
  const owner = seats.beginResources("thread", "old");
  seats.turnResources.startWaiting("browser", owner);
  seats.turnResources.startWaiting("browser", next);
  seats.turnResources.claim("phone", owner);
  expect(() => seats.releaseTurnResources(owner)).toThrow("cancel failed");
  expect(seats.turnResources.waitPosition("browser", owner)).toBeUndefined();
  expect(seats.turnResources.claim("browser", next)).toBe(true);
  expect(seats.turnResources.free("phone")).toBe(true);
  expect(seats.turnResourceOwners.size).toBe(0);
});
