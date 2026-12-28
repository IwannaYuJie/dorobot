import { grantFixture } from "./testing/turn-access-fixture.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { connect as openSocket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { createCloudRoutineAuthors } from "./cloud-lending.ts";
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import { ChatMcpClient } from "./drivers/chat-mcp-tools.ts";
import { EmailStore } from "./email/store.ts";
import { startFakeSmtp, testCertificate } from "./testing/fake-smtp.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

declare module "vitest" {
  interface TaskMeta { unpaired?: boolean }
}

let fixture: VerificationServer;
let owner: string, computer: string, folder: string, secret: string;
const file = (name: string) => join(fixture.info.dataDir, name);
const rows = () => readHandoffs(fixture.info.dataDir);
const finish = (thread: string) => writeFileSync(file(thread + ".gate"), "done");
function next(thread: string) {
  for (const suffix of [".gate", ".json"]) rmSync(file(thread + suffix), { force: true });
}
const api = async (method: string, path: string, body?: unknown, token = owner, status?: number) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(path.startsWith("/api/shared-computers/") ? { "x-omb-computer-secret": secret } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json() as any;
  expect(status ? response.status === status : response.ok, `${path}: ${response.status} ${result?.error ?? ""}`).toBe(true);
  return result;
};
function expectSharedPrompt(thread: string, expected: boolean) {
  const { systemPrompt } = JSON.parse(readFileSync(file(thread + ".json"), "utf8"));
  expect(systemPrompt.includes("Shared computers are separate from the Screen panel")).toBe(expected);
}
function expectMode(thread: string, full: boolean | "scoped" = true) {
  const { argv } = JSON.parse(readFileSync(file(thread + ".json"), "utf8")) as { argv: string[] };
  expect(argv[argv.indexOf("--permission-mode") + 1]).toBe(full === "scoped" ? "dontAsk" : full ? "bypassPermissions" : "default");
  expect(argv.includes("--permission-prompt-tool")).toBe(!full);
}
async function tokenFor(thread: string) {
  let token = "";
  await expect.poll(() => {
    try {
      const env = servers(thread).agents.env;
      token = (env.OMB_GATE_UPSTREAM ? JSON.parse(env.OMB_GATE_UPSTREAM).env : env).OMB_COMMS_TOKEN;
    }
    catch { return false; }
    return !!token;
  }, { timeout: 15_000 }).toBe(true);
  return token;
}
const send = async (id: string, text: string, threadId?: string) => api("POST", `/api/bots/${id}/messages`, { text, threadId, sendId: randomUUID() });
// Select the simulated device explicitly, leaving the per-request owner check in force.
function deviceGrant(subject: { botId: string } | { routineId: string }, ...tools: string[]) {
  grantFixture(fixture.info.dataDir, subject, { allow: ["shared_computer", ...tools], targets: [computer] });
}
const devices = async (token: string) => api("GET", "/api/internal/shared-computers", undefined, token);
async function operate(token: string) {
  const list = await devices(token);
  expect(list.computers?.[0]?.id, list.unavailable).toBe(computer);
  const pending = api("POST", "/api/internal/shared-computers", { action: "list_files", computer_id: computer, folder_id: folder }, token);
  const { job } = await api("POST", `/api/shared-computers/${computer}/poll`, {});
  expect(job?.operation).toMatchObject({ action: "list_files", folder_id: folder });
  await api("POST", `/api/shared-computers/${computer}/result`, { jobId: job.id, result: { ok: true, value: { entries: ["isolated"] } } });
  expect(await pending).toMatchObject({ result: { ok: true, value: { entries: ["isolated"] } } });
}
async function handOn(token: string, botId: string, consult = false) {
  const { receipts } = await api("POST", "/api/internal/coordinate-bots", { consult, botIds: [botId], message: "Verify the fixture." }, token);
  expect(receipts).toHaveLength(1);
  await expect.poll(() => rows().find(n => n.botId === botId && n.id === receipts[0].requestId)?.status, { timeout: 12_000 }).toBe("running");
  return rows().find(n => n.botId === botId && n.id === receipts[0].requestId)!;
}

async function changeSelf(token: string, fromBotId: string, fromThreadId: string) {
  const change = await api("POST", "/api/internal/profile-requests", {
    fromBotId, fromThreadId, changes: { description: "Isolated fixture " + fromThreadId }, reason: "Verify owner continuation",
  }, token);
  expect(change.state).toBe("applied");
  const card = (await api("GET", "/api/threads/" + fromThreadId + "/messages?limit=80")).messages
    .find((m: { card?: { requestId?: string } }) => m.card?.requestId === change.requestId)?.card;
  expect(card).toMatchObject({ autoApplied: true, answered: "allow" });
}

async function connect() {
  const environmentId = (await api("GET", "/.well-known/openmausbot/environment")).environmentId;
  await api("POST", "/api/shared-computers/connect", { id: computer, name: "Fixture", environmentId,
    folders: [{ id: folder, name: "Fixture", write: false }], terminal: false, computer: false });
}

let restarted: ChildProcess | undefined;
async function restart(seed?: () => void, version?: "off" | "previous" | "mail") {
  const { url, dataDir, logPath } = fixture.info;
  await waitForExit(restarted ?? fixture.child, { signal: "SIGTERM" });
  seed?.();
  const env = verificationServerEnvironment({}, dataDir, Number(new URL(url).port));
  const log = openSync(logPath, "a", 0o600);
  if (version === "off") env.DORO_OWNER_CONTEXTS = "0";
  if (version === "mail") {
    env.NODE_EXTRA_CA_CERTS = file("smtp.pem");
    env.OMB_AGENT_BROWSER_PATH = file("agent-browser");
  }
  const args = verificationServerArgs(env);
  if (version === "mail") args.unshift("--import", new URL("./testing/owner-mail-fixture.mjs", import.meta.url).href);
  if (version === "previous") {
    const previous = process.env.DORO_PREVIOUS_ROOT!;
    expect(JSON.parse(readFileSync(join(previous, "package.json"), "utf8")).version).toBe("0.1.161-doro.74");
    args[args.length - 1] = join(previous, "server", "index.ts");
  }
  restarted = spawn(process.execPath, args, { env, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(async () => {
    try { return (await fetch(url + "/api/health")).ok; } catch { return false; }
  }, { timeout: 20_000 }).toBe(true);
  if (owner) await connect();
}
beforeEach(async ({ task }) => {
  fixture = await launchVerificationServer();
  owner = "";
  computer = randomUUID(); folder = randomUUID(); secret = randomBytes(32).toString("hex");
  if (!task.meta.unpaired) {
    const pair = await api("POST", "/api/auth/pairing", { label: "Owner fixture", scopes: ["admin", "client"] });
    owner = (await api("POST", "/api/auth/pair", { code: pair.code })).token;
  }
  await api("PATCH", "/api/config", { features: { sharedComputers: true } });
  if (owner) await connect();
  const wrapper = file("gated.mjs");
  writeFileSync(wrapper, [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync } from "node:fs";',
    'const i = process.argv.indexOf("--mcp-config");',
    'const env = i < 0 ? {} : JSON.parse(readFileSync(process.argv[i + 1], "utf8")).mcpServers?.agents?.env ?? {};',
    'const thread = (env.OMB_GATE_UPSTREAM ? JSON.parse(env.OMB_GATE_UPSTREAM).env : env).OMB_THREAD_ID ?? (process.argv.includes("--permission-mode") ? "unmounted" : "probe");',
    'process.env.FAKE_CLAUDE_MODE = thread === "probe" || thread === "unmounted" ? "happy" : "slow";',
    `const ask = ${JSON.stringify(file("ask"))};
    if (thread !== "probe" && existsSync(ask)) {
      process.env.FAKE_CLAUDE_MODE = "happy";
      process.env.FAKE_CLAUDE_REPLIES = JSON.stringify([readFileSync(ask, "utf8")]);
    }`,
    `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(file(""))} + "/" + thread + ".gate";`,
    `process.env.FAKE_CLAUDE_DUMP = ${JSON.stringify(file(""))} + "/" + thread + ".json";`,
    `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href)});`,
  ].join("\n"), { mode: 0o700 });
  await api("PATCH", "/api/instances/claude", { cli: wrapper });
}, 30_000);
afterEach(async ctx => {
  if (ctx.task.result?.state === "fail" && fixture) {
    console.error(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes("[owner-tasks]") || l.includes("[shared-computers]")).slice(-8));
  }
  await waitForExit(restarted, { signal: "SIGTERM" });
  restarted = undefined;
  if (fixture && existsSync(file("bin-guards/no-main-push"))) chmodSync(file("bin-guards/no-main-push"), 0o755);
  await fixture?.close();
});

