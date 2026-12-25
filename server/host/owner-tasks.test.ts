import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposedTurn, HandoffView } from "../coordinator.ts";
import { oneOwner } from "../own-home.ts";
import { continuedOrigin } from "../peer-provenance.ts";
import { personKey } from "../person-key.ts";
import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import type { WaitRecord } from "../waits.ts";
import { OwnerContexts } from "./owner-contexts.ts";
import { HandedPeople } from "./acting-person.ts";
import { HandedRoutineLending } from "./own-server-lending.ts";
import { cleanOwnerHistory, deviceRefusal, KEEP_WORK_MS, managementSource, OwnerTasks, resumeSource, waitPrompt } from "./owner-tasks.ts";

const person = personKey({ id: "session" }), own = { admin: null }, admins = new Set([person]);
const user = (id: string) => ({ id, at: 1, text: id, role: "user", kind: "text", sender: { id: person, name: "Owner" } }) as Message;
const node = (id: string) => ({ id, rootId: id, botId: "bot", threadId: "chat", createdAt: 100,
  status: "source", mode: "work", origin: { kind: "user", request: id }, executions: 1 }) as HandoffView;
const line = user("original"), root = node("root");
const turn = { botId: root.botId, threadId: root.threadId, generation: "current" };
const device = { nodeId: root.id, source: "direct" as const, proactive: false };
const request = { generation: turn.generation, generations: new Set(["earlier", turn.generation]), messageId: line.id, device };
const waiting = { id: "wait1", botId: "bot", threadId: "chat", createdAt: 120, expiresAt: 300, label: "fixture",
  condition: { kind: "file_exists", path: "/fixture" }, followUp: "Check it.", ending: { status: "fired", text: "ready" } } as WaitRecord;
const run = (id: string) => ({ id, scheduledFor: 150, manual: false, createdAt: 150, triggerSource: "webhook", eventSource: "wait", deliveryId: waiting.id, botId: "bot", target: "bot", runOn: "maus",
  threadId: "chat", resultsThreadId: "chat", prompt: waitPrompt(waiting), status: "running", routineName: waiting.label,
  routineId: "wait:wait1", webhookId: "wait:wait1", attachments: [] }) as RoutineRun;

let directory: string;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function setup() {
  directory = mkdtempSync(join(tmpdir(), "owner-task-"));
  const file = join(directory, "ledger.json");
  let time = 150;
  const load = () => new OwnerTasks(file, () => time);
  const ledger = load();
  expect(ledger.record(root, line, own, admins, person)).toBe(true);
  return { ledger, load, file, advance: (delta: number) => { time += delta; }, now: () => time };
}
it.each([null, 8760 * 3_600_000])("retains only a pending root and origin beyond 30 days, deadline %s", expiresAt => {
  const { ledger, load, advance, now } = setup();
  const clock = vi.spyOn(Date, "now").mockImplementation(now);
  try {
    const contexts = new OwnerContexts(join(directory, "contexts.json"), id => ledger.hasWaitForRoot(id));
    const ordinary = node("ordinary");
    expect(ledger.record(ordinary, line, own, admins, person)).toBe(true);
    for (const n of [root, ordinary]) contexts.bind(n, person, person, line.id, true);
    const wait = { ...waiting, expiresAt };
    expect(ledger.reserve(root.id, wait)).toBe(true);
    advance(KEEP_WORK_MS + 86_400_000);
    contexts.stop("unrelated");
    expect(contexts.scope(root.id)?.pinned).toBe(true);
    expect(contexts.scope(ordinary.id)).toBeUndefined();
    const delivery = run(ledger.prepare(wait)!);
    expect(load().match(delivery)?.rootId).toBe(root.id);
    expect(load().lookup(ordinary.id, own, admins, [line])).toBeUndefined();
    expect(load().lookup(root.id, own, admins, [line])?.rootId).toBe(root.id);
    expect(load().claim(delivery, "next")?.rootId).toBe(root.id);
    expect(load().claim(delivery, "again")).toBeUndefined();
    const claimed = load();
    claimed.cancel(wait.id);
    expect(load().hasWaitForRoot(root.id)).toBe(false);
    expect(load().lookup(root.id, own, admins, [line])).toBeUndefined();
  } finally { clock.mockRestore(); }
});

