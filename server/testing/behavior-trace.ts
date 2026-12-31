import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { runControlOmb } from "../../scripts/control-omb.ts";
import { request } from "../../scripts/mcp-server.ts";
import type { WireBot, WireMessage } from "../../shared/wire.ts";
import type { RoutineRun } from "../routines.ts";
import { readHandoffs } from "./handoff-rows.ts";
import { launchRestartableServer, type RestartableServer } from "./restartable-server.ts";
import { openSse } from "./sse.ts";
import { grantFixture } from "./turn-access-fixture.ts";

type Bot = { id: string; activeTaskId: string };

function normalize(trace: object) {
  const ids = new Map<string, string>();
  const times = new Map<number, string>();
  const randomId = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|v2w_[a-f0-9]{8}/g;
  const json = JSON.stringify(trace, (key, value) => {
    if (key !== "scheduledFor" || typeof value !== "number") return value;
    if (!times.has(value)) times.set(value, `<time-${times.size + 1}>`);
    return times.get(value);
  });
  return JSON.parse(json.replace(randomId, id => {
    if (!ids.has(id)) ids.set(id, `<id-${ids.size + 1}>`);
    return ids.get(id)!;
  })) as Record<string, unknown>;
}

async function until(label: string, ready: () => boolean | Promise<boolean>) {
  const end = Date.now() + 60_000;
  while (!await ready()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await delay(50);
  }
}

function scenario(f: RestartableServer) {
  const cli = (...args: string[]) => runControlOmb([...args, "--url", f.url]);
  const api = (path: string, method = "GET", input?: unknown) =>
    request(path, { method, body: JSON.stringify(input), headers: { origin: f.url } }, f.url);
  const bot = async (name: string) => {
    const { bot } = await cli("new-bot", "--name", name) as { bot: Bot };
    return bot;
  };
  const script = (entries: Record<string, unknown[]>) => writeFileSync(f.planPath,
    JSON.stringify(Object.fromEntries(Object.entries(entries).map(([id, script]) => [id, { script, unmounted: true }]))));
  const say = (b: Bot, text: string) => api(`/api/bots/${b.id}/messages`, "POST", { text, threadId: b.activeTaskId });
  const settled = async (...target: string[]) => {
    const result = await cli("wait", ...target, "--timeout", "40") as { status: string };
    assert.equal(result.status, "settled");
    return result.status;
  };
  const wait = (b: Bot) => settled("--bot", b.id, "--task", b.activeTaskId);
  const jobs = (...threads: string[]) => readHandoffs(f.dataDir)
    .filter(job => threads.includes(job.threadId))
    .map(({ id, rootId, parentId, groupId, routineRunId, botId, threadId, status, outcome, executions, reported, cards }) =>
      ({ id, rootId, parentId, groupId, routineRunId, botId, threadId, status, outcome, executions, reported, cards }));
  const conversation = async (threadId: string) => {
    const { messages } = await api(`/api/threads/${threadId}/messages?limit=200`) as { messages: WireMessage[] };
    return {
      threadId,
      messages: messages.map(m => ({
        id: m.id, parentId: m.parentId, turnId: m.turnId, sendId: m.sendId, requestMessageId: m.requestMessageId, replyToId: m.replyToId,
        role: m.role, kind: m.kind, from: m.from?.botId, text: m.text, card: m.card, tool: m.tool, roomRequest: m.roomRequest,
        threadRef: m.threadRef, routineRun: m.routineRun, automation: m.automation,
        requestPending: m.requestPending, requestCancelled: m.requestCancelled, turnSucceeded: m.turnSucceeded, turnTerminal: m.turnTerminal,
      })),
      terminalReplies: messages.filter(m => m.role === "bot" && m.kind === "text" && m.turnTerminal).length,
    };
  };
  return { f, api, bot, script, say, settled, wait, jobs, conversation };
}

type Scenario = ReturnType<typeof scenario>;

async function direct(s: Scenario, interrupt: boolean) {
  const b = await s.bot(interrupt ? "Editor" : "Atlas");
  grantFixture(s.f.dataDir, { botId: b.id }, ["mcp:agents:list_room_targets"]);
  const readyFile = join(s.f.dataDir, "draft.ready");
  s.script({ [b.id]: [
    { key: "draft", match: ["Draft a note"], readyFile, gateFile: readyFile + ".hold", reply: "Unused draft" },
    { key: "answer", match: ["How many rows?"], reply: "Seven rows." },
  ] });
  if (interrupt) {
    await s.say(b, "Draft a note");
    await until("draft started", () => existsSync(readyFile));
    await s.api(`/api/bots/${b.id}/interrupt`, "POST", { threadId: b.activeTaskId });
    await s.wait(b);
  }
  await s.say(b, "How many rows?");
  const status = await s.wait(b);
  return { botId: b.id, ...await s.conversation(b.activeTaskId), status, jobs: s.jobs(b.activeTaskId) };
}

async function room(s: Scenario) {
  const a = await s.bot("Cedar"), b = await s.bot("Pine");
  grantFixture(s.f.dataDir, { botId: a.id }, ["mcp:agents:list_room_targets"]);
  s.script({ [a.id]: [{ key: "room", match: ["post the count"], reply: "Room count is seven." }] });
  const { group } = await s.api("/api/groups", "POST", {
    name: "Counts", memberIds: [a.id, b.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } },
  });
  await s.api(`/api/groups/${group.id}/messages`, "POST", { threadId: group.threadId, text: "@Cedar post the count" });
  const status = await s.settled("--channel", group.id);
  return { groupId: group.id, members: [a.id, b.id], ...await s.conversation(group.threadId), status, jobs: s.jobs(group.threadId) };
}

