import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { HandoffView } from "../coordinator.ts";
import { getMessageDb, importThread, readMessage } from "../message-db.ts";
import { personKey } from "../person-key.ts";
import type { Message } from "../store.ts";
import { routineFingerprint } from "../cloud-lending.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { WaitRecord } from "../waits.ts";
import { inputDevice, noteGrantInput, queuedGrant, restoreGrant, takeGrantInput } from "../typed-sends.ts";
import { delegatedTurnLevel } from "../runtime/level.ts";
import { createShareAnswer, sameOwnerScope } from "./share-answer.ts";
import { OwnerContexts, ownerContextsEnabled } from "./owner-contexts.ts";
import { createOwnerTurns, matchesLocalRoutine, ownerRoutine, ownerTurn } from "./owner-turn.ts";
import { OwnerTasks, deviceRefusal, waitPrompt } from "./owner-tasks.ts";

const person = personKey({ id: "phone" }), own = { admin: null };
const now = Date.now();
const root = { id: "root", rootId: "root", botId: "chief", threadId: "main", level: "full",
  origin: { kind: "user", request: "hello" }, createdAt: now, mode: "work", status: "source" } as HandoffView;
const line = (id: string, extra: Partial<Message> = {}): Message => ({ id, parentId: null, at: now, role: "user",
  kind: "text", text: "hello", sender: { id: person, name: "Owner" }, ...extra });
const child = (id: string, parentId: string): HandoffView =>
  ({ ...root, id, parentId, botId: id, threadId: id, status: "running" });
const direct = { nodeId: root.id, source: "direct" as const, proactive: false, identity: person };
const paths: string[] = [];
afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "owner-v2-"));
  paths.push(dir);
  const load = () => new OwnerContexts(join(dir, "contexts"));
  const tasks = () => new OwnerTasks(join(dir, "tasks"));
  const contexts = load(), ledger = tasks();
  const messages = new Map([["m", line("m")]]);
  const admins = new Set([person]);
  const nodes = new Map([[root.id, root]]);
  const handed = new Map<string, { person: string; lends: boolean }>();
  expect(ledger.record(root, messages.get("m")!, own, admins, person)).toBe(true);
  const deps: Parameters<typeof ownerTurn>[0] = {
    ledger, contexts, admins, own, messages: (_, id) => messages.get(id) ?? null,
    wait: () => undefined, run: () => null, node: id => nodes.get(id), handed: id => handed.get(id), eligible: () => true,
  };
  const hand = (id: string, parent = root.id) => {
    const n = child(id, parent);
    nodes.set(id, n);
    handed.set(id, { person, lends: true });
    return n;
  };
  const check = (node = root) => ownerTurn(deps, node, root,
    node === root ? direct : { nodeId: node.id, source: "handoff", proactive: false }, "m");
  return { contexts, load, ledger, tasks, messages, admins, hand, handed, nodes, deps, check, dir };
}

it("旧版 outside 不限制主人和子任务，停用记录仍然生效", () => {
  const f = fixture(), leaf = f.hand("leaf", f.hand("child").id);
  const file = join(f.dir, "contexts");
  writeFileSync(file, JSON.stringify({ v: 2, contexts: [], blocked: [["stopped", now]], runs: [],
    outside: [[root.id, now], [leaf.id, now]] }));
  const ctx = f.deps.contexts = f.load();
  expect(f.check().person).toBe(person);
  expect(f.check(leaf).person).toBe(person);
  expect(ctx.denied("stopped")).toBe(true);
  ctx.enter("main", true, "m", [], false);
  expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("outside");
});

