import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import type { DeliveryRecord } from "../../shared/plugin-api/delivery.ts";
import { cases, expectedReceipt, samplesForRound, type Sample } from "./doro-delivery-samples.ts";

type Resources = {
  pid: number; workers: number; closed: number; refs: number; retiring: number; pendingText: number; referencedTimers: number;
  timers: { site: string; repeat: boolean }[];
  subscriptions: { sse: number; providers: number; bus: number };
};
type Idle = Resources & { children: unknown[]; pssKiB: number };
type Point = { round: number; pssKiB: number | null; processes: { pid: number; pssKiB: number | null }[] };
type Binding = { id: string; version: string; pid: number; requestId: string; at: string };
type Installed = { version: string; selected: boolean; archived: boolean; refs: number };
type Executor = {
  id: string; steps: { action: string; version: string; items: Installed[] }[];
  old: Binding; new: Binding; oldResult: { completed: string }; newResult: { completed: string };
  exit?: string; recovered?: boolean; rollback: boolean; disabled?: string; restored?: string;
};
type Delivery = Sample & {
  row: DeliveryRecord; version: string; reply: { outcome: string }; repeated: boolean | null;
  submissions: number; replay: boolean; counted: number;
};
type Wire = { channel: string; scenario: string; status: number | null; event_id?: string; messageId?: string; recipient?: string };
type Round = {
  number: number; pid: number; peakKiB: number; executors: Executor[]; resources: Resources; remainingWorkers: number[];
  turns: { turn: string; run: string; reply: string; status: string };
  idle: { threads: { thread: string; closed: string }[]; point: Point }; started: string; ended: string;
  deliveries: Delivery[]; bindings: Binding[]; planned: Sample[]; wire: Wire[]; ui: unknown[];
};
type Report = {
  before: { server: string; web: { sha256: string }; liveShell: { sha256: string } }; after: unknown;
  inventory: { id: string; version: string; sha256: string; implementation?: string }[];
  phrases: { checked: number; matches: string[]; sha256: string; entry: string };
  rounds: Round[]; baseline: Idle; final: Idle; samples: Point[]; ledger: DeliveryRecord[]; wire: Wire[]; bindings: Binding[];
  exits: { pid: number; code: number; signal: string | null }[];
  memory: { peakKiB: number; steadyDeltaKiB: number; complete: number }; exit: { code: number; signal: string | null };
};

const file = resolve(process.env.LAB ?? "..", "artifacts/cycles.json");
const data: Report = JSON.parse(readFileSync(file, "utf8"));
const { rounds, baseline, final } = data;
const first = "1.0.0", next = "1.0.1";
const ids = ["mail", "qq", "quick-phrases", "webhook"];
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const all = rounds.flatMap(r => r.deliveries);

