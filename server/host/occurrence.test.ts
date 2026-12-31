import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { TriggerSource } from "../../shared/plugin-api/source.ts";
import { createAppTriggerHost } from "../app-trigger-host.ts";
import type { BrokerEvent } from "../app-trigger-broker.ts";
import { RoutineManager, type RoutineManagerOptions, type RoutineRun } from "../routines.ts";
import type { DueRule } from "./due-rule.ts";
import { occurrenceId } from "./occurrence.ts";

const minute = 60_000, day = 1440 * minute;
const base = Date.parse("2026-01-01T00:00:00Z");
const task = { name: "Report", prompt: "Original", botId: "bot" };
const once = (at: number) => ({ type: "once" as const, at });
const interval = (anchorAt: number) => ({ type: "interval" as const, anchorAt, everyMinutes: 5 });
const event = (webhookId: string, deliveryId: string, receivedAt: number) => ({
  webhookId, deliveryId, receivedAt, webhookName: "Report", botId: "bot", runOn: "maus" as const, prompt: "Event",
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

function fixture(now = base) {
  const dir = mkdtempSync(join(tmpdir(), "omb-occurrence-"));
  const file = join(dir, "routines.json");
  const clock = { now, busy: false, rule: undefined as DueRule | undefined };
  const starts: RoutineRun[] = [];
  const options: RoutineManagerOptions = {
    file, now: () => clock.now, dueRule: () => clock.rule, botState: () => clock.busy ? "busy" : "ready",
    createTask: (_bot, _name, run) => ({ threadId: "thread-" + run!.id }),
    directTurn: threadId => ({ routineRunId: threadId.slice("thread-".length) }),
    startTurn: async (_bot, _thread, _prompt, _where, _kind, _fail, id) => {
      starts.push(manager.listRuns().find(run => run.id === id)!);
    },
  };
  let manager = new RoutineManager(options);
  cleanup.push(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get manager() { return manager; }, file, dir, clock, starts, options,
    restart(edit?: (disk: { routines: Array<{ nextRunAt: number | null; lastOccurrenceId?: string }>; runs: RoutineRun[] }) => void) {
      manager.close();
      if (edit) {
        const disk = JSON.parse(readFileSync(file, "utf8"));
        edit(disk);
        writeFileSync(file, JSON.stringify(disk));
      }
      manager = new RoutineManager(options);
    },
    finish() {
      for (const run of manager.listRuns().filter(item => item.status === "running")) {
        expect(manager.handleRuntimeEvent({ eventId: run.id, threadId: run.threadId!, provider: "fake",
          createdAt: new Date(clock.now).toISOString(), type: "turn.completed", ok: true })?.status).toBe("completed");
      }
    },
  };
}

it("reconciles actual dispatches against 100 distinct clock instants, including a live rule rollback", async () => {
  const rows: Array<{ scenario: string; at: number; expected: string[]; actual: string[] }> = [];
  const record = (scenario: string, at: number, starts: RoutineRun[], ...keys: Array<[string, number, string?]>) => {
    const expected = keys.map(key => JSON.stringify(key)).sort();
    const actual = starts.map(run => occurrenceId(run.routineId, run.scheduledFor, run.deliveryId)).sort();
    rows.push({ scenario, at, expected, actual });
    expect(actual, scenario + " " + new Date(at).toISOString()).toEqual(expected);
  };
  const zones = [
    { scenario: "midnight", zone: "Asia/Shanghai", cron: "0 0 * * *", first: "2026-01-31T16:00Z", change: 10, delta: 0 },
    { scenario: "spring", zone: "America/New_York", cron: "30 2 * * *", first: "2026-03-04T07:30Z", change: 5, delta: -60 },
    { scenario: "fold", zone: "America/New_York", cron: "30 1 * * *", first: "2026-10-28T05:30Z", change: 5, delta: 60 },
  ];
  for (const { scenario, zone, cron, first, change, delta } of zones) {
    const h = fixture(Date.parse(first) - minute);
    const r = h.manager.create({ ...task, schedule: { type: "cron", expression: cron, timeZone: zone } });
    for (let i = 0; i < 10; i++) {
      const at = Date.parse(first) + i * day + (i >= change ? delta * minute : 0);
      const start = h.starts.length;
      expect(h.manager.nextDueAt()).toBe(at);
      h.clock.now = at;
      await h.manager.tick();
      h.finish();
      if (scenario === "fold" && i === 4) h.clock.now += 60 * minute;
      await h.manager.tick();
      record(scenario, at, h.starts.slice(start), [r.id, at]);
    }
  }

  const h = fixture();
  const oldRule: DueRule = (_schedule, after) => after + 5 * minute;
  const newRule: DueRule = (_schedule, after) => after + 7 * minute;
  h.clock.rule = oldRule;
  const r = h.manager.create({ ...task, schedule: interval(base) });
  let at = base + 5 * minute;
  for (let i = 0; i < 20; i++) {
    const start = h.starts.length;
    h.clock.now = at;
    h.clock.rule = i < 10 ? newRule : oldRule;
    expect(h.manager.nextDueAt()).toBe(at);
    await h.manager.tick();
    h.finish();
    const ids = h.manager.listRuns().map(run => run.id);
    const next = at + (i < 10 ? 7 : 5) * minute;
    expect(h.manager.nextDueAt()).toBe(next);
    h.restart(disk => { disk.routines[0].nextRunAt = at; });
    await h.manager.tick();
    expect(h.manager.nextDueAt()).toBe(next);
    expect(h.manager.listRuns().map(run => run.id)).toEqual(ids);
    expect(h.manager.routineHeld(r.id)?.lastOccurrenceId).toBe(occurrenceId(r.id, at));
    record(i < 10 ? "same-minute" : "rollback", at, h.starts.slice(start), [r.id, at]);
    at = next;
  }

  for (let i = 0; i < 10; i++) {
    const due = (offset: number) => base + (offset + i) * day;
    const moved = fixture(due(20) - 2 * minute);
    const changed = moved.manager.create({ ...task, schedule: once(due(20) - minute) });
    moved.manager.update(changed.id, { schedule: once(due(20)) });
    moved.clock.now = due(20) - minute;
    await moved.manager.tick();
    expect(moved.starts).toHaveLength(0);
    moved.clock.now = due(20);
    await moved.manager.tick();
    record("reschedule", due(20), moved.starts, [changed.id, due(20)]);

    const cancelled = fixture(due(40) - minute);
    const removed = cancelled.manager.create({ ...task, schedule: once(due(40)) });
    cancelled.clock.now = due(40);
    if (i % 2) {
      cancelled.clock.busy = true;
      await cancelled.manager.tick();
      await cancelled.manager.cancelRun(cancelled.manager.listRuns()[0].id);
      cancelled.clock.busy = false;
    } else cancelled.manager.remove(removed.id);
    cancelled.restart();
    await cancelled.manager.tick();
    record("cancel", due(40), cancelled.starts);

    const waiting = fixture(due(60));
    const wait = { ...event("wait:" + i, String(i), due(60)), eventSource: "wait" as const, resultsThreadId: "original" };
    const reserved = "reserved-" + i;
    waiting.clock.busy = true;
    waiting.manager.enqueueWebhook(wait, reserved);
    await waiting.manager.tick();
    waiting.restart();
    expect(waiting.manager.enqueueWebhook(wait, reserved)).toEqual({ id: reserved });
    expect(waiting.manager.mergeIntoQueuedRun(wait.webhookId, "other", false, () => "replacement")).toBeNull();
    waiting.clock.busy = false;
    await waiting.manager.tick();
    expect(waiting.starts[0]).toMatchObject({ id: reserved, prompt: wait.prompt, eventSource: "wait", resultsThreadId: "original" });
    record("wait", due(60), waiting.starts, [wait.webhookId, due(60), wait.deliveryId]);

    const late = fixture(due(80) - minute);
    const overdue = late.manager.create({ ...task, schedule: once(due(80)) });
    late.clock.now = due(80) + (i + 1) * 60 * minute;
    late.restart();
    await late.manager.tick();
    late.finish();
    late.restart();
    await late.manager.tick();
    record("catch-up", due(80), late.starts, [overdue.id, due(80)]);

    const source = fixture(due(100));
    const delivery = "delivery-" + i;
    for (const id of ["a", "b"]) {
      const input = event(id, delivery, due(100));
      const receipt = source.manager.enqueueWebhook(input);
      expect(source.manager.enqueueWebhook({ ...input, receivedAt: due(100) + minute }).id).toBe(receipt.id);
    }
    await source.manager.tick();
    source.finish();
    source.restart();
    for (const id of ["a", "b"]) source.manager.enqueueWebhook(event(id, delivery, due(100)));
    await source.manager.tick();
    record("source", due(100), source.starts, ["a", due(100), delivery], ["b", due(100), delivery]);
  }
  expect(rows).toHaveLength(100);
  expect(new Set(rows.map(row => row.at)).size).toBe(100);
  const actual = rows.flatMap(row => row.actual);
  expect(actual).toHaveLength(100);
  expect(new Set(actual).size).toBe(100);
  if (process.env.OMB_OCCURRENCE_REPORT) console.info("OCCURRENCES " + JSON.stringify(rows));
});

it("preserves a queued rule snapshot through a change, a restart and removal of the rule", async () => {
  const h = fixture();
  h.clock.rule = (_schedule, after) => after + 7 * minute;
  const r = h.manager.create({ ...task, schedule: interval(base) });
  h.clock.busy = true;
  h.clock.now += 7 * minute;
  await h.manager.tick();
  const [queued] = h.manager.listRuns();
  h.clock.rule = undefined;
  h.manager.update(r.id, { prompt: "Revised", schedule: interval(base + 60 * minute) });
  h.restart();
  h.clock.now += 9 * minute;
  h.clock.busy = false;
  await h.manager.tick();
  expect(h.starts).toMatchObject([{ id: queued.id, scheduledFor: base + 7 * minute, prompt: "Original" }]);
  h.finish();
  h.clock.now = base + 60 * minute;
  await h.manager.tick();
  expect(h.starts[1]).toMatchObject({ scheduledFor: h.clock.now, prompt: "Revised" });
});

it("keeps a waiting handoff intact on a duplicate tick and does not count a skip", async () => {
  const h = fixture();
  h.options.hasPendingDelegations = () => true;
  const r = h.manager.create({ ...task, schedule: interval(base) });
  h.clock.now += 5 * minute;
  await h.manager.tick();
  const [first] = h.starts;
  h.manager.handleRuntimeEvent({ eventId: "wait", provider: "fake", threadId: first.threadId!,
    createdAt: new Date(h.clock.now).toISOString(), type: "turn.completed", ok: true });
  h.restart(disk => { disk.routines[0].nextRunAt = first.scheduledFor; });
  await h.manager.tick();
  expect(h.manager.listRuns()).toMatchObject([{ id: first.id, status: "waiting" }]);
  expect(h.manager.routineHeld(r.id)?.skippedRuns).toBeUndefined();
});

it("reconciles legacy rows and keeps the last receipt if history is pruned", async () => {
  const h = fixture();
  h.manager.create({ ...task, schedule: interval(base) });
  h.clock.now += 5 * minute;
  await h.manager.tick();
  h.finish();
  h.restart(disk => {
    delete disk.routines[0].lastOccurrenceId;
    delete disk.runs[0].occurrence;
    delete disk.runs[0].triggerSource;
    disk.routines[0].nextRunAt = h.clock.now;
  });
  await h.manager.tick();
  expect(h.starts).toHaveLength(1);
  h.clock.now += 5 * minute;
  await h.manager.tick();
  h.finish();
  h.restart(disk => { disk.runs = []; disk.routines[0].nextRunAt = h.clock.now; });
  await h.manager.tick();
  expect(h.starts).toHaveLength(2);
  expect(h.manager.nextDueAt()).toBe(base + 15 * minute);
});

it("keeps a manual run independent of a scheduled occurrence at the same time", async () => {
  const h = fixture();
  const r = h.manager.create({ ...task, schedule: once(base) });
  const manual = h.manager.runNow(r.id)!;
  await h.manager.tick();
  expect(h.starts.map(run => run.id)).toEqual([manual.id]);
  h.finish();
  await h.manager.tick();
  expect(h.starts.map(run => run.manual)).toEqual([true, false]);
  expect(h.starts.find(run => run.manual)?.id).toBe(manual.id);
});

it("rolls back the receipt and allocation together on a failed save", async () => {
  const h = fixture();
  const r = h.manager.create({ ...task, schedule: once(base) });
  const save = vi.spyOn(h.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
  await expect(h.manager.tick()).rejects.toThrow("disk full");
  expect(h.manager.routineHeld(r.id)?.lastOccurrenceId).toBeUndefined();
  expect(h.manager.listRuns()).toEqual([]);
  save.mockRestore();
  await h.manager.tick();
  expect(h.starts).toHaveLength(1);
});

it("does not let a rule edit the live definition or spin on an unadvanced time", async () => {
  const h = fixture();
  const r = h.manager.create({ ...task, schedule: interval(base) });
  h.clock.rule = (schedule, after) => {
    if (schedule.type === "interval") schedule.everyMinutes = 1;
    return after;
  };
  h.clock.now += 5 * minute;
  await expect(h.manager.tick()).rejects.toThrow(/after the current occurrence/);
  expect(h.manager.routineHeld(r.id)?.schedule).toEqual(interval(base));
  expect(h.manager.listRuns()).toEqual([]);
  h.clock.rule = undefined;
  await h.manager.tick();
  expect(h.starts).toHaveLength(1);
});

it("uses the selected app source for new events only, with durable receipts for batched events", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: base });
  const h = fixture();
  h.clock.busy = true;
  const describe = vi.fn(({ eventId }: { eventId: string }) => "First " + eventId);
  let source: TriggerSource | undefined = { version: "1.0.0", describe };
  const slug = "SLACK_CHANNEL_MESSAGE_RECEIVED";
  const host = createAppTriggerHost({
    file: join(h.dir, "triggers.json"), store: { bot: () => undefined } as never,
    routines: () => h.manager, webhooks: { list: () => [] } as never, webhookBase: () => "",
    connectionMode: () => "managed", access: () => ({ url: "http://127.0.0.1", token: "fixture" }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }),
    botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true, emit: () => {}, audit: () => {},
    source: () => source,
    broker: {
      triggerType: async () => ({ slug, toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
      create: async () => ({ triggerId: "remote" }), triggerTypes: async () => ({}), setEnabled: async () => {},
      remove: async () => {}, inventory: vi.fn(), poll: vi.fn(), testEvent: vi.fn(),
    },
  });
  const trigger = await host.manager.create({ ...task, app: "slack", event: slug });
  const receive = (seq: number, id: string) => {
    const item: BrokerEvent = { id, seq, kind: "message", triggerId: "remote", receivedAt: base, event: { data: { text: id } } };
    host.manager.receive([item], seq);
  };
  receive(1, "one");
  receive(2, "two");
  const [first] = h.manager.listRuns();
  expect(first.prompt).toContain("First one");
  expect(first.prompt).toContain("First two");
  expect(describe.mock.calls[1][0]).toMatchObject({ block: expect.not.stringContaining("First one") });
  h.restart();
  source = { version: "1.1.0", describe: () => "Second" };
  receive(3, "two");
  receive(4, "three");
  source = undefined;
  receive(5, "four");
  expect(h.manager.webhookRunReceipt(trigger.id, "two")).toEqual({ id: first.id });
  expect(h.manager.listRuns()).toMatchObject([
    { id: first.id, prompt: first.prompt, sourceVersion: "1.0.0" },
    { deliveryId: "three", prompt: expect.stringContaining("Second") },
    { deliveryId: "four", prompt: expect.not.stringContaining("Second") },
  ]);
  expect(describe).toHaveBeenCalledTimes(2);
  h.clock.busy = false;
  await h.manager.tick();
  expect(h.starts.map(run => run.deliveryId)).toEqual(["one", "three", "four"]);
});