it("T05 普通定时汇报保留在历史中，不授予设备资格", () => {
  const f = fixture();
  f.contexts.run({ id: "r", threadId: "main", triggerSource: "schedule", prompt: "private-body", botId: "chief", routineId: "routine" } as RoutineRun, person);
  expect(readFileSync(join(f.dir, "contexts"), "utf8")).not.toContain("private-body");
  const history = [line("report", { kind: "routine.run" }), line("m")];
  const ctx = f.load();
  expect(ctx.enter("main", true, "m", history, false)).toBe(false);
  expect(ctx.history("main", history)).toEqual(history);
  expect(f.check().person).toBe(person);
  expect(ownerTurn(f.deps, root, root, { ...direct, source: "routine" }, "m").person).toBeNull();
});

it("T06 专员只继承此次派单的设备资格", () => {
  const f = fixture(), n = f.hand("specialist");
  expect(f.check(n).person).toBe(person);
  f.handed.clear();
  expect(f.check(n).reason).toBe("unproven-hop");
});

it("T07 多跳逐级校验审批上限和交接人", () => {
  const f = fixture(), a = f.hand("lead"), b = f.hand("helper", a.id);
  expect(f.check(b).person).toBe(person);
  a.level = "ask";
  expect(f.check(b).person).toBeNull();
  b.level = delegatedTurnLevel("full", a.level, true, "claudeAgent");
  expect(b.level).toBe("ask");
  expect(f.check(b).person).toBe(person);
  f.handed.set(a.id, { person: "other", lends: true });
  expect(f.check(b).person).toBeNull();
});

it("T08 新问题和无关汇报不替换正在工作的原任务", () => {
  const f = fixture(), n = f.hand("specialist");
  f.messages.set("progress", line("progress"));
  f.messages.set("other", line("other", { webhookPost: true } as unknown as Partial<Message>));
  f.contexts.external("main");
  f.deps.run = () => { throw new Error("unrelated run"); };
  expect(f.check(n).person).toBe(person);
});

it("T09 主人停止、任务完成及迟到的结果不能继续操作", () => {
  const f = fixture(), n = f.hand("child");
  f.messages.set("m", line("m", { requestCancelled: true }));
  expect(f.check(n).person).toBeNull();
  f.messages.set("m", line("m"));
  f.nodes.set(root.id, { ...root, status: "completed" });
  expect(f.check(n).person).toBeNull();
});

it("T10 内部等待跨重启按同一收据恢复，排队主人原话只消费一次", () => {
  const f = fixture();
  const wait = { id: "w", botId: root.botId, threadId: "main", label: "ready", followUp: "resume", createdAt: now, expiresAt: now + 60000,
    ending: { status: "fired" }, condition: { kind: "file_exists", path: "/fixture" } } as WaitRecord;
  f.contexts.bind({ ...root, level: "ask" }, person, person, "m", true);
  expect(f.load().matches(root, f.ledger.lookup(root.id, own, f.admins, [line("m")])!)).toBe(false);
  expect(f.ledger.reserve(root.id, wait)).toBe(true);
  const id = f.tasks().prepare(wait);
  const run = { id, target: "bot", runOn: "maus", triggerSource: "webhook", eventSource: "wait", deliveryId: "w", webhookId: "wait:w",
    routineId: "wait:w", routineName: "ready", prompt: waitPrompt(wait), threadId: "main", resultsThreadId: "main", botId: "chief", status: "running" } as RoutineRun;
  expect(f.tasks().claim(run, "next")?.rootId).toBe(root.id);
  expect(f.tasks().claim(run, "again")).toBeUndefined();
  const item = { trigger: {}, text: "task", sendId: "s", messageId: "q", sender: { id: person }, queuedAt: now, prompt: "task" };
  noteGrantInput(item.trigger, "chief", "main", "s", "task", person);
  const restored = structuredClone({ ...item, ownerProof: queuedGrant("chief", "main", item) });
  restoreGrant("chief", "main", { ...restored, prompt: "other" });
  expect(inputDevice(restored.trigger)).toBeUndefined();
  restoreGrant("chief", "main", restored);
  expect(inputDevice(restored.trigger)).toBe(person);
  expect(takeGrantInput(restored.trigger, "chief", "main", restored)).toBe(true);
  expect(takeGrantInput(restored.trigger, "chief", "main", restored)).toBe(false);
});