it("P03 P04 P06 binds two interleaved roots to their own messages across reload", () => {
  const { ledger, load, file } = setup();
  const second = node("another"), other = user("new");
  expect(ledger.record(second, other, own, admins, person)).toBe(true);
  expect(ledger.record(root, other, own, admins, person)).toBe(false);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  for (const [n, m] of [[second, other], [root, line]] as const) {
    expect(load().restore({ ...n, status: "running", restarts: 1 }, own, admins, [line, other])?.messageId).toBe(m.id);
    expect(load().restore(n, own, admins, [])).toBeUndefined();
  }
});
it("P05 N08 a consult and a later handoff neither set nor replace a root", () => {
  const { load } = setup();
  const handed = new HandedPeople(join(directory, "child"), () => 150);
  handed.record("consult", person, false);
  handed.record("child", person, true);
  expect(handed.get("consult")?.lends).toBeUndefined();
  expect(handed.get("child")?.lends).toBe(true);
  expect(handed.get(root.id)).toBeUndefined();
  expect(load().restore(root, own, admins, [line])).toBeTruthy();
  expect(load().restore(node("child"), own, admins, [line])).toBeUndefined();
  for (const mode of ["notify", "consult"] as const) {
    expect(deviceRefusal(turn, request, "current", { ...root, mode }, root)).toBe("invalid-node");
  }
  expect(deviceRefusal(turn, request, "current", { ...root, groupId: "room" }, root)).toBe("invalid-node");
});
it("P08 P09 N04 requires the reserved run, destination, delivery and unchanged follow-up on reload", () => {
  const { ledger, load } = setup();
  expect(ledger.reserve(root.id, waiting)).toBe(true);
  expect(load().claim(run("invented"), "gen")).toBeUndefined();
  expect(load().prepare({ ...waiting, followUp: "Something else" })).toBeNull();
  const id = load().prepare(waiting)!;
  expect(load().prepare(waiting)).toBe(id);
  const scheduled = run(id);
  for (const key of ["id", "botId", "threadId", "resultsThreadId", "deliveryId", "webhookId", "routineId", "prompt", "routineName", "eventSource", "triggerSource"]) {
    expect(load().claim({ ...scheduled, [key]: "other" }, "wrong"), key).toBeUndefined();
  }
  expect(load().claim(scheduled, "gen")?.rootId).toBe(root.id);
  expect(load().claim(scheduled, "duplicate")).toBeUndefined();
  expect(load().match(scheduled)?.claimed).toBe("gen");
  expect(load().report("wait:wait1", "another")).toBe(false);
});
it("N06 rejects expired, cancelled or detached waits and a second delivery", () => {
  const { ledger, load, advance } = setup();
  expect(ledger.reserve(root.id, { ...waiting, assignmentId: "child" })).toBe(false);
  expect(ledger.reserve(root.id, { ...waiting, threadId: "other" })).toBe(false);
  ledger.reserve(root.id, waiting);
  const cancelled = run(ledger.prepare(waiting)!);
  ledger.cancel(waiting.id);
  expect(load().claim(cancelled, "wrong")).toBeUndefined();
  const expired = { ...waiting, id: "expired" };
  ledger.reserve(root.id, expired);
  advance(150);
  expect(load().prepare(expired)).toBeNull();
});
it("N07 checks time on every read including legacy ledgers, with no pruning write", () => {
  const { ledger, load, advance, now } = setup();
  const people = new HandedPeople(join(directory, "child"), now);
  const routines = new HandedRoutineLending(join(directory, "routine"), now);
  people.record("work", person, true); routines.record("work");
  advance(KEEP_WORK_MS);
  for (const db of [ledger, load()]) expect(db.restore(root, own, admins, [line])).toBeUndefined();
  expect(people.get("work")).toBeUndefined();
  expect(routines.has("work")).toBe(false);
  expect(routines.applyOrigin({ kind: "outside", lends: true }, "work").lends).toBeUndefined();
});
it("N07 N12 rejects cancellation, owner change, mismatched data and missing proof", () => {
  const { ledger, load, file } = setup();
  for (const changed of [{ threadId: "elsewhere" }, { botId: "other" }, { createdAt: 99 }, { status: "cancelled" }, { status: "completed" }, { status: "failed" }]) {
    expect(ledger.restore({ ...root, ...changed } as HandoffView, own, admins, [line])).toBeUndefined();
  }
  for (const changed of [{ requestCancelled: true }, { sender: undefined }, { text: "changed" }, { via: "api" }, { relayed: true }]) {
    expect(ledger.restore(root, own, admins, [{ ...line, ...changed } as Message])).toBeUndefined();
  }
  expect(ledger.restore(root, own, new Set(), [line])).toBeUndefined();
  expect(ledger.restore(root, null, admins, [line])).toBeUndefined();
  expect(ledger.restore(root, { admin: "changed@example.invalid" }, admins, [line])).toBeUndefined();
  for (const facts of [{ managed: true }, { shared: true }, { admins: ["one", "two"] }]) {
    expect(oneOwner({ managed: false, shared: false, admins: [], ...facts })).toBe(false);
  }
  for (const broken of ["{", '{"v":1,"work":{}}', '{"v":1,"roots":[{"rootId":"root"}],"waits":[]}']) {
    writeFileSync(file, broken);
    expect(load().restore(root, own, admins, [line])).toBeUndefined();
  }
  vi.stubEnv("DORO_OWNER_CONTINUATIONS", "0");
  expect(ledger.restore(root, own, admins, [line])).toBeUndefined();
});
it("N01 N02 N03 N07 refuses a heartbeat before a valid direct request, foreign triggers and old generations", () => {
  expect(deviceRefusal(turn, request, "current", root, root)).toBeNull();
  const wake = { ...root, proactiveOrigin: { botId: "bot", wakeId: "wake", chainDepth: 0, maxChainDepth: 1 } };
  for (const [n, r] of [[wake, root], [root, wake], [wake, wake], [root, { ...root, proactiveExecutor: true as const, restart: "rerun" as const }]]) {
    expect(deviceRefusal(turn, request, "current", n, r)).toBe("proactive");
  }
  expect(deviceRefusal(turn, { ...request, device: { ...device, proactive: true } }, "current", root, root)).toBe("proactive");
  expect(deviceRefusal(turn, request, "earlier", root, root)).toBe("inactive");
  expect(deviceRefusal(turn, { ...request, stopped: true }, "current", root, root)).toBe("inactive");
  expect(deviceRefusal({ ...turn, externalRuntime: {} }, request, "current", root, root)).toBe("outside");
  for (const automation of ["webhook", "api"] as const) expect(deviceRefusal(turn, { ...request, automation }, "current", root, root)).toBe("outside");
});
it("N03 N05 checks the whole conversation before a direct or resumed operation", () => {
  const clean = (m: Partial<Message>) => cleanOwnerHistory([{ ...line, ...m }, line], p => p === person, () => false, c => c.answeredBy?.kind === "session" ? c.answeredBy.person : undefined);
  expect(clean({})).toBe(true);
  for (const taint of [{ sender: { id: "guest" } }, { relayed: true }, { via: "api" }, { webhookPost: true }, { fromApp: {} },
    { automation: { routineId: "app" } }, { card: { answeredText: "go", answeredBy: { kind: "session", person: "guest" } } }]) {
    expect(clean(taint as Partial<Message>)).toBe(false);
  }
});
it("P10 N05 N09 accepts a linked owner answer and a proven report, never a generic continuation", () => {
  const n = { ...root, status: "running" as const, executions: 2, answer: "blue" };
  const answered = { id: "card", card: { requestId: "needs-input-root-1", answered: "answer", answeredText: "blue",
    answeredBy: { kind: "session", person, name: "Owner" } } } as Message;
  const source = (c: Partial<ComposedTurn>, lines: Message[]) => resumeSource(n, c as ComposedTurn, lines, p => p === person);
  expect(source({ turn: "answered" }, [answered])).toBe("card");
  expect(source({ turn: "answered" }, [])).toBe("unknown");
  expect(source({ turn: "answered" }, [{ ...answered, card: { ...answered.card!, answeredBy: { kind: "worker" } } }])).toBe("unknown");
  expect(source({ turn: "resume", hasReports: true }, [])).toBe("resume");
  for (const kind of ["continued", "resume", "rerun", "first"] as const) expect(source({ turn: kind }, [])).toBe("unknown");
  expect(continuedOrigin({ origin: { kind: "user", request: "hello", lends: true } }, undefined, true)?.lends).toBeUndefined();
});
it("only an authorized bot answer to a child resumes the handoff", () => {
  const bot = { kind: "bot", botId: "chief" } as const;
  const authorized = { ...bot, lends: true };
  const source = (answeredBy: HandoffView["answeredBy"], child = true, answer = "blue") =>
    resumeSource({ ...root, ...(child ? { id: "child", parentId: root.id } : {}), status: "running", executions: 2, answer, answeredBy },
      { turn: "answered" } as ComposedTurn, [], () => false);
  expect(source(authorized)).toBe("handoff");
  expect(source(bot)).toBe("unknown");
  expect(source({ ...bot, lends: false })).toBe("unknown");
  expect(source({ kind: "default" })).toBe("unknown");
  expect(source(authorized, false)).toBe("unknown");
  expect(source(authorized, true, "")).toBe("unknown");
});
it("N11 device continuations do not carry management authority", () => {
  expect(managementSource(device)).toBe(true);
  for (const source of ["wait", "card", "resume", "restart", "handoff", "unknown"] as const)
    expect(managementSource({ ...device, source })).toBe(false);
});

