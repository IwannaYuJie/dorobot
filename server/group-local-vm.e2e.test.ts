import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic.ts";
import { cloudHomePrompt, PROFILE_PROMPT, SIGN_IN_PROMPT } from "./system-prompt.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { CONTROL_BUSY, CONTROL_REFUSAL_PLAIN, controlRefusal, createControlClient } from "./control-client.ts";
import { freePortBlock } from "./testing/ports.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { appHandsItOver } from "./testing/your-computer.ts";
import { THIS_COMPUTER_NOT_READY } from "../shared/your-computer.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CALL_WAIT_MS = 3_000;
let child: ChildProcess;
let startServer: (computerWaitMaxMs?: number) => Promise<void>;
let fixtureHome = "";
let base = "";
let stateFile = "";
let dumpFile = "";
let finishFile = "";
let cuaDescriptor = "";
let stderr = "";
let vpsServer: Server;
let vpsRow: { id: string; name: string; state: string } | null = null;
let allowVpsCreation = false;
const vpsCalls: Array<{ method: string; path: string }> = [];
const vpsPrompts: Array<Record<string, unknown>> = [];
const vmState = (state: Record<string, unknown> = {}) => writeFileAtomic(stateFile, JSON.stringify(state));
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await r.json() as any;
  expect(r.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};
async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const end = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= end) throw new Error(`Fixture wait expired: ${JSON.stringify(value)}\n${stderr}`);
    await new Promise(r => setTimeout(r, 40));
  }
}
// A poll can land mid-write (macOS CI read truncated JSON): a parse error means "not yet".
type DesktopDump = { systemPrompt: string; mcpConfig: { mcpServers: { computer?: unknown } } | null };
const dump = () => until<DesktopDump | null>(() => {
  if (!existsSync(dumpFile)) return null;
  try { return JSON.parse(readFileSync(dumpFile, "utf8")); } catch { return null; }
}, Boolean).then(sent => sent!);
const activityRows = async (threadId: string, text: string) => (await api("GET", `/api/threads/${threadId}/messages`)).messages
  .filter((message: any) => message.tool?.name?.includes(text)).length;
// The seeded Chief answers a failed run with a Problems to look at turn on this same engine, and that turn writes the dump.
async function stepDownSeededChief() {
  const seeded = (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.chiefOfStaff);
  if (seeded) await api("PATCH", `/api/bots/${seeded.id}`, { chiefOfStaff: false });
}
const idle = (botId: string) => until(() => api("GET", "/api/bots?messages=0"), s => !s.bots.find((b: any) => b.id === botId)?.busy);
const computer = (d: any) => d.mcpConfig.mcpServers.computer;
const gate = (c: any) => fetch(c.env.OMB_CONTROL_URL, { headers: { authorization: `Bearer ${c.env.OMB_CONTROL_TOKEN}` } });
const check = (c: any) => createControlClient({ url: c.env.OMB_CONTROL_URL, token: c.env.OMB_CONTROL_TOKEN }).state(true);
// The runtime outcome of the thread's latest coordinated turn, once it has one.
const threadOutcome = (threadId: string) => until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.threadId === threadId)?.outcome,
  Boolean);

beforeAll(async () => {
  fixtureHome = mkdtempSync(join(tmpdir(), "omb-group-vm-"));
  stateFile = join(fixtureHome, "vm.json");
  dumpFile = join(fixtureHome, "dump.json");
  finishFile = join(fixtureHome, "finish");
  cuaDescriptor = join(fixtureHome, "user-data", "cua-connection.json");
  vmState();
  const data = join(fixtureHome, "data");
  const ui = join(fixtureHome, "static");
  mkdirSync(data); mkdirSync(join(ui, "assets"), { recursive: true });
  writeFileSync(join(ui, "index.html"), "<title>Isolated VM routing</title>");
  writeFileSync(join(ui, "assets", "test.css"), "body{}");
  vpsServer = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://box.fixture").pathname;
    vpsCalls.push({ method: req.method ?? "GET", path });
    res.setHeader("content-type", "application/json");
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (path === "/sandboxes" && req.method === "POST") {
      if (!allowVpsCreation) { res.statusCode = 409; return res.end(JSON.stringify({ error: "Unexpected VPS creation in routing fixture" })); }
      vpsRow = { id: "bx_23456789", name: body.name ?? "fixture-new-box", state: "idle" };
      return res.end(JSON.stringify({ sandbox: vpsRow }));
    }
    if (path === "/sandboxes") return res.end(JSON.stringify({ sandboxes: vpsRow ? [vpsRow] : [] }));
    if (/^\/sandboxes\/bx_[^/]+$/.test(path)) {
      if (req.method === "DELETE") { vpsRow = null; return res.end("{}"); }
      if (!vpsRow) res.statusCode = 404;
      else if (req.method === "PATCH" && body.name) vpsRow.name = body.name;
      return res.end(JSON.stringify(vpsRow ? { sandbox: vpsRow } : { error: "missing" }));
    }
    if (path.endsWith("/desktop")) return res.end(JSON.stringify({ desktopUrl: "https://desktop.fixture.invalid/" }));
    if (path.endsWith("/resume") && vpsRow) { vpsRow.state = "idle"; return res.end("{}"); }
    // Remote agent: no turn may ever be handed to it.
    if (path.endsWith("/prompt") && req.method === "POST") {
      vpsPrompts.push(body);
      return res.end(JSON.stringify({ promptRun: { id: "fixture-prompt" } }));
    }
    return res.end("{}");
  });
  await new Promise<void>(resolve => vpsServer.listen(0, "127.0.0.1", resolve));
  const vpsPort = (vpsServer.address() as { port: number }).port;
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: {
    driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") },
    environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: dumpFile, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile },
  } } }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  startServer = async (computerWaitMaxMs) => {
    // Started as the desktop app starts its own server, which hears the app's driver record over its parent port.
    child = spawn(process.execPath, ["--import", pathToFileURL(join(ROOT, "server/testing/group-local-vm-hooks.mjs")).href,
      "--import", pathToFileURL(join(ROOT, "server/testing/desktop-parent.mjs")).href, join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: {
        PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: fixtureHome, USERPROFILE: fixtureHome, OMB_DATA_DIR: data,
        APPDATA: join(fixtureHome, "appdata"), LOCALAPPDATA: join(fixtureHome, "localappdata"),
        TEMP: fixtureHome, TMP: fixtureHome, TMPDIR: fixtureHome,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_STATIC_DIR: ui, OMB_TEST_VM_STATE: stateFile,
        OMB_TEST_VPS_API: `http://127.0.0.1:${vpsPort}`,
        ...(computerWaitMaxMs ? { OMB_COMPUTER_WAIT_MAX_MS: String(computerWaitMaxMs) } : {}),
        OMB_COMPUTER_CALL_WAIT_MS: String(CALL_WAIT_MS),
        OMB_USER_DATA: join(fixtureHome, "user-data"), OMB_TEST_DESKTOP_CUA_CONNECTION: cuaDescriptor,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", () => {});
    child.stderr!.on("data", c => { stderr += c; });
    await until(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
    }, Boolean);

  };
  await startServer();
  await stepDownSeededChief();
});
afterAll(async () => {
  if (stateFile) vmState();
  if (finishFile) writeFileSync(finishFile, "finish");
  await waitForExit(child, { signal: "SIGTERM" });
  if (vpsServer) await new Promise<void>(resolve => vpsServer.close(() => resolve()));
  if (fixtureHome) await removeTempDir(fixtureHome);
});
const rooms = new Map<string, string[]>();
async function cleanupRooms() {
  const pending = [...rooms];
  rooms.clear();
  const errors: unknown[] = [];
  const attempt = async (operation: () => unknown | Promise<unknown>) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  // Stop before releasing shared gates, or a cancelled setup dispatches as the next test reuses the files.
  for (const [id, members] of pending) {
    await attempt(() => stop(id));
    for (const member of members) await attempt(() => interrupt(member));
  }
  await attempt(() => vmState());
  await attempt(() => writeFileSync(finishFile, "finish"));
  for (const [id, members] of pending) {
    for (const botId of members) await attempt(() => idle(botId));
    await attempt(() => api("DELETE", `/api/groups/${id}`));
    for (const botId of members) await attempt(() => api("DELETE", `/api/bots/${botId}`));
  }
  if (errors.length) throw new AggregateError(errors, "Fixture room cleanup failed");
}
afterEach(cleanupRooms);
async function desktopChief(options: { name: string; computer?: string; browser?: boolean }) {
  const { bot } = await api("POST", "/api/bots", options);
  await api("PATCH", `/api/bots/${bot.id}`, { section: bot.id, chiefOfStaff: true });
  return { bot };
}
const direct = (id: string) => api("POST", `/api/bots/${id}/messages`, { text: "Reply once." });
const interrupt = (id: string) => api("POST", `/api/bots/${id}/interrupt`, {});
async function room() {
  vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
  const bots = [];
  for (const name of ["VM lead", "VM worker"]) {
    const { bot } = await desktopChief({ name });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm" });
    bots.push(bot);
  }
  const { group } = await api("POST", "/api/groups", { name: "Fixture VM room", memberIds: bots.map(b => b.id),
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } });
  rooms.set(group.id, bots.map(bot => bot.id));
  return { bots, group };
}
const send = (id: string) => api("POST", `/api/groups/${id}/messages`, { text: "Reply once." });
const stop = (id: string) => api("POST", `/api/groups/${id}/interrupt`, {});