it("T11 撤销原设备立即失效，新设备可发起独立请求", () => {
  const f = fixture(), next = personKey({ id: "new" });
  f.admins.delete(person);
  f.admins.add(next);
  expect(f.check().reason).toBe("revoked");
  const n = { ...root, id: "new", rootId: "new" };
  f.messages.set("new", line("new", { sender: { id: next, name: "Owner" } }));
  expect(f.ledger.record(n, f.messages.get("new")!, own, f.admins, next)).toBe(true);
  expect(ownerTurn(f.deps, n, n, { ...direct, nodeId: n.id, identity: next }, "new").person).toBe(next);
  expect(f.check().person).toBeNull();
});

it("T12 已删除、修改或作者不明的旧任务不决定当前执行权限", () => {
  const f = fixture();
  for (const triggerSource of ["schedule", "manual", "startup", "api", "webhook"] as const) {
    const run = { triggerSource, routineId: "job" } as RoutineRun;
    expect(ownerRoutine(run, () => false)).toBe(false);
    expect(ownerRoutine(run, () => true)).toBe(!["api", "webhook"].includes(triggerSource));
    expect(ownerRoutine({ ...run, eventSource: "app" }, () => true)).toBe(false);
  }
  expect(f.check().person).toBe(person);
});

it("停止仅作废旧节点，重启、专员回报和旧版误标都不清空历史", () => {
  const f = fixture();
  const path = [line("first"), line("peer", { peerAsk: { botId: "a", name: "A" } }), line("m")];
  const file = join(f.dir, "contexts");
  for (const lane of ["owner", "external", "fresh"]) {
    writeFileSync(file, JSON.stringify({ v: 2, contexts: [["main", { lane, mixed: true, first: "m" }]], blocked: [], runs: [] }));
    const ctx = f.deps.contexts = f.load();
    expect(ctx.enter("main", true, "m", path, false)).toBe(false);
    ctx.stop(root.id);
    expect(f.check().reason).toBe("inactive");
    const again = f.load();
    expect(again.inactive(root.id)).toBe(true);
    expect(again.enter("main", true, "next", path, false)).toBe(false);
    expect(again.history("main", path)).toEqual(path);
  }
});

it("损坏的状态拒绝执行，不冒充外部资料", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "contexts"), "{");
  const ctx = f.deps.contexts = f.load();
  expect(f.check().reason).toBe("inactive");
  expect(ctx.history("main", [line("m")])).toEqual([]);
});

it("T15 固定窗口不接受心跳、外部事件或 API 的主人身份", () => {
  const turn = { threadId: root.threadId, botId: root.botId, generation: root.id };
  const request = { generation: root.id, generations: new Set([root.id]), device: direct };
  for (const automation of ["api", "webhook"] as const) {
    expect(deviceRefusal(turn, { ...request, automation }, root.id, root, root)).toBe("outside");
    expect(deviceRefusal(turn, { ...request, automation, device: { ...direct, source: "routine" } }, root.id, root, root)).toBe("outside");
  }
  expect(deviceRefusal(turn, request, root.id, { ...root, proactiveExecutor: true }, root)).toBe("proactive");
  expect(deviceRefusal(turn, { ...request, automation: "schedule", device: { ...direct, source: "routine" } },
    root.id, root, { ...root, proactiveExecutor: true })).toBe("proactive");
});

it("T16 模型恢复只取隔离后的消息，普通连续轮次复用上下文", () => {
  const f = fixture();
  f.contexts.external("main");
  const path = [line("before"), line("external"), line("new"), line("again")];
  expect(f.contexts.enter("main", true, "new", path, true)).toBe(true);
  expect(f.contexts.enter("main", true, "again", path, true)).toBe(false);
  expect(f.load().history("main", path).map(m => m.id)).toEqual(["new", "again"]);
  expect(f.load().history("main", [line("before")])).toEqual([]);
  const post = line("notice", { role: "bot", kind: "activity",
    threadPost: { deliveryId: "report", fromBotId: "another", fromThreadId: "other" } });
  const again = f.load();
  expect(again.enter("main", true, "again", path, true)).toBe(false);
  expect(again.history("main", [...path, post, line("hook", { webhookPost: true }), line("api", { via: "api" })])
    .map(m => m.id)).toEqual(["new", "again", "notice"]);
});