it.each([
  { secret: { provided: true } }, { secret: { dismissed: true } },
  { signIn: { done: true } }, { signIn: { cancelled: true } },
  { connector: { status: "connected" } }, { connector: { source: "mcp", status: "connected" } },
])("only restores a settled card linked to the original work %j", fields => {
  const { ledger } = setup();
  const n = { ...root, status: "running", answer: "settled", executions: 2 } as HandoffView;
  const composed = { turn: "answered", answerCards: ["linked"] } as ComposedTurn;
  const check = (id: string, extra = {}) => resumeSource(n, composed, [
    { id, ...fields, ...extra } as Message,
  ], p => p === person);
  expect(check("linked")).toBe("card");
  expect(ledger.restore(n, own, admins, [line])?.messageId).toBe(line.id);
  expect(check("other")).toBe("unknown");
  const [key, data] = Object.entries(fields)[0]!;
  for (const flag of ["stopped", "superseded"]) {
    expect(check("linked", { [key]: { ...data, [flag]: true } })).toBe("unknown");
  }
});

it("does not resume pending, expired, automated, dismissed, foreign or stopped answers", () => {
  const n = { ...root, status: "running", answer: "settled", executions: 2 } as HandoffView;
  const composed = { turn: "answered", answerCards: ["linked"] } as ComposedTurn;
  const check = (fields: object, node = n) => resumeSource(node, composed, [
    { id: "linked", ...fields } as Message,
  ], p => p === person);
  const answered = { answered: "answer", answeredBy: { kind: "session", person } };
  for (const extra of [{ expired: true }, { autoApplied: true }, { dismissed: true },
    { answeredBy: { kind: "bot" } }, { answeredBy: { kind: "session", person: "visitor" } }]) {
    expect(check({ card: { ...answered, ...extra } })).toBe("unknown");
  }
  for (const fields of [{ secret: {} }, { signIn: { answeredInChat: true } }, { connector: { status: "authorizing" } },
    { connector: { status: "connected", dismissed: true } }, { connector: { source: "mcp", status: "failed" } }]) {
    expect(check(fields)).toBe("unknown");
  }
  for (const extra of [{ proactiveExecutor: true }, { status: "cancelled" }, { groupId: "room" }, { answeredBy: { kind: "bot" } }]) {
    expect(check({ secret: { provided: true } }, { ...n, ...extra } as HandoffView)).toBe("unknown");
  }
});