it("uses a single compiled host, immutable shell and ten staged packages across twenty paired turns", () => {
  expect(data.after).toEqual(data.before);
  expect(data.before.server).toBe(hash("dist-server/index.js"));
  expect(data.before.web).toEqual(data.before.liveShell);
  expect(data.before.web.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(data.inventory).toHaveLength(10);
  for (const id of [...ids, "reading-look"]) {
    const pair = data.inventory.filter(pkg => pkg.id === id);
    expect(pair.map(pkg => pkg.version)).toEqual([first, next]);
    expect(pair[0].sha256).not.toBe(pair[1].sha256);
  }
  expect(rounds.map(r => r.number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expect(new Set(rounds.map(r => r.turns.turn)).size).toBe(20);
  expect(new Set(rounds.map(r => r.turns.run)).size).toBe(20);
  for (const r of rounds) {
    expect([r.pid, r.resources.pid]).toEqual([baseline.pid, baseline.pid]);
    expect(r.turns).toMatchObject({ reply: "Chat received.", status: "completed" });
  }
  expect(data.exit).toMatchObject({ code: 0, signal: null });
});

it("serves phrases only with the package selected and restores their saved content", () => {
  expect(data.phrases.checked).toBeGreaterThan(0);
  expect(data.phrases.matches).toEqual([]);
  expect(data.phrases.sha256).toBe(hash(data.phrases.entry));
  for (const pkg of data.inventory.filter(p => p.id === "quick-phrases")) expect(pkg.implementation).toBe(data.phrases.sha256);
  for (const r of rounds) {
    expect(r.executors.find(e => e.id === "quick-phrases")).toMatchObject({
      disabled: "extension_disabled", restored: "round " + r.number,
    });
  }
});

it("keeps old work alive through upgrades and worker exits, then archives, reinstalls and rolls back", () => {
  const failed: string[] = [];
  for (const r of rounds) {
    expect(r.executors.map(e => e.id).sort()).toEqual(ids);
    expect(r.executors.filter(e => e.exit)).toHaveLength(1);
    for (const e of r.executors) {
      expect(e.old).toMatchObject({ id: e.id, version: first });
      expect(e.new).toMatchObject({ id: e.id, version: next });
      expect(e.old.pid).not.toBe(e.new.pid);
      expect(r.bindings).toContainEqual(e.old);
      expect(r.bindings).toContainEqual(e.new);
      const times = [e.old.at, e.new.at, e.newResult.completed, e.oldResult.completed].map(Date.parse);
      expect(times.every(Number.isFinite)).toBe(true);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      const state = e.steps.map(s => s.items.find(item => item.version === s.version));
      expect(e.steps.map(s => s.action)).toEqual(["activate", "activate", "uninstall", "list", "disable", "uninstall",
        "restore", "activate", "restore", "rollback", "uninstall"]);
      expect(state[2]).toMatchObject({ version: first, archived: false, refs: 1, draining: true, uninstalling: true });
      expect(state[3]).toMatchObject({ version: first, archived: true, refs: 0, draining: false, uninstalling: false });
      expect(state[4]).toMatchObject({ version: next, selected: false });
      expect(state[5]).toMatchObject({ version: next, archived: true });
      expect(state[6]).toMatchObject({ version: next, archived: false, selected: false });
      expect(state[7]).toMatchObject({ version: next, selected: true });
      expect(state[9]).toMatchObject({ version: first, selected: true });
      expect(state[10]).toMatchObject({ version: next, archived: true });
      expect(e.rollback).toBe(true);
      if (e.exit) {
        expect(e).toMatchObject({ exit: "Extension exited: 23", recovered: true });
        failed.push(e.id);
      }
    }
  }
  for (const id of ids) expect(failed.filter(value => value === id)).toHaveLength(5);
  expect(data.bindings).toHaveLength(180);
  expect(data.bindings).toEqual(rounds.flatMap(r => r.bindings));
  expect(new Set(data.bindings.map(b => b.requestId)).size).toBe(data.bindings.length);
});

it("observes each selected UI stylesheet and no stale node on disable or removal", () => {
  for (const r of rounds) expect(r.ui).toEqual([
    { action: "install", tag: "reading-look@1.0.0", count: 1, css: "v1-0-0" },
    { action: "upgrade", tag: "reading-look@1.0.1", count: 1, css: "v1-0-1" },
    { action: "disable", tag: null, count: 0, css: "" }, { action: "uninstall", missing: true },
    { action: "reinstall", tag: "reading-look@1.0.1", count: 1, css: "v1-0-1" },
    { action: "rollback", tag: "reading-look@1.0.0", count: 1, css: "v1-0-0" },
  ]);
});

it("reconciles every persisted delivery with exactly one planned ID and its observed receiver events", () => {
  expect(all).toHaveLength(100);
  expect(data.ledger).toHaveLength(100);
  expect(new Set(all.map(d => d.row.deliveryId)).size).toBe(100);
  expect(new Set(data.ledger.map(d => d.deliveryId)).size).toBe(100);
  expect(data.wire).toEqual(rounds.flatMap(r => r.wire));
  expect(data.wire).toHaveLength(80);
  for (const r of rounds) {
    const plan = samplesForRound(r.number, 20, 100);
    expect(r.planned).toEqual(plan);
    expect(r.deliveries.map(d => d.number).sort((a, b) => a - b)).toEqual(plan.map(d => d.number));
    for (const p of plan) {
      const d = r.deliveries.find(item => item.number === p.number)!;
      const { row } = d;
      const qq = p.channel === "qq", target = qq ? "local" : "sender@example.test", kind = qq ? "message" : "call";
      const id = createHash("sha256").update(JSON.stringify([p.channel, target, kind, row.sourceId])).digest("hex");
      expect(d).toMatchObject(p);
      expect(row).toMatchObject({ channel: p.channel, target, sourceKind: kind, deliveryId: id, attempt: 1 });
      expect(data.ledger.find(item => item.deliveryId === id)).toEqual(row);
      const matches = r.wire.filter(w => qq ? w.event_id === "local:hb-" + row.sourceId :
        w.messageId === row.sourceId || w.recipient === "refused-" + row.sourceId);
      if (p.scenario === "unsent") expect(matches).toHaveLength(0);
      else {
        const status = p.scenario === "unknown" ? null : p.scenario === "refused" ? (qq ? 403 : 550) : (qq ? 204 : 250);
        expect(matches).toHaveLength(1);
        expect(matches[0]).toMatchObject({ scenario: p.scenario, channel: p.channel, status });
      }
    }
  }
});

it.each(["qq", "mail"])("counts %s successes once and never resends unknown outcomes", channel => {
  const sent = all.filter(d => d.channel === channel);
  expect(sent).toHaveLength(50);
  expect(new Set(sent.map(d => d.version))).toEqual(new Set([first, next]));
  for (const scenario of cases) expect(sent.filter(d => d.scenario === scenario)).toHaveLength(10);
  for (const d of sent) {
    const expected = expectedReceipt(d);
    expect(d.row).toMatchObject(expected);
    expect(d.reply.outcome).toBe(expected.outcome);
    expect(d.submissions).toBe(1);
    expect(d.counted).toBe(Number(expected.status === "success"));
    expect(d.replay).toBe(expected.status !== "pending");
    expect(d.repeated).toBe(d.scenario === "duplicate" ? false : null);
  }
});

it("returns workers, references, subscriptions and timers to baseline before stopping the host", () => {
  expect(baseline.children).toEqual([]);
  expect(baseline.workers).toBe(0);
  expect(final.workers).toBe(0);
  expect(data.exits).toHaveLength(final.closed);
  expect(data.exits.filter(e => e.code === 23)).toHaveLength(20);
  expect(data.exits.every(e => (e.code === 0 || e.code === 23) && e.signal === null)).toBe(true);
  const closed = new Set(data.exits.filter(e => e.code === 0).map(e => e.pid));
  for (const b of data.bindings) expect(closed.has(b.pid)).toBe(true);
  expect(baseline.subscriptions.sse).toBe(0);
  expect(final).toMatchObject({ pid: baseline.pid, subscriptions: baseline.subscriptions, children: [],
    referencedTimers: baseline.referencedTimers, refs: 0, pendingText: 0, retiring: 0 });
  expect(final.timers.length).toBeLessThanOrEqual(baseline.timers.length);
  const intervals = (snap: Idle) => snap.timers.filter(t => t.repeat).map(t => t.site).sort();
  expect(intervals(final)).toEqual(intervals(baseline));
  for (const r of rounds) {
    expect(r.resources).toMatchObject({ refs: 0, retiring: 0, workers: 0 });
    expect(r.remainingWorkers).toEqual([]);
    expect(r.idle.point.processes.map(p => p.pid)).toEqual([baseline.pid]);
    expect(new Set(r.idle.threads.map(t => t.thread)).size).toBe(2);
    for (const t of r.idle.threads) {
      expect(Date.parse(t.closed)).toBeGreaterThanOrEqual(Date.parse(r.started));
      expect(Date.parse(t.closed)).toBeLessThanOrEqual(Date.parse(r.ended));
    }
  }
});

it("recomputes the full-tree peak and steady increase from complete PSS samples", () => {
  const complete = data.samples.filter(s => s.round >= 1 && s.round <= 20 && s.pssKiB !== null);
  expect(complete.length).toBe(data.memory.complete);
  for (const s of complete) {
    expect(s.processes[0].pid).toBe(baseline.pid);
    expect(new Set(s.processes.map(p => p.pid)).size).toBe(s.processes.length);
    expect(s.processes.reduce((n, p) => n + (p.pssKiB ?? NaN), 0)).toBe(s.pssKiB);
  }
  for (const r of rounds) {
    expect(r.peakKiB).toBe(Math.max(...complete.filter(s => s.round === r.number).map(s => s.pssKiB!)));
    expect(r.peakKiB).toBeGreaterThan(0);
  }
  expect(data.memory.peakKiB).toBe(Math.max(...rounds.map(r => r.peakKiB)));
  expect(data.memory.peakKiB).toBeLessThanOrEqual(512 * 1024);
  expect(data.memory.steadyDeltaKiB).toBe(final.pssKiB - baseline.pssKiB);
  expect(data.memory.steadyDeltaKiB).toBeLessThanOrEqual(384 * 1024);
});