it("T18 不同任务或审批范围不能共享答案", () => {
  const share = createShareAnswer({ askedFrom: n => n.threadId, botFolder: () => undefined, privateFolders: "/private",
    pinned: () => null, audienceOf: () => "owner", sameScope: (a, b) => sameOwnerScope(a, b, {
      blocked: node => node.id === "expired", person: id => ({ person, lends: id !== "limited" }),
    }) });
  const a = child("a", "one"), b = child("b", "two");
  expect(share(a, b)).toBe(true);
  expect(share(a, { ...b, id: "limited" })).toBe(false);
  expect(share(a, { ...b, id: "expired" })).toBe(false);
  expect(share(a, { ...b, level: "ask" })).toBe(false);
  expect(share(a, { ...b, rootId: "other" })).toBe(false);
});

it("T19 SQLite 主键读取在 25001 条消息下仍只查一条原始请求", () => {
  const f = fixture();
  importThread("main", [line("m")], "m");
  f.deps.messages = readMessage;
  const measure = () => {
    const start = performance.now();
    for (let i = 0; i < 1000; i++) if (f.check().person !== person) throw new Error("unexpected decision");
    return performance.now() - start;
  };
  const small = measure();
  const db = getMessageDb();
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json) VALUES ('main',?,?,'bot','text',?)");
    for (let i = 0; i < 25000; i++) add.run("old" + i, now, JSON.stringify(line("old" + i)));
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const large = measure();
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT json FROM messages WHERE thread_id=? AND id=?").get("main", "m") as { detail: string };
  expect(plan.detail).toContain("USING INDEX");
  expect(large).toBeLessThan(Math.max(250, small * 10));
  process.stdout.write("T19 " + JSON.stringify({ iterations: 1000, oneMs: small, rows25001Ms: large, meanMs: large / 1000, plan: plan.detail }) + "\n");
});

it("T20 重复启动和关闭新逻辑不重写旧记录，不恢复已失效来源", () => {
  const f = fixture();
  const original = readFileSync(join(f.dir, "tasks"));
  f.contexts.stop(root.id);
  vi.stubEnv("DORO_OWNER_CONTEXTS", "0");
  expect(ownerContextsEnabled()).toBe(false);
  expect(f.tasks().restore(root, own, f.admins, [line("m")])).toBeTruthy();
  vi.stubEnv("DORO_OWNER_CONTEXTS", "1");
  expect(ownerContextsEnabled()).toBe(true);
  for (let i = 0; i < 2; i++) {
    f.deps.contexts = f.load();
    expect(f.check().person).toBeNull();
  }
  expect(readFileSync(join(f.dir, "tasks"))).toEqual(original);
});

function turnDeps(f: ReturnType<typeof fixture>, job?: Routine, run?: RoutineRun) {
  const deps: Parameters<typeof createOwnerTurns>[0] = {
    store: { bots: [], patchTask: vi.fn(), groupByThread: () => undefined, messagesFor: () => [line("m")] },
    contexts: f.contexts, ended: new Set(["completed", "failed", "cancelled"]),
    coordinator: () => ({ node: f.deps.node, inThread: () => [] }), generation: () => "active",
    request: () => ({ generation: "active", automation: run?.triggerSource, device: { ...direct, source: "routine" } }),
    botApiThread: () => false, mainWindow: () => false, outsideDrivenThread: () => false, confined: () => false,
    activeRun: () => run ?? null, verifiedWait: () => undefined, ownerWrote: () => false, routine: () => job,
    authors: () => undefined, cardAnswerer: () => undefined, ownerStarted: () => true, admins: () => f.admins, otherPeople: () => false,
  };
  return deps;
}

