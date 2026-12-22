import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHIEF_STOPPED_TURN_NAME, PERSON_STOPPED_TURN_NAME } from "../shared/client-cancel.ts";
import type { WireMessage as Message } from "../shared/wire.ts";
import {
  ChiefInterruptGuard,
  ChiefStops,
  chiefStoppedTurnRow,
  pickDelegatedNodeForBot,
} from "./chief-interrupt.ts";
import { createCoordinator, type CoordinatorHost, type HandoffView } from "./coordinator.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeCoordinator() {
  const dir = mkdtempSync(join(tmpdir(), "omb-chief-interrupt-"));
  dirs.push(dir);
  const started: HandoffView[] = [];
  const resumed: Array<{ node: HandoffView; text: string }> = [];
  const aborted: string[] = [];
  const host: CoordinatorHost = {
    validate: () => undefined,
    busy: () => false,
    run: (node, isResumed, signal, composed) => {
      if (isResumed) {
        resumed.push({ node, text: composed?.text ?? "" });
        return Promise.resolve({ ok: true, text: "resumed" });
      }
      started.push(node);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted.push(node.id);
          resolve({ ok: false, text: "aborted" });
        }, { once: true });
      });
    },
    park: () => {},
    report: () => {},
    changed: () => {},
    names: (node, parent) => ({ requester: parent?.botId ?? "Person", assignee: node.botId, person: "Person" }),
    levelOf: () => ({ level: "full" }),
    chiefOf: (addr) => addr.botId === "chief",
  };
  const coordinator = createCoordinator({ dataDir: dir, host });
  return { coordinator, started, resumed, aborted };
}

describe("ChiefStops & chiefStoppedTurnRow", () => {
  it("tracks chief stops per turn, deduplicates rows, and clears on next turn", () => {
    const stops = new ChiefStops();
    const info = { botId: "chief-1", botName: "Chief", reason: "Switch model", intervened: true };
    stops.stop("th-1", "turn-1", info);
    expect(stops.stopped("th-1", "turn-1")).toBe(true);
    expect(stops.info("th-1", "turn-1")).toEqual(info);

    const row = chiefStoppedTurnRow([], "turn-1", info);
    expect(row).toMatchObject({
      role: "bot",
      kind: "activity",
      tool: { name: CHIEF_STOPPED_TURN_NAME, ok: true },
      turnId: "turn-1",
      stoppedBy: { id: "chief-1", name: "Chief" },
      chiefInterrupt: info,
    });

    // Duplicate for same turn is suppressed
    const existing: Message[] = [{ id: "m1", at: 1, ...(row as Omit<Message, "id" | "at">) }];
    expect(chiefStoppedTurnRow(existing, "turn-1", info)).toBeNull();
    expect(CHIEF_STOPPED_TURN_NAME).not.toBe(PERSON_STOPPED_TURN_NAME);

    // Next turn clears old chief stop
    stops.turnStarted("th-1", "turn-2");
    expect(stops.stopped("th-1", "turn-2")).toBe(false);
    expect(stops.info("th-1", "turn-2")).toBeUndefined();
  });
});

describe("ChiefInterruptGuard", () => {
  it("enforces per-turn cap, assignment debounce, and sliding target window", () => {
    let now = 10_000;
    const guard = new ChiefInterruptGuard({
      maxPerTurn: 2,
      maxPerTargetInWindow: 3,
      windowMs: 60_000,
      assignmentDebounceMs: 2_000,
      now: () => now,
    });

    expect(guard.check({ chiefId: "c", targetBotId: "b", targetBotName: "B", assignmentId: "a1", turnCount: 0 })).toEqual({ ok: true });
    guard.record({ chiefId: "c", targetBotId: "b", assignmentId: "a1" });

    // Same assignment within debounce window is blocked
    now += 500;
    expect(guard.check({ chiefId: "c", targetBotId: "b", targetBotName: "B", assignmentId: "a1", turnCount: 1 })).toMatchObject({ ok: false, status: 429 });

    // Per-turn limit enforced
    now += 3_000;
    expect(guard.check({ chiefId: "c", targetBotId: "b", targetBotName: "B", assignmentId: "a2", turnCount: 2 })).toMatchObject({ ok: false, status: 429 });

    // Record 2 more interrupts in a new turn -> hits window cap (3)
    guard.record({ chiefId: "c", targetBotId: "b", assignmentId: "a2" });
    now += 3_000;
    guard.record({ chiefId: "c", targetBotId: "b", assignmentId: "a3" });
    now += 3_000;
    expect(guard.check({ chiefId: "c", targetBotId: "b", targetBotName: "B", assignmentId: "a4", turnCount: 0 })).toMatchObject({ ok: false, status: 429 });

    // After sliding window expires, allowed again
    now += 61_000;
    expect(guard.check({ chiefId: "c", targetBotId: "b", targetBotName: "B", assignmentId: "a4", turnCount: 0 })).toEqual({ ok: true });
  });
});