it("P01 P02 P07 N11 sends through startTurn, two real handoffs and a settled resume to a simulated computer", async () => {
  const make = async (name: string) => (await api("POST", "/api/bots", { name })).bot;
  const root = await make("Task owner"), peer = await make("Task peer"), last = await make("Task last");
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  writeFileSync(file("turn-access.json"), JSON.stringify({ bot_id: {
    [peer.id]: { allow: ["agents:coordinate_bots", "shared_computer"], targets: [computer] },
    [last.id]: { allow: ["shared_computer"], targets: [computer] },
  } }));
  await send(root.id, "Use the fixture and delegate the checks.");
  const rootToken = await tokenFor(root.threadId);
  expectMode(root.threadId);
  expectSharedPrompt(root.threadId, true);
  await operate(rootToken);
  const first = await handOn(rootToken, peer.id);
  const secondToken = await tokenFor(first.threadId);
  expectSharedPrompt(first.threadId, true);
  await operate(secondToken);
  finish(root.threadId);
  await expect.poll(() => rows().find(n => n.id === first.rootId)?.status, { timeout: 12_000 }).toBe("waiting");
  next(root.threadId);
  const second = await handOn(secondToken, last.id);
  await operate(await tokenFor(second.threadId));
  finish(first.threadId);
  finish(second.threadId);
  const resumed = await tokenFor(root.threadId);
  expectMode(root.threadId);
  await operate(resumed);
  await changeSelf(resumed, root.id, root.threadId);
  const setting = await api("POST", "/api/internal/app-settings", { action: "set_theme", id: "none" }, resumed, 200);
  expect(setting.text).toContain("undo");
  expect(await api("GET", "/api/themes/active")).toEqual({ id: null, theme: null });
  expect(rows().find(n => n.id === first.rootId)).toMatchObject({ executions: 2, status: "running" });
  finish(root.threadId);
}, 60_000);

const servers = (thread: string) => JSON.parse(readFileSync(file(thread + ".json"), "utf8")).mcpConfig?.mcpServers ?? {};
// Unmounted turns have no OMB_THREAD_ID in the CLI environment.
async function expectNoAgents() {
  await expect.poll(() => existsSync(file("unmounted.json")), { timeout: 15_000 }).toBe(true);
  expect(servers("unmounted").agents).toBeUndefined();
  expectMode("unmounted", "scoped");
}

async function rpc(thread: string, service: string, name?: string, args = {}) {
  const { env } = servers(thread)[service];
  const token = (env.OMB_GATE_UPSTREAM ? JSON.parse(env.OMB_GATE_UPSTREAM).env : env)["OMB_MCP_TOKEN_" + service.toUpperCase()];
  const body = name ? { method: "tools/call", params: { name, arguments: args } } : { method: "tools/list" };
  const { result } = await api("POST", "/api/internal/" + service + "/mcp", body, token, 200);
  expect(result.isError, result.content?.[0]?.text).toBeUndefined();
  return result;
}