it("父任务正常结束时保留子任务来源，失败或取消则停止继承，自己的迟到审批始终失效", () => {
  const f = fixture();
  const leaf = f.hand("leaf");
  const deps = turnDeps(f);
  deps.request = () => ({ generation: "active", origin: root.origin, device: { nodeId: leaf.id, source: "handoff", proactive: false } });
  const turns = createOwnerTurns(deps);
  for (const status of ["completed", "failed", "cancelled"] as const) {
    f.nodes.set(root.id, { ...root, status });
    expect(turns.activeNode(root.id)).toBe(false);
    expect(turns.turnTrust(leaf.threadId)).toBe(status === "completed" ? "owner" : "outside");
  }
  expect(delegatedTurnLevel("ask", "full", false, "claudeAgent")).toBe("ask");
  expect(delegatedTurnLevel("full", "ask", false, "claudeAgent")).toBe("ask");
});

it("12 组本人和代建自动化按运行快照匹配，额度窗口自动推进不改变归属", () => {
  const f = fixture();
  for (const sourceThreadId of [undefined, "owner-chief"]) for (const type of ["cron", "interval", "once", "startup", "limit_reset", "manual"]) {
    const triggerSource = type === "manual" || type === "startup" ? type : "schedule";
    const schedule: Routine["schedule"] = type === "limit_reset"
      ? { type, engine: "codex", repeat: "every_reset", at: now }
      : type === "cron" ? { type, expression: "0 9 * * *", timeZone: "Asia/Shanghai" }
      : type === "once" ? { type, at: now }
      : { type: "interval", everyMinutes: 30, anchorAt: now };
    const job: Routine = { id: "job", name: "check", botId: "b", prompt: "check", target: "bot", schedule, sourceThreadId,
      runOnStartup: type === "startup", enabled: true, runOn: "maus", durationMinutes: 15, createdAt: now, updatedAt: now, nextRunAt: now };
    const run: RoutineRun = { ...job, id: "run", triggerSource, routineId: job.id, routineName: job.name, manual: type === "manual",
      status: "running", scheduledFor: now };
    const deps = turnDeps(f, job, run);
    const turns = createOwnerTurns(deps);
    expect(turns.turnTrust("run")).toBe("owner");
    deps.otherPeople = () => true;
    expect(turns.turnTrust("run")).toBe("outside");
    deps.confined = () => true;
    expect(turns.turnTrust("run")).toBe("heartbeat");
    expect(matchesLocalRoutine({ ...run, prompt: "changed" }, job)).toBe(false);
    expect(ownerRoutine({ ...run, webhookId: "hook" }, () => true)).toBe(false);
    expect(ownerRoutine({ ...run, eventSource: "app" }, () => true)).toBe(false);
    expect(routineFingerprint(job) === routineFingerprint({ ...job, schedule: { ...schedule, at: now + 60_000 } })).toBe(type === "limit_reset");
  }
});

it("重启只认领同一根任务下已核实的手动运行", () => {
  const f = fixture();
  const job: Routine = { id: "job", name: "check", botId: root.botId, prompt: "check", target: "bot",
    schedule: { type: "interval", everyMinutes: 30, anchorAt: now }, enabled: true, runOn: "maus",
    durationMinutes: 15, createdAt: now, updatedAt: now, nextRunAt: now };
  const run = { ...job, id: "run", triggerSource: "manual", routineId: job.id, routineName: job.name,
    threadId: root.threadId, manual: true, status: "running", scheduledFor: now } satisfies RoutineRun;
  const trust = (current = run) => createOwnerTurns({
    ...turnDeps(f, { ...job, prompt: current.prompt }, current), contexts: f.load(), ownerStarted: () => false,
  }).turnTrust(root.threadId);
  expect(trust()).toBe("outside");
  f.contexts.run(run, person, root.id);
  expect(trust()).toBe("owner");
  expect(trust({ ...run, prompt: "changed" })).toBe("outside");
  expect(trust({ ...run, threadId: "other" })).toBe("outside");
  const other = { ...run, id: "other" };
  f.contexts.run(other, person, "other-root");
  expect(trust(other)).toBe("outside");
  const guest = { ...run, id: "guest" };
  f.contexts.run(guest);
  f.load().run(guest, person, root.id);
  expect(trust(guest)).toBe("outside");
  writeFileSync(join(f.dir, "contexts"), "{");
  expect(trust()).toBe("outside");
});