describe("RuntimeCoordinator interruptHandoff vs stopHandoff", () => {
  it("distinguishes chief interrupt (no user stop lock, no self-wake) from user stop (locks re-dispatch)", () => {
    const { coordinator, aborted, resumed } = makeCoordinator();
    try {
      const chiefAddr = { botId: "chief", threadId: "th-chief" };
      const specAddr = { botId: "spec", threadId: "th-spec" };

      coordinator.beginTurn({ id: "root-1", address: chiefAddr, brief: "Run daily check", level: "full" });
      const { node: first } = coordinator.enqueue(chiefAddr, "root-1", undefined, specAddr, "Run expensive scan");
      coordinator.endTurn("root-1", { ok: true, text: "Assigned to spec." });
      coordinator.tick();
      expect(coordinator.node(first.id)?.status).toBe("running");

      // Chief interrupts its own earlier handoff
      const outcome = coordinator.interruptHandoff(first.id, {
        byBotId: "chief",
        byBotName: "Chief",
        fromThreadId: "th-chief",
        reason: "Switching to cheaper model",
      });
      expect(outcome).toBe("interrupted");
      expect(aborted).toContain(first.id);

      const cancelled = coordinator.node(first.id)!;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.outcome).toBe("stopped");
      expect(cancelled.stoppedBy).toMatchObject({
        kind: "chief",
        botId: "chief",
        botName: "Chief",
        reason: "Switching to cheaper model",
        fromThreadId: "th-chief",
      });

      // Self-interrupted waiting root settles cleanly WITHOUT spurious wake-up turn
      coordinator.tick();
      expect(coordinator.node("root-1")?.status).toBe("completed");
      expect(resumed).toHaveLength(0);

      // Chief can immediately re-dispatch under a new turn (NO STOPPED_AGAIN lock!)
      coordinator.beginTurn({ id: "root-2", address: chiefAddr, brief: "Switch model and retry", level: "full" });
      const { node: second } = coordinator.enqueue(chiefAddr, "root-2", undefined, specAddr, "Run scan on cheap model", { rework: true });
      coordinator.endTurn("root-2", { ok: true, text: "Re-dispatched." });
      coordinator.tick();
      expect(coordinator.node(second.id)?.status).toBe("running");

      // Now simulate PERSON clicking Stop on second handoff -> MUST lock re-dispatch on root-2
      expect(coordinator.stopHandoff(second.id)).toBe("stopped");
      expect(coordinator.node(second.id)?.stoppedBy).toEqual({ kind: "user" });
      coordinator.tick();
      expect(resumed.some((r) => r.node.id === "root-2")).toBe(true);
      expect(() => coordinator.enqueue(chiefAddr, "root-2", undefined, specAddr, "Try again", { rework: true }))
        .toThrow("The person stopped this teammate's work on this request.");
    } finally {
      coordinator.close();
    }
  });

  it("wakes a different requester (e.g. department Lead) when Chief interrupts its handoff", () => {
    const { coordinator, resumed } = makeCoordinator();
    try {
      const leadAddr = { botId: "lead", threadId: "th-lead" };
      const specAddr = { botId: "spec", threadId: "th-spec" };

      coordinator.beginTurn({ id: "lead-root", address: leadAddr, brief: "Lead task", level: "full" });
      const { node: child } = coordinator.enqueue(leadAddr, "lead-root", undefined, specAddr, "Do work");
      coordinator.endTurn("lead-root", { ok: true, text: "Handed to spec." });
      coordinator.tick();

      // Chief interrupts from th-chief (different thread from th-lead)
      expect(coordinator.interruptHandoff(child.id, {
        byBotId: "chief",
        byBotName: "Chief",
        fromThreadId: "th-chief",
        reason: "Priority override",
      })).toBe("interrupted");

      coordinator.tick();
      // Lead MUST be woken so it knows Chief intervened
      expect(resumed.some((r) => r.node.id === "lead-root")).toBe(true);
    } finally {
      coordinator.close();
    }
  });
});

describe("pickDelegatedNodeForBot", () => {
  const mk = (id: string, status: HandoffView["status"], parentId?: string): HandoffView => ({
    id, rootId: parentId ?? id, parentId, threadId: `th-${id}`, botId: "spec", key: "spec",
    text: "work", createdAt: 1, status, result: "", reported: false, executions: 1,
    lastProgressAt: 1, kind: "assignment", restarts: 0, mode: "work", reply: "resume",
  });

  it("ignores root nodes, prefers unique running node, and flags ambiguity", () => {
    expect(pickDelegatedNodeForBot([mk("r1", "running", undefined)])).toEqual({ kind: "none" });
    const run1 = mk("c1", "running", "r1");
    const q1 = mk("c2", "queued", "r1");
    expect(pickDelegatedNodeForBot([run1, q1])).toEqual({ kind: "one", node: run1 });
    const run2 = mk("c3", "running", "r2");
    expect(pickDelegatedNodeForBot([run1, run2])).toMatchObject({ kind: "ambiguous" });
  });
});