it("主人定时读信转交主控，按授权使用共享电脑、浏览器、数据、通知与兜底邮件并续跑", async ({ onTestFinished }) => {
  const root = (await api("POST", "/api/bots", { name: "Reader" })).bot;
  const chief = (await api("POST", "/api/bots", { name: "Chief" })).bot;
  const fake = join(process.cwd(), "server/testing/fake-mcp-server.ts");
  const certificate = testCertificate(["localhost"])!;
  const smtp = await startFakeSmtp({ certificate, security: "tls", mechanisms: ["PLAIN"], users: { fixture: "fixture" } });
  onTestFinished(() => smtp.close());
  await restart(() => {
    writeFileSync(file("smtp.pem"), certificate.cert);
    writeFileSync(file("agent-browser"), `#!/usr/bin/env node
if (process.argv[2] === "mcp") await import("${pathToFileURL(fake)}");
else if (process.argv[2] === "session") console.log(JSON.stringify({ success: true, data: { sessions: [] } }));
else console.log("0.37.0");
`, { mode: 0o700 });
    new EmailStore(fixture.info.dataDir).put({
      address: "fixture@example.test", username: "fixture", password: "fixture", connectedAt: Date.now(),
      imap: { host: "127.0.0.1", port: 993, secure: true }, smtp: { host: "localhost", port: smtp.port, secure: true },
    });
  }, "mail");
  writeFileSync(file("notify-tools.json"), JSON.stringify([{ name: "send", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]));
  await api("POST", "/api/mcp/servers", { name: "qq_notify", command: process.execPath, args: [fake],
    env: { FAKE_MCP_TOOLS_FILE: file("notify-tools.json"), FAKE_MCP_CALL_FILE: file("notice.json") } }, owner, 201);
  await api("PATCH", "/api/mcp/servers/qq_notify", { enabled: true });
  await api("PATCH", "/api/config", { features: { browser: true } });
  await api("PATCH", "/api/bots/" + root.id, { computer: "off" });
  await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true, singleWindowMode: true, browser: true });
  // The full-access broker belongs to the owner's direct conversation.
  await send(chief.id, "Check notification permission.", chief.threadId);
  await operate(await tokenFor(chief.threadId));
  expectMode(chief.threadId);
  const input = { text: "Fixture alert" };
  const socket = openSocket(servers(chief.threadId).ogb.args.at(-1));
  try {
    const id = randomUUID();
    socket.write(JSON.stringify({ t: "ask", id, tool: "mcp__qq_notify__send", input }) + "\n");
    const [reply] = await once(socket, "data", { signal: AbortSignal.timeout(5000) });
    expect(JSON.parse(reply.toString())).toMatchObject({ id, behavior: "allow" });
  } finally { socket.destroy(); }
  finish(chief.threadId);
  await expect.poll(() => rows().find(n => n.botId === chief.id)?.status, { timeout: 12_000 }).toBe("completed");
  next(chief.threadId);
  writeFileSync(file("turn-access.json"), JSON.stringify({ owner_email: "owner@example.test" }));
  deviceGrant({ botId: chief.id }, "browser", "mcp:qq_notify:send", "mcp:email:EMAIL_SEND_MESSAGE");
  const { routine } = await api("POST", "/api/routines", { name: "Alerts", botId: root.id, prompt: "Read mail and delegate notification.",
    schedule: { type: "once", at: Date.now() + 1500 } });
  grantFixture(fixture.info.dataDir, { routineId: routine.id }, ["mcp:email:EMAIL_READ_MESSAGE", "mcp:data:data_sql", "agents:coordinate_bots"]);
  const current = () => rows().find(n => n.botId === root.id);
  await expect.poll(current, { timeout: 15_000 }).toBeTruthy();
  const thread = current()!.threadId;
  const token = await tokenFor(thread);
  expectMode(thread, "scoped");
  const read = await rpc(thread, "email", "EMAIL_READ_MESSAGE", { uid: 9 });
  expect(JSON.parse(read.content[0].text)).toMatchObject({ uid: 9, text: "Fixture alert" });
  // Only the reader can mount data tools. The chief handles delivery.
  expect((await rpc(thread, "data")).tools.length).toBeGreaterThan(0);
  await rpc(thread, "data", "data_sql", { sql: "SELECT 9 AS uid" });
  const job = await handOn(token, chief.id);
  expect(job.level).toBe("full");
  await operate(await tokenFor(job.threadId));
  expectMode(job.threadId, "scoped");
  expect((await rpc(job.threadId, "browser")).tools.length).toBeGreaterThan(0);
  expect(servers(job.threadId).data).toBeUndefined();
  const mounted = servers(job.threadId);
  expect(mounted.ogb).toBeUndefined();
  expect(mounted.computer).toBeUndefined();
  const notify = new ChatMcpClient(mounted.qq_notify);
  try {
    const signal = AbortSignal.timeout(8000);
    expect(await notify.tools(signal)).toContainEqual(expect.objectContaining({ name: "send" }));
    await notify.call("tools/call", { name: "send", arguments: input }, signal, 5000);
    expect(JSON.parse(readFileSync(file("notice.json"), "utf8"))).toEqual({ name: "send", arguments: input });
  } finally { await notify.close(); }
  await rpc(job.threadId, "email", "EMAIL_SEND_MESSAGE", { to: ["owner@example.test"], subject: "Fallback", text: "Fixture alert" });
  expect(smtp.received).toMatchObject([{ to: ["owner@example.test"], data: expect.stringContaining("Fixture alert") }]);
  finish(thread);
  await expect.poll(() => current()?.status, { timeout: 12_000 }).toBe("waiting");
  next(thread);
  finish(job.threadId);
  const resumed = await tokenFor(thread);
  expectMode(thread, "scoped");
  const member = (await api("POST", "/api/bots", { name: "Member" })).bot;
  const { group } = await api("POST", "/api/groups", { name: "Review", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } });
  const reply = await api("POST", "/api/internal/coordinate-bots", { groupId: group.id, botIds: [member.id], message: "Review." }, resumed);
  expect(reply.receipts).toHaveLength(1);
  finish(group.threadId);
  finish(thread);
}, 65_000);

it.each([24, 0])("P08 P09 consumes a %i-hour wait once in its original conversation", async hours => {
  const root = (await api("POST", "/api/bots", { name: "Wait owner" })).bot;
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  await send(root.id, "Check the fixture when ready.");
  const thread = root.threadId;
  await api("POST", "/api/internal/waits", { hours, label: "build", kind: "file_exists", path: file("ready"), follow_up: "Read the fixture." }, await tokenFor(thread));
  expect(JSON.parse(readFileSync(file("waits.json"), "utf8")).waits[0].ownerBound).toBe(true);
  finish(thread);
  await expect.poll(() => rows().find(n => n.botId === root.id)?.status, { timeout: 12_000 }).toBe("completed");
  next(thread);
  await restart(() => {
    if (hours !== 0) return;
    const path = file("owner-tasks.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    expect(state.waits[0].expiresAt).toBeNull();
    state.roots[0].at -= 366 * 86_400_000;
    writeFileSync(path, JSON.stringify(state));
  });
  writeFileSync(file("ready"), "");
  await operate(await tokenFor(thread));
  await changeSelf(await tokenFor(thread), root.id, thread);
  expectMode(thread);
  expect(JSON.parse(readFileSync(file("waits.json"), "utf8")).waits).toEqual([]);
  finish(thread);
}, 60_000);

it("rejects a changed wait follow-up before the chief can run it", async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Wait owner" });
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true });
  await send(bot.id, "Check the fixture when ready.");
  const thread = bot.threadId;
  await api("POST", "/api/internal/waits", { hours: 24, label: "build", kind: "file_exists", path: file("ready"), follow_up: "Read the fixture." }, await tokenFor(thread));
  finish(thread);
  await expect.poll(() => rows()[0]?.status, { timeout: 12_000 }).toBe("completed");
  next(thread);
  const path = file("waits.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  expect(state.waits[0].ownerBound).toBe(true);
  state.waits[0].followUp = "Changed after registration.";
  await restart(() => writeFileSync(path, JSON.stringify(state)));
  writeFileSync(file("ready"), "");
  await expect.poll(() => readFileSync(fixture.info.logPath, "utf8"), { timeout: 15_000 })
    .toContain(`wait=${state.waits[0].id} decision=deny reason=invalid-binding`);
  expect(existsSync(file(thread + ".json"))).toBe(false);
  expect(rows()).toHaveLength(1);
}, 45_000);

it("P03 P04 P05 N07 N08 two roots resume separately after a consult and an intervening owner request", async () => {
  const make = async (name: string) => (await api("POST", "/api/bots", { name })).bot;
  const root = await make("Task owner"), consultant = await make("Consultant"), a = await make("First"), b = await make("Second");
  deviceGrant({ botId: root.id }, "agents:coordinate_bots");
  for (const bot of [consultant, a, b]) deviceGrant({ botId: bot.id });
  const thread = root.threadId;
  await send(root.id, "First work.");
  const token = await tokenFor(thread);
  const consult = await handOn(token, consultant.id, true);
  const restricted = await tokenFor(consult.threadId);
  expect((await devices(restricted)).computers).toEqual([]);
  await api("POST", "/api/internal/shared-computers", { action: "list_files", computer_id: computer, folder_id: folder }, restricted, 403);
  const first = await handOn(token, a.id);
  await operate(await tokenFor(first.threadId));
  finish(thread);
  const state = (id: string, status: string) => expect.poll(() => rows().find(n => n.id === id)?.status, { timeout: 14_000 }).toBe(status);
  await state(first.rootId, "waiting");
  next(thread);
  finish(consult.threadId);
  await state(first.rootId, "running");
  await operate(await tokenFor(thread));
  finish(thread);
  await state(first.rootId, "waiting");
  next(thread);
  await send(root.id, "Second work.");
  const fresh = await tokenFor(thread);
  expect(fresh !== token).toBe(true);
  const stale = await fetch(fixture.info.url + "/api/internal/shared-computers", { headers: { authorization: `Bearer ${token}` } });
  expect([401, 403, 404]).toContain(stale.status);
  const second = await handOn(fresh, b.id);
  expect(second.rootId).not.toBe(first.rootId);
  finish(thread);
  await state(second.rootId, "waiting");
  for (const work of [second, first]) {
    next(thread);
    finish(work.threadId);
    await operate(await tokenFor(thread));
    await state(work.rootId, "running");
    finish(thread);
    await state(work.rootId, "completed");
  }
}, 75_000);