function repairFixture() {
  const f = fixture();
  const job = { id: "job", botId: "b", prompt: "edited", sourceThreadId: "main", target: "bot", runOn: "maus",
    schedule: { type: "once", at: now } } as Routine;
  const report = { ...job, id: "report", threadId: "run", resultsThreadId: "main", routineId: job.id, prompt: "original",
    triggerSource: "schedule", status: "completed", finishedAt: now, routineName: "report", scheduledFor: now, manual: false } as RoutineRun;
  const deps = turnDeps(f, job, report);
  const nodes: HandoffView[] = [];
  deps.ownerWrote = vi.fn(() => false);
  deps.botApiThread = vi.fn(() => false);
  deps.coordinator = () => ({ node: f.deps.node, inThread: () => nodes });
  deps.store.bots = [{ id: root.botId, tasks: [{ threadId: "main", outside: true }] }] as typeof deps.store.bots;
  deps.mainWindow = id => id === "main";
  deps.outsideDrivenThread = id => id === "main";
  deps.request = () => undefined;
  deps.activeRun = () => null;
  f.contexts.external("main");
  const turns = createOwnerTurns(deps);
  return { ...f, ...turns, job, deps, report, historyNodes: nodes };
}

it("已结束的旧稿、心跳、主人协作和定时汇报不会阻断主窗口纠偏，旧稿不能直接启动", () => {
  const f = repairFixture();
  f.nodes.set("scheduled", { ...root, id: "scheduled", threadId: "run", botId: "b", status: "completed", origin: { kind: "outside" } });
  f.historyNodes.push({ ...root, status: "completed", proactiveExecutor: true, origin: { kind: "outside" } },
    { ...child("peer", root.id), threadId: "main", status: "completed" },
    { ...child("notice", "scheduled"), rootId: "scheduled", threadId: "main", status: "cancelled", origin: { kind: "outside" } });
  expect(f.trustedRoutine(f.report)).toBe(false);
  f.restoreOwnerHistory([f.report]);
  expect(f.deps.store.patchTask).toHaveBeenCalledWith(root.botId, "main", { outside: undefined });
  expect(f.load().needsRepair("main")).toBe(false);
});

it("已验证作者的任务不受闲置来源旧标记影响，仍核对定义及群组、API、受限来源", () => {
  const f = repairFixture();
  const current = { ...f.report, prompt: f.job.prompt, status: "running" as const };
  expect(f.trustedRoutine(current)).toBe(false);
  vi.mocked(f.deps.ownerWrote).mockReturnValue(true);
  expect(f.trustedRoutine(current)).toBe(true);
  f.deps.activeRun = () => current;
  expect(f.trustedRoutine(current)).toBe(false);
  f.deps.activeRun = () => null;
  f.deps.store.messagesFor = () => [line("api", { via: "api" })];
  expect(f.trustedRoutine(current)).toBe(false);
  f.deps.store.messagesFor = () => [line("m")];
  expect(f.trustedRoutine(f.report)).toBe(false);
  vi.mocked(f.deps.botApiThread).mockReturnValue(true);
  expect(f.trustedRoutine(current)).toBe(false);
  vi.mocked(f.deps.botApiThread).mockReturnValue(false);
  f.deps.confined = () => true;
  expect(f.trustedRoutine(current)).toBe(false);
  f.deps.confined = () => false;
  f.deps.store.groupByThread = () => ({} as NonNullable<ReturnType<typeof f.deps.store.groupByThread>>);
  expect(f.trustedRoutine(current)).toBe(false);
});