it.each(["vm", "local", "cloud"])("keeps the speaker's %s desktop out of rooms", async destination => {
  const { bots, group } = await room();
  await api("PATCH", `/api/bots/${bots[0].id}`, { computer: destination });
  rmSync(stateFile + ".entered", { force: true });
  vpsCalls.length = 0;
  await send(group.id);
  const sent = await dump();
  expect(sent.mcpConfig?.mcpServers.computer).toBeUndefined();
  expect(sent.systemPrompt).not.toContain("a shared, isolated Cua sandbox");
  expect(existsSync(stateFile + ".entered")).toBe(false);
  expect(vpsCalls).toEqual([]);
  await stop(group.id);
  await idle(bots[0].id);
});

it.each([false, true])("keeps one sign-in policy beside the VM (after room turn: %s)", async afterRoom => {
  const { bots, group } = await room();
  const bot = bots[0];
  try {
    await api("PATCH", "/api/config", { features: { skillAuthoring: false }, browserEngine: { engine: "chrome" } });
    if (afterRoom) {
      await send(group.id);
      const isolated = await dump();
      expect(isolated.mcpConfig?.mcpServers.computer).toBeUndefined();
      expect(isolated.systemPrompt).not.toContain("a shared, isolated Cua sandbox");
      await stop(group.id);
      await idle(bot.id);
      rmSync(dumpFile, { force: true });
    }
    await direct(bot.id);
    const { systemPrompt } = await dump() as { systemPrompt: string };
    expect(systemPrompt).toContain("a shared, isolated Cua sandbox");
    expect(systemPrompt).toContain("a real Chrome");
    expect(systemPrompt.split(SIGN_IN_PROMPT)).toHaveLength(2);
    expect(systemPrompt).toContain(PROFILE_PROMPT.trim());
    expect(systemPrompt).not.toContain("If the user sends /learn");
  } finally {
    writeFileSync(finishFile, "finish");
    await idle(bot.id);
    await api("PATCH", "/api/config", { features: { skillAuthoring: true }, browserEngine: { engine: "agent-browser" } });
  }
});

describe("Local VM stop and resume", () => {
  it("stops an idle shared VM without deleting it, remembers why across restart, and starts it again", async () => {
    vmState({ containers: ["shared"], idleMs: 300 });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", idleTimeoutMinutes: 5 } });
    const { bot } = await desktopChief({ name: "Resume fixture", computer: "vm" });
    await until(() => api("GET", "/api/local-computer"), s => s.container === "stopped");
    expect((await api("GET", "/api/local-computer")).stop_reason).toBe("idle");
    const stopped = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stopped.containers).toEqual(["shared"]);
    expect(stopped.actions).toEqual([{ action: "stop", target: "shared" }]);
    vmState({ ...stopped, idleMs: 60_000 });
    await waitForExit(child, { signal: "SIGTERM" });
    await startServer();
    expect((await api("GET", `/api/bots/${bot.id}/local-computer`)).stop_reason).toBe("idle");
    const started = await api("POST", "/api/local-computer/start", {});
    expect(started.ready).toBe(true);
    expect((await api("GET", "/api/local-computer")).stop_reason).toBeNull();
    expect(JSON.parse(readFileSync(stateFile, "utf8")).actions).toEqual([
      { action: "stop", target: "shared" }, { action: "start", target: "shared" },
    ]);
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("resumes an existing per-bot VM even at the instance cap", async () => {
    vmState({ containers: [] });
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 1 } });
    const { bot } = await desktopChief({ name: "Per-bot resume", computer: "vm" });
    await api("POST", `/api/bots/${bot.id}/local-computer/run`, {});
    await api("POST", `/api/bots/${bot.id}/local-computer/stop`, {});
    expect((await api("POST", `/api/bots/${bot.id}/local-computer/start`, {})).ready).toBe(true);
    await api("POST", `/api/bots/${bot.id}/local-computer/stop`, {});
    await api("PATCH", `/api/bots/${bot.id}`, { computer: null, browser: false });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the existing computer." });
    expect(computer(await dump())).toBeTruthy();
    writeFileSync(finishFile, "finish");
    await idle(bot.id);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).actions.map((entry: any) => entry.action)).toEqual([
      "run", "stop", "start", "stop", "start",
    ]);
    await api("DELETE", `/api/bots/${bot.id}`);
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
  });
});