it.each([false, true])("retained report resumes only the original owner after interrupt (restart=%s)", async reboot => {
  const root = (await api("POST", "/api/bots", { name: "Report owner" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Report peer" })).bot;
  deviceGrant({ botId: peer.id });
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  await send(root.id, "Delegate and check the result.");
  const old = await tokenFor(root.threadId);
  const task = await handOn(old, peer.id);
  await tokenFor(task.threadId);
  await api("POST", "/api/bots/" + root.id + "/interrupt", { threadId: root.threadId });
  expect(rows().find(n => n.id === task.rootId)?.status).toBe("waiting");
  const stale = await fetch(fixture.info.url + "/api/internal/shared-computers", { headers: { authorization: "Bearer " + old } });
  expect([401, 403, 404]).toContain(stale.status);
  next(root.threadId);
  if (reboot) {
    next(task.threadId);
    await restart();
    await tokenFor(task.threadId);
  }
  finish(task.threadId);
  const resumed = await tokenFor(root.threadId);
  expect(rows().find(n => n.id === task.rootId)).toMatchObject({ executions: 2, status: "running" });
  expectMode(root.threadId);
  await operate(resumed);
  finish(root.threadId);
}, 65_000);

it("interrupt without a retained report keeps the request cancelled", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Stop owner" })).bot;
  deviceGrant({ botId: bot.id });
  await send(bot.id, "Stop this request.");
  await tokenFor(bot.threadId);
  await api("POST", "/api/bots/" + bot.id + "/interrupt", { threadId: bot.threadId });
  const node = rows().find(n => n.botId === bot.id)!;
  expect(node.status).toBe("cancelled");
  expect(JSON.parse(readFileSync(file("owner-contexts-v2.json"), "utf8")).blocked.map(([id]: [string]) => id)).toContain(node.id);
  const history = await api("GET", "/api/threads/" + bot.threadId + "/messages?limit=20");
  expect(history.messages.find((m: { role: string }) => m.role === "user")?.requestCancelled).toBe(true);
}, 35_000);

it("P06 recovers the original handoff and requester across a real service restart", async () => {
  const root = (await api("POST", "/api/bots", { name: "Restart owner" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Restart peer" })).bot;
  deviceGrant({ botId: root.id }, "agents:coordinate_bots");
  deviceGrant({ botId: peer.id });
  await send(root.id, "Check the fixture after the peer finishes.");
  const task = await handOn(await tokenFor(root.threadId), peer.id);
  await tokenFor(task.threadId);
  finish(root.threadId);
  await expect.poll(() => rows().find(n => n.id === task.rootId)?.status, { timeout: 15_000 }).toBe("waiting");
  next(root.threadId);
  next(task.threadId);
  await restart();
  await operate(await tokenFor(task.threadId));
  finish(task.threadId);
  await operate(await tokenFor(root.threadId));
  expect(rows().find(n => n.id === task.rootId)).toMatchObject({ executions: 2, status: "running" });
  finish(root.threadId);
}, 65_000);

it("P10 a real answer to this assignment's own question resumes with device access", async () => {
  const root = (await api("POST", "/api/bots", { name: "Card owner" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Card peer" })).bot;
  deviceGrant({ botId: root.id }, "agents:coordinate_bots");
  deviceGrant({ botId: peer.id });
  await send(root.id, "Check the fixture with the peer.");
  const token = await tokenFor(root.threadId);
  writeFileSync(file("ask"), "NEEDS INPUT: Which color do you prefer?");
  await api("POST", "/api/internal/coordinate-bots", { botIds: [peer.id], message: "Ask for a color." }, token);
  await expect.poll(() => rows().find(n => n.botId === peer.id)?.status, { timeout: 15_000 }).toBe("waiting");
  const task = rows().find(n => n.botId === peer.id)!;
  const path = "/api/threads/" + task.threadId;
  const { messages } = await api("GET", path + "/messages?limit=100");
  const requestId = messages.find((m: { card?: { requestId?: string } }) => m.card?.requestId?.startsWith("needs-input-"))?.card.requestId;
  expect(requestId).toBe(`needs-input-${task.id}-1`);
  rmSync(file("ask"));
  next(task.threadId);
  await restart();
  await api("POST", path + "/respond", { requestId, behavior: "answer", message: "Blue" });
  const answerToken = await tokenFor(task.threadId);
  const updated = (await api("GET", path + "/messages?limit=100")).messages.find((m: { card?: { requestId?: string } }) => m.card?.requestId === requestId)?.card;
  expect(updated?.answeredBy?.kind).toBe("session");
  expect(updated?.answered).toBe("answer");
  expectMode(task.threadId, "scoped");
  await operate(answerToken);
  finish(task.threadId);
  finish(root.threadId);
}, 65_000);

it.each(["direct", "schedule", "consult", "default"])("%s 代答后只允许获得授权的子任务继续操作共享电脑", async kind => {
  const root = (await api("POST", "/api/bots", { name: "Requester" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Worker" })).bot;
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  deviceGrant({ botId: peer.id }, "mcp:agents:trigger");
  if (kind === "schedule") {
    const { routine } = await api("POST", "/api/routines", { name: "Owner job", botId: root.id, prompt: "Check the fixture.",
      schedule: { type: "once", at: Date.now() + 1500 } });
    grantFixture(fixture.info.dataDir, { routineId: routine.id }, ["agents:coordinate_bots"]);
  } else {
    await send(root.id, "Check the fixture with the peer.");
  }
  const parent = () => rows().find(n => n.botId === root.id);
  await expect.poll(parent, { timeout: 15_000 }).toBeTruthy();
  const thread = parent()!.threadId;
  const token = await tokenFor(thread);
  writeFileSync(file("ask"), "NEEDS INPUT: Which color?\nDefault: Green");
  const path = "/api/internal/coordinate-bots";
  await api("POST", path, { botIds: [peer.id], message: "Ask for a color." }, token);
  const child = () => rows().find(n => n.botId === peer.id);
  await expect.poll(() => child()?.status, { timeout: 15_000 }).toBe("waiting");
  const task = child()!;
  rmSync(file("ask"));
  next(task.threadId);
  if (kind === "default") {
    finish(thread);
    await expect.poll(() => parent()?.executions, { timeout: 15_000 }).toBe(2);
  } else {
    const { receipts } = await api("POST", path, {
      botIds: [peer.id], answers: task.id, message: "Blue", consult: kind === "consult",
    }, token);
    expect(receipts[0]).toMatchObject({ outcome: "injected", requestId: task.id });
  }
  const resumed = await tokenFor(task.threadId);
  expect(child()).toMatchObject({ id: task.id, executions: 2, answer: kind === "default" ? "Green" : "Blue" });
  if (kind === "consult" || kind === "default") {
    const before = authorFile();
    const made = await api("POST", "/api/internal/trigger-requests", scheduleRequest(peer.id, task.threadId), resumed, 201);
    expect(made.state).toBe("applied");
    expect(routineAuthors().recorded(made.result.resultId)).toBe(false);
    expect(authorFile()).toBe(before);
    expect(child()?.answeredBy).toStrictEqual(kind === "default" ? { kind: "default" } : { kind: "bot", botId: root.id });
    expect(await devices(resumed)).toMatchObject({ computers: [], code: "unknown-source" });
    expect(await api("POST", "/api/internal/shared-computers", {
      action: "list_files", computer_id: computer, folder_id: folder,
    }, resumed, 403)).toMatchObject({ error: "Computer outside turn access" });
  } else {
    expect(child()?.answeredBy).toStrictEqual({ kind: "bot", botId: root.id, lends: true });
    await operate(resumed);
    await api("POST", "/api/internal/app-settings", { action: "set_theme", id: "none" }, resumed, 403);
  }
  finish(task.threadId);
  finish(thread);
}, 55_000);

it("P11 an existing owner-authored manual routine retains device access", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Routine fixture" })).bot;
  const { routine } = await api("POST", "/api/routines", { name: "Owner job", prompt: "Check the fixture.", botId: bot.id,
    enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  writeFileSync(file("turn-access.json"), JSON.stringify({ routine_id: {
    [routine.id]: { allow: ["shared_computer"], targets: [computer] },
  } }));
  await api("POST", `/api/routines/${routine.id}/run`);
  await expect.poll(() => rows().find(n => n.botId === bot.id)?.threadId, { timeout: 15_000 }).toBeTruthy();
  const thread = rows().find(n => n.botId === bot.id)!.threadId;
  await operate(await tokenFor(thread));
  finish(thread);
}, 40_000);

it("N05 rejects guest history before a new owner's direct device request", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Shared history" })).bot;
  const pair = await api("POST", "/api/auth/pairing", { label: "Guest fixture", scopes: ["client"] });
  const guest = (await api("POST", "/api/auth/pair", { code: pair.code })).token;
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Guest note.", sendId: randomUUID() }, guest);
  await expectNoAgents();
  deviceGrant({ botId: bot.id });
  finish(bot.threadId);
  await expect.poll(() => rows().find(n => n.botId === bot.id)?.status, { timeout: 12_000 }).toBe("completed");
  next(bot.threadId);
  await send(bot.id, "Use the fixture.");
  const token = await tokenFor(bot.threadId);
  expect((await devices(token)).computers).toEqual([]);
  await api("POST", "/api/internal/shared-computers", { action: "list_files", computer_id: computer, folder_id: folder }, token, 403);
  finish(bot.threadId);
}, 40_000);

it("T01 固定主窗口保留旧标记，已配对的主人可派单并操作模拟设备", async () => {
  const root = (await api("POST", "/api/bots", { name: "Pinned" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Specialist", approvalMode: "ask" })).bot;
  deviceGrant({ botId: peer.id });
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  const configured = await api("PATCH", "/api/bots/" + peer.id, { approvalMode: "ask", applyToAllThreads: true });
  expect(configured.bot.approvalMode).toBe("ask");
  const seed = () => {
    const path = file("bots.json");
    const table = JSON.parse(readFileSync(path, "utf8")) as import("./store.ts").BotRecord[];
    const chief = table.find(b => b.id === root.id)!;
    expect(chief.pinnedMainThreadId).toBe(root.threadId);
    chief.tasks!.find(t => t.threadId === root.threadId)!.outside = true;
    writeFileSync(path, JSON.stringify(table));
  };
  await restart(seed);
  await send(root.id, "Use only the fixture.");
  const token = await tokenFor(root.threadId);
  await operate(token);
  const assignment = await handOn(token, peer.id);
  expect(assignment.level).toBe("full");
  await operate(await tokenFor(assignment.threadId));
  expectMode(assignment.threadId, "scoped");
  const table = JSON.parse(readFileSync(file("bots.json"), "utf8")) as import("./store.ts").BotRecord[];
  expect(table.find(b => b.id === peer.id)?.tasks?.find(t => t.threadId === assignment.threadId)?.approvalMode).toBe("ask");
  expect(table.find(b => b.id === root.id)?.tasks?.find(t => t.threadId === root.threadId)?.outside).toBe(true);
  finish(assignment.threadId);
  finish(root.threadId);
}, 65_000);

it("T02 同窗翻篇保留消息，旧轮次失效，新请求恢复设备资格", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Keep chat" })).bot;
  const thread = bot.threadId;
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true });
  await send(bot.id, "Earlier owner message");
  const old = await tokenFor(thread);
  finish(thread);
  await expect.poll(() => rows().find(n => n.botId === bot.id)?.status, { timeout: 12_000 }).toBe("completed");
  next(thread);
  await send(bot.id, "Stop this turn");
  await tokenFor(thread);
  await api("POST", "/api/bots/" + bot.id + "/interrupt", { threadId: thread });
  next(thread);
  await restart();
  await send(bot.id, "Continue here");
  await tokenFor(thread);
  expectMode(thread);
  const resumed = JSON.parse(readFileSync(file(thread + ".json"), "utf8"));
  expect(resumed.argv.includes("--resume") || JSON.stringify(resumed.prompt).includes("Earlier owner message")).toBe(true);
  finish(thread);
  await expect.poll(() => rows().at(-1)?.status, { timeout: 12_000 }).toBe("completed");
  const reset = await api("POST", "/api/bots/" + bot.id + "/start-fresh", { threadId: thread });
  expect(reset).toMatchObject({ threadId: thread, message: { compaction: { fresh: true } } });
  next(thread);
  await send(bot.id, "Fresh message");
  const current = await tokenFor(thread);
  expect(current).not.toBe(old);
  await operate(current);
  const history = await api("GET", "/api/threads/" + thread + "/messages?limit=80");
  expect(history.messages.map((m: { text?: string }) => m.text)).toEqual(expect.arrayContaining(["Earlier owner message", "Fresh message"]));
  expect(readFileSync(file(thread + ".json"), "utf8").includes("Earlier owner message")).toBe(false);
  finish(thread);
}, 50_000);

it("旧任务没有设备收据，重启后全权专员与主窗口仍沿用自身审批配置", async () => {
  const root = (await api("POST", "/api/bots", { name: "Main" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Worker" })).bot;
  deviceGrant({ botId: peer.id });
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  await send(root.id, "Continue this earlier job");
  const task = await handOn(await tokenFor(root.threadId), peer.id);
  await tokenFor(task.threadId);
  finish(root.threadId);
  await expect.poll(() => rows().find(n => n.id === task.rootId)?.status, { timeout: 15_000 }).toBe("waiting");
  next(root.threadId);
  next(task.threadId);
  await restart(() => {
    rmSync(file("owner-tasks.json"));
    const db = new DatabaseSync(file("runtime.db"));
    try { db.prepare("UPDATE assignments SET json=json_set(json,'$.level','ask') WHERE root_id=?").run(task.rootId); }
    finally { db.close(); }
  });
  for (const thread of [task.threadId, root.threadId]) {
    expect((await devices(await tokenFor(thread))).computers).toEqual([]);
    expectMode(thread, thread === task.threadId ? "scoped" : true);
    finish(thread);
  }
}, 65_000);

it.each(["manual", "schedule", "startup"])("%s 主人例行任务及两级派单均保留全权并可操作共享电脑", async kind => {
  const make = async (name: string) => (await api("POST", "/api/bots", { name })).bot;
  const root = await make("Routine"), peer = await make("Worker"), last = await make("Helper");
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  const { routine } = await api("POST", "/api/routines", { name: "Job", botId: root.id, prompt: "Check the fixture.",
    runOnStartup: kind === "startup", schedule: kind === "schedule" ? { type: "once", at: Date.now() + 2000 }
      : { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  deviceGrant({ routineId: routine.id }, "agents:coordinate_bots");
  deviceGrant({ botId: peer.id }, "agents:coordinate_bots", "mcp:agents:propose_profile");
  deviceGrant({ botId: last.id }, "mcp:agents:propose_profile", "mcp:agents:trigger", "mcp:agents:delete_trigger");
  if (kind === "manual") await api("POST", "/api/routines/" + routine.id + "/run");
  if (kind === "startup") await restart(() => rmSync(file("owner-routines.json"), { force: true }));
  const current = () => rows().find(n => n.botId === root.id);
  await expect.poll(current, { timeout: 15_000 }).toBeTruthy();
  const thread = current()!.threadId;
  let token = await tokenFor(thread);
  expectMode(thread, "scoped");
  expectSharedPrompt(thread, false);
  expect((await api("GET", "/api/routines")).runs.find((r: {routineId: string}) => r.routineId === routine.id).triggerSource).toBe(kind);
  await operate(token);
  for (const bot of [peer, last]) {
    const job = await handOn(token, bot.id);
    expect(job.level).toBe("full");
    token = await tokenFor(job.threadId);
    expectMode(job.threadId, "scoped");
    expectSharedPrompt(job.threadId, false);
    await operate(token);
    await changeSelf(token, bot.id, job.threadId);
    if (bot === last) {
      const sender = { fromBotId: bot.id, fromThreadId: job.threadId };
      const path = "/api/internal/trigger-requests";
      const made = await api("POST", path, { ...sender, action: "create", kind: "schedule",
        routine: { name: "Fixture", instructions: "Verify", schedule: { type: "interval", everyMinutes: 60 } } }, token);
      expect(made.state).toBe("applied");
      const saved = (await api("GET", "/api/routines")).routines.find((r: { id: string }) => r.id === made.result.resultId);
      expect(routineAuthors().authored(made.result.resultId, saved)).toBe(true);
      expect((await api("POST", path, { ...sender, action: "delete", triggerId: made.result.resultId }, token)).state).toBe("applied");
    }
  }
  for (const node of rows()) finish(node.threadId);
}, 55_000);

const authorFile = () => existsSync(file("owner-routines.json")) ? readFileSync(file("owner-routines.json"), "utf8") : null;
const routineAuthors = () => createCloudRoutineAuthors(file("owner-routines.json"));
const scheduleRequest = (fromBotId: string, fromThreadId: string) => ({
  fromBotId, fromThreadId, action: "create", kind: "schedule",
  routine: { name: "Second check", instructions: "Check again.", schedule: { type: "interval", everyMinutes: 60 } },
});

it("主人回报续跑更新和新建定时任务，按时运行后首轮、回报续跑和两次派单都能操作共享电脑", async () => {
  const make = async (name: string) => (await api("POST", "/api/bots", { name })).bot;
  const root = await make("Chief"), reporter = await make("Reporter"), first = await make("First"), last = await make("Last");
  await api("PATCH", "/api/bots/" + root.id, { chiefOfStaff: true, singleWindowMode: true });
  const { routine } = await api("POST", "/api/routines", { name: "Original", botId: root.id, prompt: "Original instructions.",
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  grantFixture(fixture.info.dataDir, { botId: reporter.id }, ["mcp:agents:list_room_targets"]);
  deviceGrant({ routineId: routine.id }, "agents:coordinate_bots");
  for (const bot of [first, last]) deviceGrant({ botId: bot.id });
  expect(routineAuthors().authored(routine.id, routine)).toBe(true);
  const resume = async (thread: string, job: Awaited<ReturnType<typeof handOn>>) => {
    finish(thread);
    const parent = () => rows().find(n => n.id === job.rootId);
    await expect.poll(() => parent()?.status, { timeout: 12_000 }).toBe("waiting");
    next(thread);
    finish(job.threadId);
    const token = await tokenFor(thread);
    expect(parent()).toMatchObject({ executions: 2, status: "running" });
    return token;
  };
  await send(root.id, "Get a report, then revise the schedule.");
  const report = await handOn(await tokenFor(root.threadId), reporter.id);
  await tokenFor(report.threadId);
  const resumed = await resume(root.threadId, report);
  const path = "/api/internal/trigger-requests";
  const updated = await api("POST", path, { fromBotId: root.id, fromThreadId: root.threadId,
    action: "update", triggerId: routine.id, changes: { instructions: "Delegate the check.",
      schedule: { type: "once", at: new Date(Date.now() + 3500).toISOString() } } }, resumed, 201);
  expect(updated).toMatchObject({ state: "applied", result: { resultId: routine.id } });
  const created = await api("POST", path, scheduleRequest(root.id, root.threadId), resumed, 201);
  expect(created.state).toBe("applied");
  const saved = (await api("GET", "/api/routines")).routines;
  const authors = routineAuthors();
  expect(authors.authored(routine.id, routine)).toBe(false);
  for (const id of [routine.id, created.result.resultId]) {
    const current = saved.find((r: { id: string }) => r.id === id);
    expect(current).toBeDefined();
    expect.soft(authors.authored(id, current), id).toBe(true);
  }
  finish(root.threadId);
  await expect.poll(() => rows().find(n => n.id === report.rootId)?.status, { timeout: 12_000 }).toBe("completed");
  next(root.threadId);
  const run = async () => (await api("GET", "/api/routines")).runs.find((r: { routineId: string }) => r.routineId === routine.id);
  await expect.poll(run, { timeout: 15_000 }).toMatchObject({ triggerSource: "schedule" });
  const thread = (await run()).threadId;
  const initial = await tokenFor(thread);
  await operate(initial);
  const job = await handOn(initial, first.id);
  await operate(await tokenFor(job.threadId));
  const again = await resume(thread, job);
  await operate(again);
  const second = await handOn(again, last.id);
  await operate(await tokenFor(second.threadId));
  finish(second.threadId);
  finish(thread);
}, 70_000);

async function expectNoRoutineAccess(botId: string, thread: string) {
  const token = await tokenFor(thread);
  const before = authorFile();
  expect((await devices(token)).computers).toEqual([]);
  await api("POST", "/api/internal/shared-computers", { action: "list_files", computer_id: computer, folder_id: folder }, token, 403);
  expect(await api("POST", "/api/internal/trigger-requests", scheduleRequest(botId, thread), token, 403))
    .toMatchObject({ code: "owner-required" });
  expect(authorFile()).toBe(before);
}

it("后台主动任务重启后不能登记主人定时任务或使用共享电脑", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Background worker" })).bot;
  deviceGrant({ botId: bot.id }, "mcp:agents:trigger");
  await send(bot.id, "Resume background work.");
  await tokenFor(bot.threadId);
  next(bot.threadId);
  await restart(() => {
    const db = new DatabaseSync(file("runtime.db"));
    try {
      expect(db.prepare("UPDATE assignments SET json=json_set(json,'$.proactiveExecutor',json('true')) WHERE root_id=?")
        .run(rows()[0]!.rootId).changes).toBe(1);
    } finally { db.close(); }
  });
  await expectNoRoutineAccess(bot.id, bot.threadId);
  expect(rows()[0]?.proactiveExecutor).toBe(true);
  finish(bot.threadId);
}, 45_000);

it("定时任务根对话翻篇后，专员不能再操作共享电脑", async () => {
  const root = (await api("POST", "/api/bots", { name: "Routine" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Worker" })).bot;
  grantFixture(fixture.info.dataDir, { botId: root.id }, ["agents:coordinate_bots"]);
  deviceGrant({ botId: peer.id });
  await api("POST", "/api/routines", { name: "Job", botId: root.id, prompt: "Check the fixture.",
    schedule: { type: "once", at: Date.now() + 1500 } });
  const current = () => rows().find(n => n.botId === root.id);
  await expect.poll(current, { timeout: 15_000 }).toBeTruthy();
  const threadId = current()!.threadId;
  const job = await handOn(await tokenFor(threadId), peer.id);
  const token = await tokenFor(job.threadId);
  finish(threadId);
  await expect.poll(() => current()?.status, { timeout: 12_000 }).toBe("waiting");
  await operate(token);
  await api("POST", "/api/bots/" + root.id + "/start-fresh", { threadId });
  expect(await devices(token)).toMatchObject({ computers: [], code: "inactive" });
  expect(await api("POST", "/api/internal/shared-computers", {
    action: "list_files", computer_id: computer, folder_id: folder,
  }, token, 403)).toMatchObject({ error: "Computer outside turn access" });
  finish(job.threadId);
}, 45_000);

it("非主人编写的例行任务和下游派单不能借用共享电脑", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Other" })).bot;
  const peer = (await api("POST", "/api/bots", { name: "Worker" })).bot;
  deviceGrant({ botId: bot.id }, "agents:coordinate_bots");
  deviceGrant({ botId: peer.id });
  const { routine } = await api("POST", "/api/routines", { name: "Other", botId: bot.id, prompt: "Check.",
    runOnStartup: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  await restart(() => {
    const authors = createCloudRoutineAuthors(file("owner-routines.json"));
    authors.forget(routine.id);
    authors.wrote(routine.id, CLOUD_OUTSIDE_KEY);
  });
  await expect.poll(() => rows()[0], { timeout: 15_000 }).toBeTruthy();
  const thread = rows()[0]!.threadId;
  const token = await tokenFor(thread);
  expectMode(thread, "scoped");
  expect((await devices(token)).computers).toEqual([]);
  const job = await handOn(token, peer.id);
  await expectNoAgents();
  finish(job.threadId);
  finish(thread);
}, 45_000);

it("升级前线程和主窗口均能检索，明确外部行不能搜索或按 ID 读取", async () => {
  const bot = (await api("POST", "/api/bots", { name: "History" })).bot;
  grantFixture(fixture.info.dataDir, { botId: bot.id }, ["mcp:agents:session_search"]);
  await send(bot.id, "historyneedle archive");
  await tokenFor(bot.threadId);
  finish(bot.threadId);
  await expect.poll(() => rows()[0]?.status, { timeout: 12_000 }).toBe("completed");
  const main = (await api("POST", "/api/bots/" + bot.id + "/tasks", { title: "Main" })).task.threadId;
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true, pinnedMainThreadId: main });
  await send(bot.id, "historyneedle external", main);
  await tokenFor(main);
  finish(main);
  await expect.poll(() => rows().find(n => n.threadId === main)?.status, { timeout: 12_000 }).toBe("completed");
  next(main);
  let external = "";
  await restart(() => {
    rmSync(file("owner-contexts-v2.json"));
    const db = new DatabaseSync(file("messages.db"));
    try {
      const row = db.prepare("UPDATE messages SET json=json_set(json,'$.webhookPost',json('true'),'$.text',?), text=?, search_text=? WHERE thread_id=? AND role='user' RETURNING id")
        .get("historyneedle hiddenpayload", "historyneedle hiddenpayload", "historyneedle hiddenpayload", main);
      external = String(row!.id);
    } finally { db.close(); }
  });
  await send(bot.id, "historyneedle current", main);
  const token = await tokenFor(main);
  expectMode(main);
  const { hits } = await api("GET", "/api/internal/session-search?fromBotId=" + bot.id + "&q=historyneedle", undefined, token);
  expect(new Set(hits.map((h: { threadId: string }) => h.threadId))).toEqual(new Set([bot.threadId, main]));
  expect(hits.some((h: { messageId: string }) => h.messageId === external)).toBe(false);
  expect(JSON.stringify(hits)).not.toContain("hiddenpayload");
  await api("GET", "/api/internal/session-read?fromBotId=" + bot.id + "&threadId=" + main + "&messageId=" + external, undefined, token, 404);
  finish(main);
}, 55_000);

it("个人工作区的后台事件不挂载工具，主人后续对话恢复全权", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Hook" })).bot;
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true });
  const hook = await api("POST", "/api/webhooks", { name: "Fixture", prompt: "Read this", botId: bot.id });
  const url = new URL(fixture.info.url);
  url.port = String(Number(url.port) + 1);
  url.pathname = "/hooks/" + hook.webhook.endpointId + "/" + encodeURIComponent(hook.credential.secret);
  const event = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"fixturepayload"}' });
  expect(event.status).toBe(202);
  await expect.poll(() => rows()[0], { timeout: 15_000 }).toBeTruthy();
  const thread = rows()[0]!.threadId;
  await expectNoAgents();
  finish(thread);
  await expect.poll(() => rows()[0]?.status, { timeout: 12_000 }).toBe("completed");
  await send(bot.id, "Owner followup", bot.threadId);
  await tokenFor(bot.threadId);
  expectMode(bot.threadId);
  finish(bot.threadId);
}, 45_000);

it("T17 无关长任务运行时主人可修改闲置专员配置", async () => {
  const busy = (await api("POST", "/api/bots", { name: "Rendering" })).bot;
  const idle = (await api("POST", "/api/bots", { name: "Idle" })).bot;
  deviceGrant({ botId: busy.id });
  await send(busy.id, "Work in fixture");
  const token = await tokenFor(busy.threadId);
  const path = "/api/bots/" + idle.id;
  const task = path + "/tasks/" + idle.threadId;
  await api("PATCH", task, { approvalMode: "ask" });
  const unpaired = (url: string, body: unknown) => fetch(fixture.info.url + url, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  for (const body of [{ approvalMode: "full" }, { approvalMode: "auto" }, { refreshPermissions: true }]) {
    expect((await unpaired(task, body)).status).toBe(409);
  }
  expect((await unpaired(path, { alwaysAllow: ["fixture"] })).status).toBe(409);
  expect((await unpaired(path, { approvalMode: "full", applyToAllThreads: true })).status).toBe(409);
  await api("PATCH", task, { refreshPermissions: true });
  const renamed = await api("PATCH", "/api/bots/" + busy.id, { name: "Working", description: "Still busy" });
  expect(renamed.bot.name).toBe("Working");
  const changed = await api("PATCH", "/api/bots/" + idle.id, {
    name: "Reader", description: "Test", modelSelection: idle.modelSelection, toolScope: { deny: ["mcp:vps:*"] },
  });
  expect((await unpaired(path, { toolScope: null })).status).toBe(409);
  expect(changed.bot).toMatchObject({ name: "Reader", description: "Test", toolScope: { deny: ["mcp:vps:*"] } });
  await operate(token);
  finish(busy.threadId);
}, 40_000);

it("重复启动仅清理可验证的主人主对话误标并保留原记录", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Version fixture" })).bot;
  const thread = bot.threadId;
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true });
  const task = () => {
    const bots = JSON.parse(readFileSync(file("bots.json"), "utf8")) as import("./store.ts").BotRecord[];
    return { bots, row: bots.find(b => b.id === bot.id)!.tasks!.find(t => t.threadId === thread)! };
  };
  const path = "/api/threads/" + thread + "/messages?limit=80";
  const history = async () => (await api("GET", path)).messages.filter((m: { role: string }) => m.role === "user");
  await send(bot.id, "Keep this message");
  await operate(await tokenFor(thread));
  finish(thread);
  await expect.poll(() => rows().find(n => n.botId === bot.id)?.status, { timeout: 12_000 }).toBe("completed");
  const original = await history();
  expect(original).toHaveLength(1);
  const mark = () => {
    const { bots, row } = task();
    row.outside = true;
    writeFileSync(file("bots.json"), JSON.stringify(bots));
  };
  const versions = process.env.DORO_PREVIOUS_ROOT ? ["previous", "off", "current", "current"] as const : ["off", "current", "current"] as const;
  for (const [j, version] of versions.entries()) {
    await restart(j === 0 ? mark : undefined, version === "current" ? undefined : version);
    expect(task().row.outside).toBe(version === "current" ? undefined : true);
    expect(await history()).toEqual(original);
    if (version === "off") {
      next(thread);
      await send(bot.id, "Check old decision");
      expect((await devices(await tokenFor(thread))).computers).toEqual([]);
      finish(thread);
      await expect.poll(() => rows().filter(n => n.botId === bot.id && n.status === "completed").length, { timeout: 12_000 }).toBe(2);
      const after = await history();
      expect(after).toHaveLength(2);
      original.push(after[1]);
    }
  }
  next(thread);
  await send(bot.id, "New verified request");
  await operate(await tokenFor(thread));
  expect(task().row.outside).toBeUndefined();
  finish(thread);
}, 100_000);

async function pinnedOwner() {
  const bot = (await api("POST", "/api/bots", { name: "主控" })).bot;
  const thread = bot.threadId;
  await api("PATCH", "/api/bots/" + bot.id, { chiefOfStaff: true, singleWindowMode: true });
  const task = () => (JSON.parse(readFileSync(file("bots.json"), "utf8")) as import("./store.ts").BotRecord[])
    .find(b => b.id === bot.id)!.tasks!.find(t => t.threadId === thread)!;
  const settled = async () => {
    finish(thread);
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((b: { id: string }) => b.id === bot.id).busy, { timeout: 15_000 }).toBeFalsy();
    next(thread);
  };
  await send(bot.id, "第一轮主人请求", thread);
  const token = await tokenFor(thread);
  await operate(token);
  await settled();
  return { bot, thread, token, settled, task };
}

it("续接 T01 配对主人、专员确认和主人追问隔离凭据，确认没有主人设备权限，重启纠偏", async () => {
  const { bot, thread, token, settled, task } = await pinnedOwner();
  const cursors = task().resumeCursors;
  expect(Object.keys(cursors ?? {})).not.toHaveLength(0);
  const peer = (await api("POST", "/api/bots", { name: "专员" })).bot;
  grantFixture(fixture.info.dataDir, { botId: peer.id }, ["mcp:agents:request_credential"]);
  grantFixture(fixture.info.dataDir, { botId: bot.id }, ["mcp:agents:list_room_targets"]);
  await send(peer.id, "申请登录模拟站点");
  await api("POST", "/api/internal/request-credential", { fromBotId: peer.id, fromThreadId: peer.threadId, label: "模拟站点", reason: "测试确认", delivery: "ref" }, await tokenFor(peer.threadId));
  const notice = await tokenFor(thread);
  expect((await devices(notice)).computers).toEqual([]);
  expect(notice).not.toBe(token);
  expect(task().resumeCursors).toEqual(cursors);
  finish(peer.threadId);
  await settled();
  await send(bot.id, "接着第一轮说", thread);
  await operate(await tokenFor(thread));
  await settled();
  const lines = (await api("GET", "/api/threads/" + thread + "/messages?limit=80")).messages as import("./store.ts").Message[];
  expect(lines.some(m => m.peerAsk?.incident?.threadId === peer.threadId)).toBe(true);
  const path = file("owner-contexts-v2.json");
  const boundary = () => JSON.parse(readFileSync(path, "utf8")).contexts.find(([id]: string[]) => id === thread)?.[1];
  expect(boundary()?.first).toBeUndefined();
  await restart(() => {
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.contexts = [[thread, { lane: "owner", mixed: true, first: lines.find(m => m.text === "接着第一轮说")!.id, external: true }]];
    writeFileSync(path, JSON.stringify(data));
  });
  expect(boundary()).toBeUndefined();
}, 65_000);

it("续接 T02 主窗口派单回报沿用主人凭据，轮次结束立即失效", async () => {
  const { bot, thread, token, settled } = await pinnedOwner();
  const peer = (await api("POST", "/api/bots", { name: "复核" })).bot;
  grantFixture(fixture.info.dataDir, { botId: peer.id }, ["mcp:agents:list_room_targets"]);
  await send(bot.id, "请复核", thread);
  expect(await tokenFor(thread) === token).toBe(true);
  const assignment = await handOn(token, peer.id);
  await tokenFor(assignment.threadId);
  finish(thread);
  await expect.poll(() => rows().find(n => n.id === assignment.rootId)?.status, { timeout: 15_000 }).toBe("waiting");
  next(thread);
  finish(assignment.threadId);
  expect(await tokenFor(thread) === token).toBe(true);
  await operate(token);
  await settled();
  await api("GET", "/api/internal/agents", undefined, token, 401);
}, 60_000);

it("续接 T03 主窗口工具范围或审批变化时轮换凭据", async () => {
  const { bot, thread, token, settled } = await pinnedOwner();
  await api("PATCH", "/api/bots/" + bot.id, { toolScope: { deny: ["mcp:vps:*"] } });
  await send(bot.id, "范围已变", thread);
  const changed = await tokenFor(thread);
  expect(changed === token).toBe(false);
  await settled();
  await api("PATCH", "/api/bots/" + bot.id + "/tasks/" + thread, { approvalMode: "ask" });
  await send(bot.id, "审批已变", thread);
  expect(await tokenFor(thread) === changed).toBe(false);
  finish(thread);
}, 55_000);