it("运行中、外部、换目标、他人撰写或混有外部消息的记录不能修复", () => {
  const f = repairFixture();
  for (const edit of [{ status: "running" }, { status: "waiting" }, { triggerSource: "api" }, { webhookId: "w" },
    { eventSource: "app" }, { groupId: "g" }, { sourceThreadId: "elsewhere" }, { botId: "other" }] as Partial<RoutineRun>[]) {
    f.restoreOwnerHistory([{ ...f.report, ...edit }]);
  }
  f.deps.authors = () => ({ writer: () => "guest", recorded: () => false });
  f.restoreOwnerHistory([f.report]);
  f.deps.authors = () => undefined;
  f.deps.store.messagesFor = () => [line("hook", { webhookPost: true })];
  f.restoreOwnerHistory([f.report]);
  expect(f.deps.store.patchTask).not.toHaveBeenCalled();
  expect(f.contexts.needsRepair("main")).toBe(true);
});

it("活跃心跳与子节点、群组和来源不明的派单保留隔离", () => {
  const f = repairFixture();
  for (const node of [{ ...root, proactiveExecutor: true }, child("busy", root.id), { ...root, origin: { kind: "outside" } },
    { ...root, status: "completed", groupId: "group" }, { ...child("unknown", "other"), rootId: "other", status: "completed" }] as HandoffView[]) {
    f.historyNodes.splice(0, 1, node);
    f.restoreOwnerHistory([f.report]);
  }
  expect(f.deps.store.patchTask).not.toHaveBeenCalled();
});

it("同次启动先修复主对话，再处理排在它前面的历史巡检，重复启动不重写", () => {
  const f = repairFixture();
  const tasks = [{ threadId: "run", outside: true }, { threadId: "main", outside: true }];
  f.deps.store.bots = [{ id: "b", tasks }] as typeof f.deps.store.bots;
  f.deps.outsideDrivenThread = id => tasks.some(t => t.threadId === id && t.outside);
  const changes: string[] = [];
  f.deps.store.patchTask = (_, id) => {
    changes.push(id);
    tasks.find(t => t.threadId === id)!.outside = false;
    return null;
  };
  const turns = createOwnerTurns(f.deps);
  turns.restoreOwnerHistory([f.report]);
  expect(changes).toEqual(["main", "run"]);
  turns.restoreOwnerHistory([f.report]);
  expect(changes).toHaveLength(2);
});

const incidentLine = line("notice", { sender: undefined, text: "专员确认",
  peerAsk: { botId: "peer", name: "专员", unattended: true, incident: { threadId: "work" } } });

function clippedHistory(lane: "owner" | "local" | "fresh") {
  const f = repairFixture();
  const file = join(f.dir, "owner-contexts-v2.json");
  writeFileSync(file, JSON.stringify({ v: 2, blocked: [], runs: [],
    contexts: [["main", { lane, mixed: true, first: "last", external: true }]] }));
  const lines = [line("first"), incidentLine, line("last")];
  const load = () => new OwnerContexts(file);
  f.deps.contexts = load();
  f.deps.store.messagesFor = () => lines;
  f.deps.store.bots = [{ id: root.botId, tasks: [{ threadId: "main" }] }] as typeof f.deps.store.bots;
  const repair = (runs: RoutineRun[] = []) => createOwnerTurns(f.deps).restoreOwnerHistory(runs);
  return { lines, load, repair, nodes: f.historyNodes, deps: f.deps, report: f.report, job: f.job };
}

it("续接 T05 主窗口旧主人边界包含内部确认，重载后恢复完整历史", () => {
  const { lines, load, repair, nodes } = clippedHistory("owner");
  nodes.push({ ...root, id: "notice", status: "completed", origin: { kind: "outside" }, text: incidentLine.text! });
  expect(load().history("main", lines)).toEqual([lines[2]]);
  repair();
  expect(load().history("main", lines)).toEqual(lines);
});

