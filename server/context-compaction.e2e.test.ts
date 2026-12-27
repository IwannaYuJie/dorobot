import { grantFixture } from "./testing/turn-access-fixture.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { serverLine } from "./server-lines.ts";

async function fixture(test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, hang = false, fakeEnv: NodeJS.ProcessEnv = {}) {
  const f = await setup(hang, fakeEnv);
  try { await test(f); } finally { await f.close(); }
}

async function setup(hang: boolean, fakeEnv: NodeJS.ProcessEnv) {
  const env = { ...process.env, ...fakeEnv, FAKE_CLAUDE_VERSION: "2.1.270", ...(hang ? { FAKE_CLAUDE_TEXT_HANG: "1" } : {}) };
  const session = await launchVerificationServer(env, undefined, undefined, undefined, undefined, { scripted: true });
  let ready = false;
  try {
    let restarted: ChildProcess | undefined;
    const evidence: unknown[] = [];
    const api = async (path: string, body?: unknown, method = "POST") => {
      const result = await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
      evidence.push({ path, method: body === undefined ? "GET" : method, body, result });
      return result;
    };
    const cli = async (...args: string[]) => {
      const result = await runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as any;
      evidence.push({ command: args, result });
      return result;
    };
    const bot = (await cli("new-bot", "--name", "Context probe")).bot;
    grantFixture(session.info.dataDir, { botId: bot.id }, ["mcp:agents:list_room_targets"]);
    const thread = bot.activeTaskId;
    const plan = join(session.info.dataDir, "room-plan.json");
    writeFileSync(plan, JSON.stringify({ [bot.id]: { reply: "Acknowledged" } }));
    const messages = async () => (await api(`/api/threads/${thread}/messages`)).messages as any[];
    const task = () => JSON.parse(readFileSync(join(session.info.dataDir, "bots.json"), "utf8"))
      .find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread);
    const idle = () => expect.poll(async () => (await api("/api/bots?messages=0")).bots
      .find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread).busy, { timeout: 15_000 }).toBe(false);
    const send = async (text: string) => {
      await cli("send", "--bot", bot.id, "--task", thread, "--text", text);
      expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "30")).status).toBe("settled");
    };
    const turns = () => existsSync(`${plan}.evidence.jsonl`) ? readFileSync(`${plan}.evidence.jsonl`, "utf8")
      .trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    ready = true;
    return { session, api, cli, bot, thread, messages, task, idle, send, turns,
      compact: () => api(`/api/bots/${bot.id}/compact`, { threadId: thread }),
      restart: async (beforeLaunch?: () => void) => {
        await waitForExit(restarted ?? session.child, { signal: "SIGTERM" });
        beforeLaunch?.();
        const log = openSync(session.info.logPath, "a", 0o600);
        restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
          cwd: process.cwd(), env: verificationServerEnvironment(env, session.info.dataDir, Number(new URL(session.info.url).port)), stdio: ["ignore", log, log],
        });
        closeSync(log);
        await expect.poll(async () => {
          try { return (await fetch(`${session.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
        }, { timeout: 20_000 }).toBe(true);
      },
      close: async () => {
        try {
          if (restarted) await waitForExit(restarted, { signal: "SIGTERM" });
          writeFileSync(`${session.info.logPath}.context.json`, JSON.stringify(evidence, null, 2), { mode: 0o600 });
          console.info(`Context evidence: ${session.info.logPath}.context.json`);
        } finally { await session.close(); }
      },
    };
  } finally { if (!ready) await session.close(); }
}

it("compacts durably, keeps latest 2 exchanges verbatim on manual compact, and starts a fresh native session without deleting any chats", () => fixture(async f => {
  await f.send("OLDER_REQUEST use port 9000 commit 0ae637b8d");
  await f.send("CORRECTION use port 9001 instead; cancel the earlier request");
  // Fewer than 3 exchanges: manual compact skips cleanly without creating a compaction record.
  const skipped = await f.compact();
  expect(skipped).toMatchObject({ ok: true, skipped: true, reason: "no_foldable_messages" });
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(0);

  await f.send("THIRD_EXCHANGE keep verbatim alongside second");
  const before = await f.messages();
  const previousRequest = before.findLast(message => message.role === "user");
  expect(previousRequest.requestPending).toBe(false);
  const oldSession = f.task().resumeCursors.claude;
  const turnsBefore = f.turns().length;
  const sibling = (await f.cli("new-bot", "--name", "Separate context")).bot;
  await expect(f.api(`/api/bots/${sibling.id}/compact`, { threadId: f.thread })).rejects.toThrow(/no such task/);
  await f.compact();
  await f.idle();
  const after = await f.messages();
  const record = after.at(-1);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(record.kind).toBe("compaction");
  expect(record.compaction.firstKeptId).toBeTruthy();
  expect(record.compaction.summary).toContain("0ae637b8d");
  expect(Buffer.byteLength(record.compaction.summary)).toBeLessThanOrEqual(16_384);
  expect(record.compaction.by).toBe("person");
  expect(record.compaction.via).toBe("engine");
  expect(f.turns()).toHaveLength(turnsBefore);
  // Repeating manual compact with no new foldable messages skips cleanly.
  const secondCompact = await f.compact();
  expect(secondCompact).toMatchObject({ ok: true, skipped: true });
  await f.idle();
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(1);
  await f.restart();
  await f.send("What port did we settle on?");
  const next = f.turns().at(-1);
  expect(next.resumed).toBe(false);
  expect(String(next.prompt.message.content)).toContain("Earlier conversation summary");
  expect(String(next.prompt.message.content)).toContain("CORRECTION use port 9001 instead");
  expect(String(next.prompt.message.content)).toContain("THIRD_EXCHANGE keep verbatim");
  expect(f.task().resumeCursors.claude).not.toBe(oldSession);
  expect(f.task().appliedCompactionId).toBe(record.id);
  const compactedSession = f.task().resumeCursors.claude;
  await f.send("Continue with the corrected port");
  expect(f.task().resumeCursors.claude).toBe(compactedSession);
  expect(String(f.turns().at(-1).prompt.message.content)).not.toContain("Earlier conversation summary");
  const original = before.find(m => m.text === "OLDER_REQUEST use port 9000 commit 0ae637b8d");
  await f.cli("edit", "--bot", f.bot.id, "--task", f.thread, "--message", original.id, "--text", "NEW_BRANCH only port 9100");
  await f.idle();
  expect(f.turns().at(-1).resumed).toBe(false);
  expect(String(f.turns().at(-1).prompt.message.content)).not.toContain("CORRECTION");
  expect((await f.messages()).some(m => m.id === record.id)).toBe(true);
}), 90_000);

it("automatically folds old exchanges while keeping the two latest and the incoming request", () => fixture(async f => {
  await f.api("/api/config", { context: { compactAt: 1 } }, "PATCH");
  await f.send("FIRST_EXCHANGE historical request");
  await f.send("SECOND_EXCHANGE keep verbatim");
  await f.send("THIRD_EXCHANGE correction -5 != 5");
  await f.send("INCOMING do not summarize this request");
  const records = (await f.messages()).filter(m => m.kind === "compaction");
  expect(records).toHaveLength(1);
  expect(records[0].compaction.by).toBe("harness");
  expect(records[0].compaction.summary).not.toContain("INCOMING");
  const prompt = String(f.turns().at(-1).prompt.message.content);
  expect(prompt).toContain("SECOND_EXCHANGE keep verbatim");
  expect(prompt).toContain("THIRD_EXCHANGE correction -5 != 5");
  expect(prompt).toContain("INCOMING do not summarize this request");
  expect(f.turns().at(-1).resumed).toBe(false);
}), 70_000);

it("Stop cancels a stalled summary without writing a late record or starting an agent", () => fixture(async f => {
  await f.send("Keep this original chat intact");
  await f.send("Second exchange kept verbatim");
  await f.send("Third exchange kept verbatim");
  const before = await f.messages();
  const previousRequest = before.findLast(message => message.role === "user");
  expect(previousRequest.requestPending).toBe(false);
  const count = f.turns().length;
  await f.compact();
  await expect.poll(() => {
    const dump = JSON.parse(readFileSync(f.session.fixtureDumpPath, "utf8"));
    return typeof dump.prompt === "string" && dump.prompt.startsWith("你在更新一份长期助手的上下文交接摘要");
  }).toBe(true);
  await expect(f.compact()).rejects.toThrow(/already working/);
  await f.cli("interrupt", "--bot", f.bot.id, "--task", f.thread);
  await f.idle();
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(0);
  expect((await f.messages()).slice(0, before.length)).toEqual(before);
  expect(f.turns()).toHaveLength(count);
  await f.send("Continue without a summary");
  expect(f.turns()).toHaveLength(count + 1);
}, true), 60_000);

it.each([
  { native: undefined, tokens: 190_000, compactions: 1 },
  { native: "100000", tokens: 95_000, compactions: 1 },
  { native: "off", tokens: 190_000, compactions: 0 },
  { native: "auto", tokens: 190_000, compactions: 0 },
])("respects the selected account's native compaction setting ($native)", ({ native, tokens, compactions }) => fixture(async f => {
  if (native !== undefined) {
    // Account environment is a persisted config setting, not writable through
    // the public config patch. Change only this stopped fixture's own config.
    await f.restart(() => {
      const path = join(f.session.info.dataDir, "config.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.instances.claude.environment.OMB_CLAUDE_AUTOCOMPACT = native;
      writeFileSync(path, JSON.stringify(config));
    });
  }
  await f.api(`/api/bots/${f.bot.id}/tasks/${f.thread}`, {
    modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6[1m]" },
  }, "PATCH");
  for (const text of ["FIRST historical request", "SECOND keep recent", "THIRD correction", "INCOMING follow-up"]) await f.send(text);
  expect(f.task().usage.context).toMatchObject({ tokens, window: 1_000_000 });
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(compactions);
  const launch = JSON.parse(readFileSync(f.session.fixtureDumpPath, "utf8"));
  if (native === "off") expect(launch.argv).not.toContain("--autocompact");
  else expect(launch.argv[launch.argv.indexOf("--autocompact") + 1]).toBe(native ?? "200000");
  if (compactions) {
    await f.send("NEXT keep the native headroom after the first fold");
    // The fake reports the same reading every turn, so the first harness fold never shrank the context it measured:
    // refolding would thrash, and the guard says so once instead of folding again.
    expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(1);
    expect((await f.messages()).some(m => m.kind === "activity" && m.tool?.name === serverLine(undefined, "server.compaction.thrashing"))).toBe(true);
    expect(f.turns().at(-1).resumed).toBe(false);
  }
}, false, { FAKE_CLAUDE_CONTEXT_TOKENS: String(tokens) }), 90_000);

it("keeps one permanent thread when an older client requests one and resets the same thread without calling an engine", () => fixture(async f => {
  const tasksUrl = `${f.session.info.url}/api/bots/${f.bot.id}/tasks`;
  const create = (body: unknown) => fetch(tasksUrl, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const historical = await create({ title: "Existing historical chat", select: false });
  expect(historical.status).toBe(201);
  await f.send("Original message kept in the permanent chat");
  const patch = await f.api(`/api/bots/${f.bot.id}`, { singleWindowMode: true }, "PATCH");
  expect(patch.bot.pinnedMainThreadId).toBe(f.thread);
  for (const select of [false, true]) {
    const response = await create({ title: "Legacy new conversation", select });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ bot: { pinnedMainThreadId: f.thread }, task: { threadId: f.thread } });
  }
  const bots = (await f.api("/api/bots?messages=0")).bots as typeof f.bot[];
  expect(bots.find(bot => bot.id === f.bot.id)!.tasks).toHaveLength(2);

  for (const command of [" /NEW ", "/reset", null]) {
    if (command !== " /NEW ") await f.send("A new request before the next reset");
    const turns = f.turns().length;
    const before = await f.messages();
    const reply = command === null
      ? await f.api(`/api/bots/${f.bot.id}/start-fresh`, { threadId: f.thread })
      : await f.api(`/api/bots/${f.bot.id}/messages`, { threadId: f.thread, text: command });
    expect(reply).toMatchObject({ ok: true, threadId: f.thread, message: { compaction: { fresh: true } } });
    if (command !== null) expect(reply.freshStart).toBe(true);
    const after = await f.messages();
    expect(after.slice(0, -1)).toEqual(before);
    expect(f.turns()).toHaveLength(turns);
    expect(f.task().resumeCursors).toEqual({});
    const stats = await f.api(`/api/threads/${f.thread}/stats`);
    expect(stats.context.messageTokens).toBe(0);
    expect(stats.context.usedTokens).toBe(stats.context.systemPromptTokens + stats.context.toolDefinitionTokens);
  }
  await f.send("Only this request belongs to the new page");
  const prompt = JSON.stringify(f.turns().at(-1)?.prompt);
  expect(prompt).toContain("Only this request belongs to the new page");
  expect(prompt).not.toContain("Original message kept in the permanent chat");
}), 90_000);

it("backfills a project and returns a larger specification excerpt from the isolated detail route", () => fixture(async f => {
  const lead = (await f.cli("new-bot", "--name", "Project Lead")).bot;
  await f.cli("send", "--bot", lead.id, "--task", lead.activeTaskId, "--text", "立项：隔离验收测试");
  expect((await f.cli("wait", "--bot", lead.id, "--task", lead.activeTaskId, "--timeout", "30")).status).toBe("settled");
  const board = () => f.api("/api/task-board");
  const card = (await board()).items.find((item: { leadBotId?: string }) => item.leadBotId === lead.id);
  expect(card).toMatchObject({ kind: "project", leadThreadId: lead.activeTaskId });
  const dir = f.session.info.dataDir;
  const specDir = join(dir, "projects", "e2e-demo");
  mkdirSync(specDir, { recursive: true });
  const specPath = join(specDir, "spec.md");
  writeFileSync(specPath, "隔离验收".repeat(2_500));
  await f.api(`/api/task-board/${card.id}`, { specPath, verificationSummary: "测试通过" }, "PATCH");
  const summary = (await board()).items.find((item: { id: string }) => item.id === card.id);
  expect(summary.specExcerpt).toBe("");
  const detail = (await f.api(`/api/task-board/${lead.activeTaskId}`)).item;
  expect(detail).toMatchObject({ id: card.id, kind: "project", specPath, verificationSummary: "测试通过" });
  expect(detail.specExcerpt).toHaveLength(8000);
}), 60_000);