async function handoff(s: Scenario, lend: boolean) {
  const chief = await s.bot(lend ? "Morgan" : "Robin"), worker = await s.bot(lend ? "Lee" : "Mira");
  await s.api(`/api/bots/${chief.id}`, "PATCH", { chiefOfStaff: true });
  if (!lend) grantFixture(s.f.dataDir, { botId: worker.id }, ["mcp:agents:list_room_targets"]);
  const readyFile = join(s.f.dataDir, `${worker.id}.ready`), gateFile = readyFile + ".go";
  const grant = lend ? { temporary_tool_grant: { allow: ["agents:coordinate_bots"] } } : {};
  s.script({
    [chief.id]: [
      { key: "assign", match: ["Delegate the count"], reply: "Counting now.",
        steps: [{ arguments: { bot_ids: [worker.id], thread: "new", message: "Count sample rows", ...grant } }] },
      { key: "report", match: ["Your downstream room requests have settled.", "Counted seven rows."], reply: "Confirmed seven." },
    ],
    [worker.id]: [{ key: "count", match: ["Count sample rows"], readyFile, gateFile, reply: "Counted seven rows." }],
  });
  await s.say(chief, "Delegate the count");
  const root = () => s.jobs(chief.activeTaskId)[0];
  await until("worker and waiting requester", () => existsSync(readyFile) && root()?.status === "waiting");
  const child = readHandoffs(s.f.dataDir).find(job => job.parentId === root().id)!;
  const access = async () => {
    const { bots } = await s.api("/api/bots?messages=0") as { bots: WireBot[] };
    const task = bots.find(b => b.id === worker.id)!.tasks!.find(t => t.threadId === child.threadId)!;
    return { threadId: task.threadId, allow: task.toolGrant?.allow ?? null };
  };
  const during = await access();
  writeFileSync(gateFile, "go");
  await until("report delivered", () => root().status === "completed");
  const after = await access();
  const turns = readFileSync(s.f.planPath + ".evidence.jsonl", "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(t => t.botId === chief.id || t.botId === worker.id)
    .map(({ botId, threadId, planKey, resumed }) => ({ botId, threadId, planKey, resumed }));
  return {
    requester: await s.conversation(chief.activeTaskId), worker: await s.conversation(child.threadId),
    jobs: s.jobs(chief.activeTaskId, child.threadId), turns, wakes: turns.filter(t => t.resumed).length,
    during, after,
  };
}

async function recovery(s: Scenario) {
  const b = await s.bot("Digest");
  const { routine } = await s.api("/api/routines", "POST", {
    name: "Morning count", botId: b.id, prompt: "Read sample count", enabled: false,
    schedule: { type: "cron", expression: "0 7 * * *", timeZone: "UTC" },
  });
  grantFixture(s.f.dataDir, { routineId: routine.id }, ["mcp:agents:list_room_targets"]);
  const readyFile = join(s.f.dataDir, "routine.ready");
  s.script({ [b.id]: [{ key: "first", match: ["Read sample count"], readyFile, gateFile: readyFile + ".hold", reply: "Unused" }] });
  const { run } = await s.api(`/api/routines/${routine.id}/run`, "POST");
  const runs = async () => (await s.api("/api/routines")).runs as RoutineRun[];
  const snapshot = (rows: RoutineRun[]) => rows.map(({ id, routineId, threadId, scheduledFor, status, retried }) =>
    ({ id, routineId, threadId, scheduledFor, status, retried }));
  await until("routine first start", () => existsSync(readyFile));
  const before = snapshot(await runs());
  await s.f.stop();
  s.script({ [b.id]: [{ key: "restart", match: ["Read sample count"], reply: "Routine counted seven." }] });
  await s.f.start();
  await until("routine recovery", async () => (await runs()).some(r => r.id === run.id && r.status === "completed"));
  const after = snapshot(await runs());
  const threadId = after[0].threadId!;
  return { before, after, execution: await s.conversation(threadId), owner: await s.conversation(b.activeTaskId), jobs: s.jobs(threadId) };
}

async function reconnect(s: Scenario) {
  const b = await s.bot("Stream");
  const url = s.f.url + "/api/events";
  const first = await openSse(url);
  const mark = (unread: boolean) => s.api(`/api/bots/${b.id}`, "PATCH", { unread });
  let cursor: string, seen: number;
  try {
    const hello = await first.until(frame => frame.kind === "hello");
    await mark(true);
    seen = (await first.until(frame => frame.kind === "bot" && frame.bot.id === b.id)).seq;
    cursor = hello.cursor.split(":")[0] + ":" + seen;
  } finally { first.close(); }
  await mark(false);
  await mark(true);
  const back = await openSse(url, { "last-event-id": cursor });
  try {
    const hello = await back.until(frame => frame.kind === "hello");
    await back.until(frame => frame.seq === seen + 2);
    const frames = back.frames.filter(frame => frame.kind === "bot")
      .map(frame => ({ offset: frame.seq - seen, botId: frame.bot.id, unread: frame.bot.unread }));
    return { botId: b.id, resumed: hello.resumed, frames, count: frames.length };
  } finally { back.close(); }
}

export async function collectBehaviorTrace() {
  const f = await launchRestartableServer({ scripted: true });
  try {
    console.info("Behavior capture", { pid: process.pid, dataDir: f.dataDir, url: f.url });
    const s = scenario(f);
    return normalize({
      privateChat: await direct(s, false), room: await room(s), followUp: await direct(s, true),
      assignment: await handoff(s, false), grant: await handoff(s, true),
      reconnect: await reconnect(s), routine: await recovery(s),
    });
  } finally {
    await f.close();
    assert.equal(existsSync(f.dataDir), false);
  }
}