it("续接 T06 旧本机边界可纠偏，主动翻篇仍隔离", () => {
  for (const lane of ["local", "fresh"] as const) {
    const { lines, load, repair } = clippedHistory(lane);
    repair();
    expect(load().history("main", lines)).toEqual(lane === "local" ? lines : []);
  }
});

it("续接 T07 确认混入真实外部行、访客或未知专员请求均保留边界", () => {
  const { lines, load, repair } = clippedHistory("owner");
  for (const extra of [{ webhookPost: true }, { relayed: true }, { relay: {} }, { via: "api" }, { fromApp: {} },
    { sender: { id: "other", name: "访客" } }, { peerAsk: { botId: "peer", name: "专员" } }] as Partial<Message>[]) {
    lines.push({ ...incidentLine, ...extra, id: "other" });
    repair();
    expect(load().history("main", lines)[0]?.id).toBe("last");
    lines.pop();
  }
});

it("续接 T08 无法对应内部确认的外部任务仍阻止纠偏", () => {
  const { lines, load, repair, nodes } = clippedHistory("owner");
  nodes.push({ ...root, status: "completed", origin: { kind: "outside" }, text: "其他输入" });
  repair();
  expect(load().history("main", lines)).toEqual([lines[2]]);
});

it("单人主窗口重载时接纳已结束等待、旧配对消息、卡片和停用汇报，仍拒绝其他人及受限来源", () => {
  const { lines, load, repair, deps, report, job } = clippedHistory("owner");
  const old = personKey({ id: "old-phone" });
  const card = { answered: "allow", answeredBy: { kind: "session", person: old } } as Message["card"];
  lines.unshift(line("phone", { sender: { id: old, name: "旧手机" }, card }),
    line("report", { automation: { routineId: job.id } as Message["automation"] }));
  deps.cardAnswerer = c => c.answeredBy?.kind === "session" ? c.answeredBy.person : undefined;
  deps.routine = rid => rid === job.id ? { ...job, enabled: false, botId: root.botId } : undefined;
  const wait = { ...report, routineId: "wait:local", webhookId: "wait:local", eventSource: "wait",
    threadId: "main", botId: root.botId, triggerSource: "webhook" } as RoutineRun;
  for (const edit of [{ status: "running" }, { eventSource: "app" }, { webhookId: "other" }, { botId: "other" }] as Partial<RoutineRun>[]) {
    repair([{ ...wait, ...edit }]);
    expect(load().needsRepair("main")).toBe(true);
  }
  deps.otherPeople = () => true;
  repair([wait]);
  expect(load().needsRepair("main")).toBe(true);
  deps.otherPeople = () => false;
  deps.confined = () => true;
  repair([wait]);
  expect(load().needsRepair("main")).toBe(true);
  deps.confined = () => false;
  deps.authors = () => ({ writer: () => "guest", recorded: () => false });
  repair([wait]);
  expect(load().needsRepair("main")).toBe(true);
  deps.authors = () => undefined;
  repair([wait]);
  expect(load().history("main", lines)).toEqual(lines);
  expect(deps.admins()?.has(old)).toBe(false);
});

it("独立线程里仍在等待的主人任务只向主窗口汇报，必须核对当前作者与定义", () => {
  const { deps, report, job, load, repair } = clippedHistory("owner");
  deps.routine = () => ({ ...job, botId: root.botId });
  const waiting = { ...report, botId: root.botId, status: "waiting" as const, prompt: job.prompt };
  repair([waiting]);
  expect(load().needsRepair("main")).toBe(true);
  deps.ownerWrote = () => true;
  repair([{ ...waiting, prompt: "旧稿" }]);
  repair([{ ...waiting, threadId: "main" }]);
  expect(load().needsRepair("main")).toBe(true);
  repair([waiting]);
  expect(load().needsRepair("main")).toBe(false);
});