describe("Group Local VM ownership on the real isolated server", () => {
  it("cleans the remaining rooms after one cleanup operation fails", async () => {
    rooms.set("missing-fixture-room", []);
    const current = await room();
    await direct(current.bots[0].id);
    const previous = computer(await dump());
    expect((await gate(previous)).status).toBe(200);

    await expect(cleanupRooms()).rejects.toThrow(AggregateError);
    const state = await api("GET", "/api/bots?messages=0");
    expect(rooms.size).toBe(0);
    expect(state.groups.some((group: any) => group.id === current.group.id)).toBe(false);
    expect(state.bots.some((bot: any) => current.bots.some(member => member.id === bot.id))).toBe(false);
    expect((await gate(previous)).status).toBe(401);
  });

  it("removes an interrupted fixture room before another room takes the shared desktop", async () => {
    const first = await room();
    await direct(first.bots[0].id);
    const previous = computer(await dump());
    expect((await gate(previous)).status).toBe(200);

    await cleanupRooms();
    const state = await api("GET", "/api/bots?messages=0");
    expect(state.groups.some((group: any) => group.id === first.group.id)).toBe(false);
    expect(state.bots.some((bot: any) => first.bots.some(member => member.id === bot.id))).toBe(false);
    expect((await gate(previous)).status).toBe(401);

    const next = await room();
    await direct(next.bots[0].id);
    const current = computer(await dump());
    expect(current.env.OMB_CONTROL_URL).toContain(next.bots[0].id);
    expect((await gate(current)).status).toBe(200);
    expect((await gate(previous)).status).toBe(401);
  });

  it.each([false, true])("provisions concurrent cold pool seats (existing per-bot desktops: %s)", async (existingPerBot) => {
    vmState({ containers: [] });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const bots: any[] = [];
    const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));
    try {
      await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 2 } });
      for (const name of ["Pool first", "Pool second", "Pool waiter"]) {
        const { bot } = await desktopChief({ name });
        await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
        bots.push(bot);
      }
      if (existingPerBot) {
        for (const bot of bots.slice(0, 2)) await api("POST", `/api/bots/${bot.id}/local-computer/run`, {});
        const capped = await fetch(base + `/api/bots/${bots[2].id}/local-computer/run`, {
          method: "POST", headers: { "content-type": "application/json" }, body: "{}",
        });
        expect(capped.status).toBe(409);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "pool", maxInstances: 2 } });
      vmState({ ...readState(), blockedTarget: "pool:0" });
      rmSync(stateFile + ".entered", { force: true });
      await api("POST", `/api/bots/${bots[0].id}/messages`, { text: "Hold the first seat." });
      await until(() => existsSync(stateFile + ".entered") && readFileSync(stateFile + ".entered", "utf8") === "pool:0", Boolean);
      await api("POST", `/api/bots/${bots[1].id}/messages`, { text: "Hold the second seat." });
      const secondComputer = computer(await dump());
      const secondStatus = await api("GET", `/api/bots/${bots[1].id}/local-computer`);
      expect(secondStatus).toMatchObject({ ready: true, target_key: "pool:1" });
      expect(JSON.stringify(secondComputer)).toContain(secondStatus.container_name);
      expect(readState().blockedTarget).toBe("pool:0");
      expect((await gate(secondComputer)).status).toBe(200);

      rmSync(dumpFile, { force: true });
      vmState({ ...readState(), blockedTarget: undefined });
      const firstComputer = computer(await dump());
      const firstStatus = await api("GET", `/api/bots/${bots[0].id}/local-computer`);
      expect(firstStatus).toMatchObject({ ready: true, target_key: "pool:0" });
      expect(JSON.stringify(firstComputer)).toContain(firstStatus.container_name);
      expect((await gate(firstComputer)).status).toBe(200);
      expect(readState().actions.filter((action: any) => action.target.startsWith("pool:"))).toEqual([
        { action: "run", target: "pool:1" }, { action: "run", target: "pool:0" },
      ]);

      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${bots[2].id}/messages`, { text: "Wait for an available seat." });
      const waitingComputer = computer(await dump());
      void gate(waitingComputer).catch(() => undefined);
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return state.bots.find((bot: any) => bot.id === bots[2].id)?.messages
          .some((message: any) => String(message.tool?.name ?? "").startsWith("Waiting for its turn on this computer"));
      }, Boolean);
      const waitingStatus = await api("GET", `/api/bots/${bots[2].id}/local-computer`);
      const holder = waitingStatus.target_key === "pool:0" ? bots[0] : bots[1];
      await api("POST", `/api/bots/${holder.id}/interrupt`, {}); await idle(holder.id);
      expect(JSON.stringify(waitingComputer)).toContain(waitingStatus.container_name);
      expect(readState().containers.filter((key: string) => key.startsWith("pool:")).sort()).toEqual(["pool:0", "pool:1"]);
    } finally {
      vmState({ ...readState(), blockedTarget: undefined });
      writeFileSync(finishFile, "finish");
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();
    }
  }, 45_000);

  it("recovers only previously provisioned Auto VMs after idle removal and server restart, within the instance cap", async () => {
    vmState({ containers: [] });
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 1 } });
    const bots: any[] = [];
    try {
      for (const name of ["Returning VM", "Never had a VM", "Capacity holder"]) {
        const { bot } = await desktopChief({ name });
        await api("PATCH", `/api/bots/${bot.id}`, { browser: false });
        bots.push(bot);
      }
      const [returning, fresh, holder] = bots;
      const created = await api("POST", `/api/bots/${returning.id}/local-computer/run`, {});
      expect(created.workspace_path.startsWith(fixtureHome)).toBe(true);
      const saved = join(created.workspace_path, "saved.txt");
      writeFileSync(saved, "survives idle removal");
      await api("POST", `/api/bots/${returning.id}/local-computer/remove`, {});
      await api("POST", `/api/bots/${holder.id}/local-computer/run`, {});
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();

      const turn = async (bot: any) => {
        rmSync(dumpFile, { force: true });
        rmSync(finishFile, { force: true });
        await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the available computer." });
        const mounted = computer(await dump());
        writeFileSync(finishFile, "finish");
        await idle(bot.id);
        return mounted;
      };
      expect(await turn(returning)).toBeUndefined();
      const before = JSON.parse(readFileSync(stateFile, "utf8")).actions.length;
      await api("POST", `/api/bots/${holder.id}/local-computer/remove`, {});
      rmSync(stateFile + ".entered", { force: true });
      expect(await turn(fresh)).toBeUndefined();
      expect(existsSync(stateFile + ".entered")).toBe(false);
      const recovered = await turn(returning);
      expect(recovered).toBeTruthy();
      expect(JSON.stringify(recovered)).toContain(created.container_name);
      expect(readFileSync(saved, "utf8")).toBe("survives idle removal");
      expect(JSON.parse(readFileSync(stateFile, "utf8")).actions.slice(before)).toEqual([
        { action: "remove", target: `bot:${createHash("sha256").update(holder.id).digest("hex")}` },
        { action: "run", target: created.target_key },
      ]);
    } finally {
      writeFileSync(finishFile, "finish");
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {});
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();
    }
  });

  it("executes and attaches only for the current VM owner, respecting takeover and expiry", async () => {
    const { bots } = await room();
    await direct(bots[0].id);
    const mounted: any = await dump();
    const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const call = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const exec = () => call("/api/internal/vm-exec", { command: "printf fixture" });
    expect((await exec()).status).toBe(200);
    const invocation = JSON.parse(readFileSync(stateFile + ".exec", "utf8"));
    expect(invocation.command).toBe("printf fixture");
    expect(invocation.target.workspaceDir.startsWith(fixtureHome)).toBe(true);
    mkdirSync(invocation.target.workspaceDir, { recursive: true });
    writeFileSync(join(invocation.target.workspaceDir, "report.pdf"), "%PDF-fixture");
    const attach = () => call("/api/internal/attach-file", { path: "/home/cua/workspace/report.pdf" });
    expect((await attach()).status).toBe(200);
    const transcript = await api("GET", `/api/threads/${bots[0].threadId}/messages?limit=50`);
    const message = transcript.messages.find((m: any) => m.attachments?.some((a: any) => a.name === "report.pdf"));
    expect(message.role).toBe("bot");
    expect(message.from).toBeUndefined();
    expect(mounted.mcpConfig.mcpServers.agents.env.OMB_BOT_ID).toBe(bots[0].id);
    expect(mounted.mcpConfig.mcpServers.agents.env.OMB_THREAD_ID).toBe(bots[0].threadId);
    const downloaded = await fetch(base + `/api/threads/${bots[0].threadId}/messages/${message.id}/file`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: message.attachments[0].path }),
    });
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe("%PDF-fixture");
    rmSync(stateFile + ".exec");
    await api("POST", `/api/bots/${bots[0].id}/computer/control`, { action: "take" });
    expect((await exec()).status).toBe(409);
    expect((await attach()).status).toBe(409);
    expect(existsSync(stateFile + ".exec")).toBe(false);
    await api("POST", `/api/bots/${bots[0].id}/computer/control`, { action: "release" });
    vmState({ clockOffset: 31 * 60_000 });
    expect((await exec()).status).toBe(409);
    expect((await attach()).status).toBe(409);
    expect(existsSync(stateFile + ".exec")).toBe(false);
    await interrupt(bots[0].id); await idle(bots[0].id); vmState();
    expect((await exec()).status).toBe(401);
  });

  it("claims an Auto VM on its first shell command without needing a screenshot", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: "Auto VM shell" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { browser: false });
      await api("GET", "/api/local-computer");
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Run a command on the VM" });
      const mounted: any = await dump();
      expect(computer(mounted)).toBeTruthy();
      const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const response = await fetch(base + "/api/internal/vm-exec", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "printf auto" }),
      });
      expect(response.status, await response.text()).toBe(200);
      expect(JSON.parse(readFileSync(stateFile + ".exec", "utf8")).command).toBe("printf auto");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("does not stall an admitted turn waiting for another turn's shared computer", async () => {
    const bots: any[] = [];
    try {
      vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      for (const name of ["Computer holder", "Computer waiter"]) {
        const { bot } = await desktopChief({ name, computer: "vm", browser: false });
        bots.push(bot);
      }
      const count = vpsPrompts.length;
      await api("POST", `/api/bots/${bots[0].id}/messages`, { text: "Hold the shared computer" });
      expect((await gate(computer(await dump()))).status).toBe(200);
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${bots[1].id}/messages`, { text: "Wait for the shared computer" });
      const waiting = gate(computer(await dump()));
      const transcript = () => api("GET", `/api/threads/${bots[1].threadId}/messages?limit=50`);
      await until(transcript, value => JSON.stringify(value).includes("Waiting for"));
      // Only the waiting thread gets the short clock; the holder is deliberately gated.
      vmState({ stallThread: bots[1].threadId });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(JSON.stringify(await transcript())).not.toContain("the turn was stopped");
      const state = await api("GET", "/api/bots?messages=0");
      expect(state.bots.find((bot: any) => bot.id === bots[1].id).busy).toBe(true);
      vmState();
      writeFileSync(finishFile, "finish");
      await idle(bots[0].id);
      await idle(bots[1].id);
      await waiting;
      expect(vpsPrompts.length).toBe(count);
      const settled = await transcript();
      expect(JSON.stringify(settled)).not.toContain("the turn was stopped");
      expect(JSON.stringify(settled)).toContain("reply to:");
    } finally {
      vmState();
      writeFileSync(finishFile, "finish");
      allowVpsCreation = false;
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {});
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      vpsRow = null;
    }
  });

  it.each(["wake", "removed", "missing-auto"])("chat selection starts or provisions a configured cloud computer (%s) only after selecting it", async state => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: "Chat cloud selection" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: state === "missing-auto" ? "browser" : "vm", browser: false });
      vpsRow = { id: "bx_23456789", name: "fixture", state: "archived" };
      allowVpsCreation = true;
      if (state === "missing-auto") { vpsRow = null; vmState({ failed: true }); }
      vpsCalls.length = 0; vpsPrompts.length = 0;
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the cloud VM" });
      const before: any = await dump();
      if (computer(before)) expect((await gate(computer(before))).status).toBe(200);
      const token = before.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const options = await (await fetch(base + "/api/internal/computer/select", { headers: { authorization: `Bearer ${token}` } })).json() as any;
      expect(options.options.find((option: any) => option.surface === "cloud")).toMatchObject({ available: true, ready: false,
        canStart: state !== "missing-auto", canCreate: state === "missing-auto" });
      expect(vpsCalls.every(call => call.method === "GET")).toBe(true);
      const result = await fetch(base + "/api/internal/computer/select", { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ surface: state === "missing-auto" ? "auto" : "cloud" }) });
      expect(await result.json()).toMatchObject({ status: "pending", surface: "cloud" });
      if (computer(before)) expect((await gate(computer(before))).status).toBe(401);
      expect((await fetch(base + "/api/internal/computer/select", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      expect(vpsCalls.every(call => call.method === "GET")).toBe(true);
      if (state === "removed") vpsRow = null;
      const vpsComputer = (sent: any) => computer(sent)?.args?.[1] === "fixture-vps" && /vps-container-mcp/.test(computer(sent).args[0]) && computer(sent).args[2] === "bx_23456789";
      rmSync(dumpFile, { force: true });
      writeFileSync(finishFile, "finish");
      const continued: any = await dump();
      expect(vpsComputer(continued)).toBe(true);
      expect(continued.argv[continued.argv.indexOf("--model") + 1]).toBe(before.argv[before.argv.indexOf("--model") + 1]);
      await idle(bot.id);
      expect(vpsPrompts).toHaveLength(0);
      expect(vpsCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(state === "wake" ? 0 : 1);
      expect(vpsCalls.some(call => call.path.endsWith("/resume"))).toBe(state === "wake");
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Inspect the current page on the same cloud VM" });
      expect(vpsComputer(await dump())).toBe(true);
      await idle(bot.id);
      expect(vpsPrompts).toHaveLength(0);
      expect(vpsCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(state === "wake" ? 0 : 1);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      vpsRow = null;
      allowVpsCreation = false;
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 45_000);

  it("lets a chat tool select Auto, replaces tools after completion, and continues the same user message once", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: "Chat selects computer" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser", browser: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on an available VM and inspect its page title" });
      const before: any = await dump();
      expect(computer(before)).toBeUndefined();
      const token = before.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const call = (method: string, body?: unknown) => fetch(base + "/api/internal/computer/select", { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const available = await (await call("GET")).json() as any;
      expect(available.canSelect).toBe(true);
      expect(available.options.map((option: any) => option.surface)).toEqual(["cloud", "vm", "local", "browser"]);
      expect(before.mcpConfig.mcpServers.agents.env.OMB_CLOUD_HOME).toBe("0");
      expect(before.systemPrompt).not.toContain(cloudHomePrompt(true));
      expect(before.systemPrompt).not.toContain("You run on the user's OMB Cloud");
      expect(available.options).toContainEqual(expect.objectContaining({ surface: "vm", available: true }));
      expect(available.options).toContainEqual(expect.objectContaining({ surface: "cloud", ready: false, canCreate: true }));
      expect(await (await call("POST", { surface: "auto" })).json()).toMatchObject({ status: "pending", surface: "vm" });
      expect((await call("POST", { surface: "cloud" })).status).toBe(409);
      rmSync(dumpFile, { force: true });
      writeFileSync(finishFile, "finish");
      const after: any = await dump();
      expect(computer(after)).toBeTruthy();
      expect(after.systemPrompt).toContain("Local VM");
      expect(after.systemPrompt).not.toContain("call select_computer");
      // The continuation, which may not pick again, is listed the agents tools its request was, select_computer too.
      const agentsTools = (dumped: any) => availableTools(catalogProfileFromEnv(dumped.mcpConfig.mcpServers.agents.env));
      expect(agentsTools(after)).toEqual(agentsTools(before));
      expect(agentsTools(after).map((tool) => tool.name)).toContain("select_computer");
      await idle(bot.id);
      const state = await api("GET", "/api/bots?messages=30");
      const saved = state.bots.find((b: any) => b.id === bot.id);
      expect(saved.tasks.find((task: any) => task.threadId === bot.threadId).surface).toBe("vm");
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
      const swept = (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id);
      expect(swept.tasks.find((task: any) => task.threadId === bot.threadId).surface).toBeUndefined();
      expect(saved.messages.filter((message: any) => message.role === "user" && message.kind === "text")).toHaveLength(1);
      expect((await call("GET")).status).toBe(401);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lets a chat tool's Auto start a stopped private desktop before waking a sleeping cloud computer", async () => {
    vmState({ containers: ["shared"], stopped: ["shared"] }); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: "Chat prefers its desktop" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser", browser: false });
      vpsRow = { id: "bx_23456789", name: "fixture", state: "archived" };
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on an available computer" });
      const token = ((await dump()) as any).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const call = (method: string, body?: unknown) => fetch(base + "/api/internal/computer/select", { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const listed = await (await call("GET")).json() as any, offered = listed.options;
      // Works on Browser with the browser off: chosen, but not to be had, so Auto picks.
      expect(listed.chosen).toBe("browser");
      expect(offered).toContainEqual(expect.objectContaining({ surface: "cloud", ready: false, canStart: true }));
      expect(offered).toContainEqual(expect.objectContaining({ surface: "vm", ready: false, available: true }));
      expect(await (await call("POST", { surface: "auto" })).json()).toMatchObject({ status: "pending", surface: "vm" });
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      vpsRow = null;
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["stop", "failure", "off", "manual-selection", "new-request"])("does not continue a computer selection after %s", async failure => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: `Computer selection ${failure}` });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: failure === "off" ? "off" : "browser", browser: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the VM" });
      const sent: any = await dump();
      const token = sent.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const selected = await fetch(base + "/api/internal/computer/select", { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ surface: "vm" }) });
      expect(selected.status).toBe(failure === "off" ? 403 : 200);
      rmSync(dumpFile, { force: true });
      if (failure === "failure") process.kill(sent.pid, "SIGKILL");
      else if (failure === "manual-selection") {
        const changing = await fetch(base + `/api/bots/${bot.id}/tasks/${bot.threadId}`, { method: "PATCH",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ surface: "browser" }) });
        expect(changing.status).toBe(409);
        await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
        await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "browser" });
      } else if (failure === "new-request") {
        const text = "Forget the VM request. Just answer this new question.";
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text });
        expect(queued.queued).toBe(true);
        writeFileSync(finishFile, "finish");
        const next: any = await dump();
        expect(computer(next)).toBeUndefined();
        expect(next.mcpConfig.mcpServers.agents.env.OMB_THREAD_ID).toBe(bot.threadId);
        expect(next.prompt.message.content).toContain(text);
        expect(next.prompt.message.content).not.toContain("The computer selection is now");
      } else await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      if (failure !== "new-request") expect(existsSync(dumpFile)).toBe(false);
      const state = await api("GET", "/api/bots?messages=0");
      expect(state.bots.find((b: any) => b.id === bot.id).tasks[0].surface).toBe(failure === "manual-selection" ? "browser" : undefined);
      if (failure === "new-request") {
        const transcript = await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
        expect(transcript.messages.filter((message: any) => message.role === "user" && message.kind === "text")
          .map((message: any) => message.text)).toEqual(["Open Chrome on the VM", "Forget the VM request. Just answer this new question."]);
        expect(state.botQueuedMessages[bot.threadId]).toBeUndefined();
      }
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("runs successive direct tasks on their pinned Local VM despite a Cloud profile default", async () => {
    vmState();
    const { bot } = await desktopChief({ name: "Pinned Local VM" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", browser: false });
      for (const text of ["Open Chrome on the Local VM", "Inspect the page title on the same Local VM"]) {
        const task = { threadId: bot.mainThreadId };
        await api("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "vm" });
        rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
        await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: task.threadId });
        const sent = await dump() as { systemPrompt: string };
        expect(sent.systemPrompt).toContain("Local VM");
        expect(sent.systemPrompt).not.toContain("You can act on the user's computer");
        const c = computer(sent);
        expect(c).toBeTruthy();
        expect(c.args.some((arg: string) => arg.includes("container-mcp"))).toBe(true);
        expect((await gate(c)).status).toBe(200);
        expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${task.threadId}`)).surface).toBe("vm");
        writeFileSync(finishFile, "finish");
        await until(() => api("GET", "/api/bots?messages=0"), state => !state.bots.find((b: any) => b.id === bot.id)?.tasks.find((t: any) => t.threadId === task.threadId)?.busy);
        expect((await gate(c)).status).toBe(401);
      }
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["shared", "per-bot"])("recovers a direct %s VM after a missing completion", async (mode) => {
    vmState();
    await api("PATCH", "/api/config", { localVm: { mode, maxInstances: 2 } });
    const { bot } = await desktopChief({ name: `Stalled ${mode} VM` });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Hold the VM" });
      const first = computer(await dump());
      expect((await gate(first)).status).toBe(200);
      vmState({ dropCompletion: true, stall: true });
      await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes("the turn was stopped"));
      await idle(bot.id);
      expect((await gate(first)).status).toBe(401);
      vmState(); rmSync(dumpFile, { force: true });
      const task = { threadId: bot.mainThreadId };
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the VM again", threadId: task.threadId });
      const next = computer(await dump());
      expect((await gate(next)).status).toBe(200);
    } finally {
      vmState({ containers: [] }); writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      if (mode === "per-bot") await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  }, 40_000);

  it.each([["shared", false], ["shared", true], ["per-bot", false], ["per-bot", true]] as const)("keeps a replacement %s VM turn after a late completion (new main chat: %s)", async (mode, newTask) => {
    vmState();
    await api("PATCH", "/api/config", { localVm: { mode, maxInstances: 2 } });
    const { bot } = await desktopChief({ name: "Late VM completion" });
    const replacement = newTask ? (await desktopChief({ name: "Replacement" })).bot : bot;
    if (newTask) await api("PATCH", `/api/bots/${replacement.id}`, { computer: "vm", browser: false });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Hold the VM" });
      const first = computer(await dump());
      rmSync(stateFile + ".latecompleted", { force: true });
      rmSync(stateFile + ".completionheld", { force: true });
      rmSync(stateFile + ".releasecompletion", { force: true });
      vmState({ holdCompletion: true, stall: true });
      await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes("the turn was stopped"));
      await idle(bot.id);
      await until(() => existsSync(stateFile + ".completionheld"), Boolean);
      expect((await gate(first)).status).toBe(401);
      vmState(); rmSync(dumpFile, { force: true });
      const threadId = replacement.mainThreadId;
      await api("POST", `/api/bots/${replacement.id}/messages`, { text: "Keep using the VM", threadId });
      const next = computer(await dump());
      expect(existsSync(stateFile + ".latecompleted")).toBe(false);
      writeFileSync(stateFile + ".releasecompletion", "release");
      await until(() => existsSync(stateFile + ".latecompleted"), Boolean);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect((await gate(next)).status).toBe(200);
      expect((await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === replacement.id).busy).toBe(true);
    } finally {
      writeFileSync(stateFile + ".releasecompletion", "release");
      vmState({ containers: [] });
      if (newTask) {
        await interrupt(replacement.id);
        await idle(replacement.id);
        await api("DELETE", `/api/bots/${replacement.id}`);
      }
      vmState({ containers: [] }); writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      if (mode === "per-bot") await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  }, 30_000);

  // Linux accepts only its own validated runtime descriptor, which a fixture cannot forge.
  it.skipIf(process.platform === "linux")("mounts a Chief's own This computer destination behind the control gate", async () => {
    const { bots } = await room();
    mkdirSync(dirname(cuaDescriptor), { recursive: true });
    writeFileSync(cuaDescriptor, JSON.stringify({ mode: "embedded", socketPath: "/fixture/cua.sock", mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {} }));
    await appHandsItOver();
    try {
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
      await direct(bots[0].id);
      const sent = await dump() as { systemPrompt: string };
      const c = computer(sent);
      expect(c).toBeTruthy();
      expect(c.env.OMB_CUA_COMMAND).toBe("/fixture/cua-driver");
      expect(c.args.some((arg: string) => arg.includes("container-mcp"))).toBe(false);
      expect(sent.systemPrompt).toContain("You can act on the user's computer");
      expect(sent.systemPrompt).toContain("tell them it is on this computer");
      expect((await gate(c)).status).toBe(200);
      writeFileSync(finishFile, "finish");
      await idle(bots[0].id);
      expect((await gate(c)).status).toBe(401);
      expect(JSON.stringify(await api("GET", "/api/bots?messages=30"))).not.toContain("not available in channels yet");
    } finally {
      rmSync(cuaDescriptor, { force: true });
      await appHandsItOver();
    }
  });

  it("says why This computer cannot mount in main chat instead of dispatching without the promised tools", async () => {
    const { bots } = await room();
    await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
    await direct(bots[0].id);
    await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes(THIS_COMPUTER_NOT_READY));
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
  });

  it.skipIf(process.platform === "linux")("carries the recorded macOS permission failure into the failed turn", async () => {
    const { bots } = await room();
    const reason = "embedded host failed: Screen Recording required; grant access in System Settings and restart DoroBot";
    mkdirSync(dirname(cuaDescriptor), { recursive: true });
    writeFileSync(cuaDescriptor, JSON.stringify({ mode: "unavailable", reason }), { mode: 0o600 });
    await appHandsItOver();
    try {
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
      await direct(bots[0].id);
      const state = await until(() => api("GET", "/api/bots?messages=30"),
        value => JSON.stringify(value).includes(reason));
      if (process.platform === "darwin") expect(JSON.stringify(state)).toContain("Relaunch DoroBot after granting the missing macOS permission");
      await idle(bots[0].id);
      expect(existsSync(dumpFile)).toBe(false);
    } finally {
      rmSync(cuaDescriptor, { force: true });
      await appHandsItOver();
    }
  });

  it("runs a Chief's own Cloud destination on its own engine with its VPS, waking it first", async () => {
    const { bots } = await room();
    try {
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "cloud" });
      vpsRow = { id: "bx_23456789", name: "fixture", state: "archived" };
      vpsCalls.length = 0; vpsPrompts.length = 0;
      const onVps = (sent: any) => computer(sent)?.args?.[1] === "fixture-vps" && /vps-container-mcp/.test(computer(sent).args[0]) && computer(sent).args[2] === "bx_23456789";
      writeFileSync(finishFile, "finish");
      await direct(bots[0].id);
      expect(onVps(await dump())).toBe(true);
      await idle(bots[0].id);
      expect(vpsCalls.some(call => call.path.endsWith("/resume"))).toBe(true);
      expect(vpsCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(0);
      expect(JSON.stringify(await api("GET", "/api/bots?messages=30"))).not.toContain("not available in channels yet");
      rmSync(dumpFile, { force: true });
      await direct(bots[0].id);
      expect(onVps(await dump())).toBe(true);
      await idle(bots[0].id);
      expect(vpsPrompts).toHaveLength(0);
    } finally {
      vpsRow = null;
      await interrupt(bots[0].id);
      await idle(bots[0].id);
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "vm" });
    }
  }, 45_000);

  it("releases a failed readiness claim so the bot and chat can run again", async () => {
    const { bots } = await room();
    vmState({ failed: true });
    await direct(bots[0].id);
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("Fixture desktop unavailable (App Settings → Computers). Check it in the Screen panel."));
    await idle(bots[0].id);
    vmState();
    await direct(bots[0].id);
    const c = computer(await dump());
    expect((await gate(c)).status).toBe(200);
    await interrupt(bots[0].id); await idle(bots[0].id);
  });
  it("does not dispatch after Stop during readiness and releases the old lease", async () => {
    const { bots } = await room();
    vmState({ blocked: true }); rmSync(stateFile + ".entered", { force: true });
    await direct(bots[0].id);
    await until(() => existsSync(stateFile + ".entered"), Boolean);
    await interrupt(bots[0].id);
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    await direct(bots[0].id);
    expect(computer(await dump())).toBeTruthy();
    await interrupt(bots[0].id); await idle(bots[0].id);
  });
  it("does not dispatch after a stall during delayed room setup and the conversation can run again", async () => {
    const { bots, group } = await room();
    // Park setup in the pre-id quarantine wait, then stall the turn between claim and provider dispatch.
    vmState({ wedgeClear: true }); rmSync(stateFile + ".entered", { force: true }); rmSync(stateFile + ".clearwait", { force: true });
    await send(group.id);
    expect(existsSync(stateFile + ".entered")).toBe(false);
    // The room waits for provider cleanup without starting VM readiness.
    await until(() => existsSync(stateFile + ".clearwait"), Boolean);
    vmState({ wedgeClear: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    // The watchdog stopped the turn before dispatch: a stall, not a provider error.
    expect(await threadOutcome(group.threadId)).toBe("stalled");
    // After the interrupt grace period, check room recovery and a real desktop claim separately.
    await new Promise(r => setTimeout(r, 6_500));
    await send(group.id);
    expect((await dump()).mcpConfig?.mcpServers.computer).toBeUndefined();
    await stop(group.id);
    await idle(bots[0].id);
    rmSync(dumpFile, { force: true });
    await direct(bots[0].id);
    expect(computer(await dump())).toBeTruthy();
    writeFileSync(finishFile, "finish");
    await idle(bots[0].id);
    await interrupt(bots[0].id); await idle(bots[0].id);
  });
  it("says which limit stopped a rerun room turn that stalled during delayed room setup", async () => {
    const { bots, group } = await room();
    await send(group.id);
    await dump();
    // A restart cuts the running turn; its rerun parks in the pre-id quarantine wait and stalls there.
    await waitForExit(child, { signal: "SIGTERM" });
    vmState({ wedgeClear: true }); rmSync(stateFile + ".clearwait", { force: true }); rmSync(dumpFile, { force: true });
    await startServer();
    await until(() => existsSync(stateFile + ".clearwait"), Boolean);
    vmState({ wedgeClear: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    const root = await until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.groupId === group.id), node => node?.outcome !== undefined);
    expect(root).toMatchObject({ outcome: "stalled", restarts: 1 });
    expect(root?.result).toContain("No activity for 20 minutes — the turn was stopped");
  });
  it("says which limit stopped a direct turn that stalled during VM readiness, though setup ends before the turn has an outcome", async () => {
    const { bots } = await room();
    // Park setup in Local VM readiness, before dispatch: the stall revokes the turn's generation, so readiness returns
    // to a setup that is no longer current and ends it without any room outcome.
    vmState({ blocked: true }); rmSync(stateFile + ".entered", { force: true });
    await direct(bots[0].id);
    await until(() => existsSync(stateFile + ".entered"), Boolean);
    vmState({ blocked: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    const root = await until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.threadId === bots[0].threadId), node => node?.outcome !== undefined);
    expect(root).toMatchObject({ outcome: "stalled" });
    expect(root?.result).toContain("No activity for 20 minutes — the turn was stopped");
  });
  it("revokes the previous member and rejects cross-bot control after a shared desktop handoff", async () => {
    const { bots } = await room();
    await direct(bots[0].id);
    const first = computer(await dump());
    expect((await gate(first)).status).toBe(200);
    writeFileSync(finishFile, "finish"); await idle(bots[0].id);
    expect((await gate(first)).status).toBe(401);
    rmSync(finishFile, { force: true }); rmSync(dumpFile, { force: true });
    await direct(bots[1].id);
    const second = computer(await dump());
    expect(second.args).toEqual(first.args);
    expect((await gate(second)).status).toBe(200);
    expect((await gate(first)).status).toBe(401);
    const impersonation = await fetch(second.env.OMB_CONTROL_URL.replace(bots[1].id, bots[0].id), {
      headers: { authorization: `Bearer ${second.env.OMB_CONTROL_TOKEN}` },
    });
    expect(impersonation.status).toBe(403);
    await interrupt(bots[1].id); await idle(bots[1].id);
  });
  it.each(["ready", "stopped"])("denies control after an active direct VM lease expires (initially %s)", async state => {
    const { bots } = await room();
    await api("PATCH", `/api/bots/${bots[0].id}`, { chiefOfStaff: true });
    vmState({ containers: ["shared"], stopped: state === "stopped" ? ["shared"] : [] });
    await api("POST", `/api/bots/${bots[0].id}/messages`, { text: "Use the VM" });
    const c = computer(await dump());
    try {
      expect((await gate(c)).status).toBe(200);
      vmState({ clockOffset: 31 * 60_000 });
      expect((await gate(c)).status).toBe(401);
    } finally {
      vmState();
      await api("POST", `/api/bots/${bots[0].id}/interrupt`, {});
      await idle(bots[0].id);
    }
  });

  it("never trips the lazy first-screen-call claim on an eagerly claimed turn", async () => {
    const { bots } = await room();
    vmState({ containers: ["shared"], stopped: ["shared"] });
    await direct(bots[0].id);
    const c = computer(await dump());
    const body = await (await gate(c)).json();
    expect(body).toEqual({ held: false, helpOpen: false });
    await interrupt(bots[0].id); await idle(bots[0].id);
  });

  it("parks an eager Auto VM wait and resumes with its computer after the holder stops", async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await startServer(2_000);
    vmState({ containers: ["shared"] });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: holder } = await desktopChief({ name: "Eager Auto VM holder", computer: "vm", browser: false });
    const { bot: auto } = await desktopChief({ name: "Eager Auto VM waiter", browser: false });
    try {
      await api("GET", "/api/local-computer");
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the shared VM" });
      const mountedHolder = computer(await dump());
      expect((await gate(mountedHolder)).status).toBe(200);
      rmSync(dumpFile, { force: true });
      // The container can stop outside the app while its provider turn still holds the seat.
      vmState({ containers: ["shared"], stopped: ["shared"] });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the stopped shared VM when available" });
      await until(async () => JSON.stringify((await api("GET", `/api/threads/${auto.threadId}/messages`)).messages)
        .includes("Parked — it continues automatically when the computer is free"), Boolean);
      const parked = await until(() => api("GET", "/api/bots?messages=0"), state => {
        const task = state.bots.find((bot: any) => bot.id === auto.id)?.tasks.find((task: any) => task.threadId === auto.threadId);
        return task?.activity === "parked.computer" || existsSync(dumpFile);
      });
      const task = parked.bots.find((bot: any) => bot.id === auto.id).tasks.find((task: any) => task.threadId === auto.threadId);
      expect(task).toMatchObject({ busy: false, activity: "parked.computer" });
      await new Promise(resolve => setTimeout(resolve, 2_500));
      expect(await activityRows(auto.threadId, "Parked — it continues automatically")).toBe(1);
      expect(existsSync(dumpFile)).toBe(false);
      expect(JSON.parse(readFileSync(stateFile, "utf8")).actions ?? []).toEqual([]);
      await api("POST", `/api/bots/${holder.id}/interrupt`, { threadId: holder.threadId });
      await idle(holder.id);
      const resumed = await dump();
      expect(computer(resumed)).toBeTruthy();
      expect(resumed).toMatchObject({ prompt: { message: { content: expect.stringContaining("Continue the task that parked waiting for it") } } });
      expect(JSON.parse(readFileSync(stateFile, "utf8")).actions).toEqual([{ action: "start", target: "shared" }]);
      expect((await gate(computer(resumed))).status).toBe(200);
    } finally {
      for (const bot of [auto, holder]) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      vmState();
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();
    }
  }, 60_000);

  it("keeps a turn parked while a person holds the shared VM, and resumes it on the hand-back", async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await startServer(2_000);
    vmState({ containers: ["shared"], stopped: ["shared"] });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await desktopChief({ name: "Parked behind a person", computer: "vm", browser: false });
    try {
      await api("GET", "/api/local-computer");
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the shared VM after the person" });
      await until(() => activityRows(bot.threadId, "Parked — it continues automatically"), count => count === 1);
      await new Promise(resolve => setTimeout(resolve, 5_000));
      expect(await activityRows(bot.threadId, "Waiting for its turn on this computer")).toBe(1);
      expect(await activityRows(bot.threadId, "Parked — it continues automatically")).toBe(1);
      expect(existsSync(dumpFile)).toBe(false);
      const root = readHandoffs(join(fixtureHome, "data")).findLast(node => node.threadId === bot.threadId)!;
      const db = new DatabaseSync(join(fixtureHome, "data", "runtime.db"), { readOnly: true });
      try {
        expect((db.prepare("SELECT detail FROM assignment_events WHERE assignment_id = ? AND kind = 'held'").all(root.id) as Array<{ detail: string }>).at(-1)?.detail)
          .toBe("waiting for the computer it needs, which another turn or a person is using");
      } finally { db.close(); }
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" });
      expect(await dump()).toMatchObject({ prompt: { message: { content: expect.stringContaining("Continue the task that parked waiting for it") } } });
    } finally {
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" });
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      vmState();
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();
    }
  }, 60_000);

  it("runs a screen-less Auto turn to completion while another thread holds the Local VM (issue #1361 AC1)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: holder } = await desktopChief({ name: "VM holder" });
    const { bot: auto } = await desktopChief({ name: "Screen-less Auto" });
    try {
      await api("PATCH", `/api/bots/${holder.id}`, { computer: "vm" });
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === holder.id)?.busy, Boolean);
      // The dump file is shared with the holder: consume it so the check below reads the Auto turn's own mount.
      await dump();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "No screen work today" });
      expect(computer(await dump())).toBeTruthy();
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === auto.id)?.busy, Boolean);
      writeFileSync(finishFile, "finish");
      await idle(auto.id); await idle(holder.id);
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (botId: string) => (state.bots.find((b: any) => b.id === botId)?.messages ?? [])
        .filter((m: any) => m.kind === "activity")
        .map((m: any) => m.tool?.name ?? "");
      expect(activities(auto.id).join("|")).not.toContain("Waiting for its turn");
      expect(activities(holder.id).join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${holder.id}/interrupt`, {});
      await idle(auto.id); await idle(holder.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${holder.id}`);
    }
  });

  it("claims a lazily attached Auto VM on the first screen call and proceeds on release (issue #1361 AC2)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await desktopChief({ name: "Steering Auto" });
    const { bot: holder } = await desktopChief({ name: "VM holder" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("PATCH", `/api/bots/${holder.id}`, { computer: "vm" });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot when free" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      // busy flips before setup claims the VM; the fresh dump (written after the eager claim and mount) is the sync point.
      const holderComputer = computer(await dump());
      expect(holderComputer).toBeTruthy();
      expect((await gate(holderComputer)).status).toBe(200);
      const started = Date.now();
      const first = await check(autoComputer);
      expect(first).toEqual({ held: true, helpOpen: false, blockedReason: CONTROL_BUSY });
      expect(controlRefusal(first)).not.toBe(CONTROL_REFUSAL_PLAIN);
      expect(Date.now() - started).toBeGreaterThanOrEqual(CALL_WAIT_MS - 200);
      await until(async () => {
 const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("Waiting for its turn on this computer"));
      }, Boolean);
      await api("POST", `/api/bots/${holder.id}/interrupt`, {}); await idle(holder.id);
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("Computer free"));
      }, Boolean);
      expect(await check(autoComputer)).toEqual({ held: false, helpOpen: false });
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${holder.id}/interrupt`, {});
      await idle(auto.id); await idle(holder.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${holder.id}`);
    }
  });

  it("ends the turn with a terminal error after a rejected lazy claim (issues #1361 F1, #1369)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const auto = (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.defaultBot);
    expect(auto.chiefOfStaff).toBeFalsy();
    const { bot: chief } = await api("POST", "/api/bots", { name: "Rejected claim chief", section: auto.section });
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the VM when it is ready" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      // The VM dies between dispatch and the first screen call, after bindTurnComputer left an entry behind.
      vmState({ failed: true });
      const refused = { held: true, helpOpen: false,
        blockedReason: expect.stringMatching(/^This turn could not claim the Local VM \(.+\)\. This call was not performed\. Do not retry computer work in this turn/) };
      const first = await check(autoComputer);
      expect(first).toEqual(refused);
      expect(first.blockedReason).not.toContain("Another thread");
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" &&
            String(m.tool?.name ?? "").startsWith("error: computer unavailable — the Local VM could not be claimed for this turn"));
      }, Boolean);
      await idle(auto.id);
      const incidents = await until(async () => {
        const state = await api("GET", "/api/bots?messages=0");
        const thread = state.bots.find((b: any) => b.id === chief.id)?.tasks?.find((t: any) => t.title === "Problems to look at");
        return thread ? (await api("GET", `/api/threads/${thread.threadId}/messages?limit=100`)).messages : null;
      }, (msgs: any) => Array.isArray(msgs) && msgs.some((m: any) =>
        m.kind === "activity" && String(m.tool?.name ?? "").includes(" hit a problem: ")));
      const chips = incidents.filter((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").includes(" hit a problem: "));
      expect(chips).toHaveLength(1);
      expect(String(chips[0]?.tool?.name)).toContain("computer unavailable — the Local VM could not be claimed for this turn");
      expect(chips[0]?.threadRef?.botId).toBe(auto.id);
      expect((await gate(autoComputer)).status).toBe(401);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await idle(auto.id);
      await api("PATCH", `/api/bots/${auto.id}`, { browser: auto.browser ?? true, computer: auto.computer ?? null });
      await api("POST", `/api/bots/${chief.id}/interrupt`, {}); await idle(chief.id);
      await api("DELETE", `/api/bots/${chief.id}`);
    }
  });

  it("lets an uncontended first screen call through with an honest answer (issue #1361 AC3)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await desktopChief({ name: "Free VM Auto" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      expect(await (await gate(autoComputer)).json()).toEqual({ held: false, helpOpen: false });
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
        .filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name ?? "");
      expect(activities.join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await idle(auto.id);
      await api("DELETE", `/api/bots/${auto.id}`);
    }
  });

  it("releases everything a rejected lazy claim took, so the next turn gets the VM (issue #1361 F2)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await desktopChief({ name: "Rejected then idle" });
    const { bot: next } = await desktopChief({ name: "Next VM user" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("PATCH", `/api/bots/${next.id}`, { computer: "vm" });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the VM" });
      const autoComputer = computer(await dump());
      vmState({ failed: true });
      expect((await (await gate(autoComputer)).json() as any).held).toBe(true);
      vmState();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${next.id}/messages`, { text: "Hold the VM" });
      expect(computer(await dump())).toBeTruthy();
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === next.id)?.busy, Boolean);
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (state.bots.find((b: any) => b.id === next.id)?.messages ?? [])
        .filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name ?? "");
      expect(activities.join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${next.id}/interrupt`, {});
      await idle(auto.id); await idle(next.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${next.id}`);
    }
  });
  it.each(["timeout", "stall"])("releases %s bookkeeping after the interrupt grace period", async (failure) => {
    const { bots, group } = await room();
    if (failure === "timeout") {
      vmState({ timeout: true });
      await send(group.id);
      const isolated = await dump();
      expect(isolated.mcpConfig?.mcpServers.computer).toBeUndefined();
      await idle(bots[0].id);
      const result = await until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.groupId === group.id), node => !!node?.outcome);
      const history = await api("GET", `/api/threads/${group.threadId}/messages`);
      expect(history.messages.some((m: any) => m.from?.botId === bots[0].id && m.tool?.ok === false && m.tool.name.includes("VM lead's room turn made no progress"))).toBe(true);
      expect(result?.outcome).toBeDefined();
      rmSync(dumpFile, { force: true });
      vmState();
    }
    await direct(bots[0].id);
    const c = computer(await dump());
    if (failure === "stall") vmState({ stall: true });
    else await interrupt(bots[0].id);
    await idle(bots[0].id);
    expect((await gate(c)).status).toBe(401);
    if (failure === "stall") expect(await threadOutcome(bots[0].threadId)).toBe("stalled");
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 2 } });
    vmState({ noContainers: true });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
    vmState();
  });
});
