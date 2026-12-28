import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { callTool } from "./drivers/agents-call.ts";
import { createHarnessClient } from "./drivers/agents-client.ts";
import { ChatMcpClient } from "./drivers/chat-mcp-tools.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import type { WireBot } from "../shared/wire.ts";

async function launchGrantFixture(browser?: { binaryPath: string; executablePath: string }) {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "hang" }, undefined, undefined, browser);
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, bearer?: string, status = 200) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json",
      ...(bearer ? { authorization: "Bearer " + bearer } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json() as any;
    expect(response.status, path + " " + (data.error ?? "")).toEqual(status);
    return data;
  };
  const bot = async (name: string) => (await runControlOmb(["new-bot", "--name", name, "--url", url]) as any).bot;
  const launch = async (onDump?: (dump: { pid: number; cwd: string }) => void) => {
    const match = () => {
      if (!existsSync(fixture.fixtureDumpPath)) return;
      const text = readFileSync(fixture.fixtureDumpPath, "utf8");
      if (!text.trim().endsWith("}")) return;
      rmSync(fixture.fixtureDumpPath);
      const dump = JSON.parse(text);
      onDump?.(dump);
      return dump.mcpConfig?.mcpServers ?? {};
    };
    const observed = watch(dataDir, { signal: AbortSignal.timeout(15_000) });
    try {
      const first = match();
      if (first) return first;
      for await (const event of observed) {
        if (event.filename && fixture.fixtureDumpPath.endsWith(event.filename)) {
          const value = match();
          if (value) return value;
        }
      }
      throw new Error("Missing provider launch");
    } finally { await observed.return?.(); }
  };
  return { fixture, api, launch, bot, url, dataDir };
}

it("mounts and calls a temporary browser without changing the worker's disabled browser", async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "browser-grant-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const binaryPath = join(dir, "agent-browser");
  writeFileSync(binaryPath, `#!/usr/bin/env node
if (process.argv[2] === "mcp") await import(${JSON.stringify(new URL("./testing/fake-mcp-server.ts", import.meta.url).href)});
else if (process.argv[2] === "session") console.log(JSON.stringify({ success: true, data: { sessions: [] } }));
else console.log("0.37.0");
`, { mode: 0o700 });
  const { fixture, api, bot, launch } = await launchGrantFixture({ binaryPath, executablePath: process.execPath });
  try {
    const chief = await bot("Chief"), worker = await bot("Worker");
    const pair = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const owner = (await api("POST", "/api/auth/pair", { code: pair.code, label: "Fixture" })).token;
    await api("PATCH", "/api/config", { features: { browser: true } }, owner);
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true, browser: false }, owner);
    await api("PATCH", "/api/bots/" + worker.id, { browser: false }, owner);
    await api("POST", "/api/bots/" + chief.id + "/messages", {
      text: "Delegate fixture", threadId: chief.activeTaskId, sendId: "browser-grant-1234567",
    }, owner, 202);
    const chiefServers = await launch();
    expect(chiefServers.browser).toBeDefined();
    const issuer = chiefServers.agents.env.OMB_COMMS_TOKEN;
    const { receipts } = await api("POST", "/api/internal/coordinate-bots", {
      botIds: [worker.id], thread: "new", message: "Check fixture", temporary_tool_grant: { allow: ["browser"] },
    }, issuer);
    const { browser } = await launch();
    const env = browser.env.OMB_GATE_UPSTREAM ? JSON.parse(browser.env.OMB_GATE_UPSTREAM).env : browser.env;
    const token = env.OMB_MCP_TOKEN_BROWSER;
    const path = "/api/internal/browser/mcp";
    expect((await api("POST", path, { method: "tools/list" }, token)).result.tools.length).toBeGreaterThan(0);
    const call = { method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } };
    expect((await api("POST", path, call, token)).result.content[0].text).toContain("Fixture notes");
    const view = ((await api("GET", "/api/bots", undefined, owner)).bots as WireBot[]).find(b => b.id === worker.id);
    expect(view?.browser).toBe(false);
    await api("POST", "/api/bots/" + worker.id + "/tasks/" + receipts[0].threadId + "/tool-grant/revoke", {}, owner);
    const denied = await fetch(fixture.info.url + path, { method: "POST", headers: {
      "content-type": "application/json", authorization: "Bearer " + token,
    }, body: JSON.stringify(call) });
    expect([401, 403]).toContain(denied.status);
  } finally { await fixture.close(); }
}, 45_000);

it.each([true, false, undefined])("runs the granted teammate in the selected folder (in_my_folder=%s)", async in_my_folder => {
  const { fixture, api, bot, launch, url } = await launchGrantFixture();
  const project = realpathSync(mkdtempSync(join(tmpdir(), "omb-grant-project-")));
  try {
    const chief = await bot("Chief"), worker = await bot("Worker");
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true, cwd: project });
    await api("POST", "/api/bots/" + chief.id + "/messages", {
      text: "Delegate fixture", threadId: chief.activeTaskId, sendId: "local-project-1234567",
    }, undefined, 202);
    const issuer = (await launch()).agents.env.OMB_COMMS_TOKEN;
    const client = createHarnessClient(url, issuer);
    const grant = { allow: ["agents:coordinate_bots"], ttl_minutes: 480 };
    const before = Date.now();
    const result = await callTool("coordinate_bots", {
      bot_ids: [worker.id], thread: "new", message: "Review fixture", in_my_folder, temporary_tool_grant: grant,
    }, { botId: chief.id, threadId: chief.activeTaskId, externalRuntime: false, sharedComputers: false, client });
    expect(result.isError).toBeFalsy();
    const { threadId } = JSON.parse(result.text).receipts[0];
    expect(threadId).not.toBe(worker.activeTaskId);
    let cwd = "";
    await launch(dump => { cwd = realpathSync(dump.cwd); });
    const view = ((await api("GET", "/api/bots")).bots as WireBot[]).find(b => b.id === worker.id);
    const task = view?.tasks?.find(t => t.threadId === threadId);
    expect(task?.toolGrant?.allow).toEqual(grant.allow);
    expect(task?.toolGrant?.expiresAt).toBeGreaterThanOrEqual(before + 480 * 60000);
    expect(task?.toolGrant?.expiresAt).toBeLessThanOrEqual(Date.now() + 480 * 60000);
    if (in_my_folder === false) {
      expect(cwd).not.toBe(project);
      expect(cwd).toContain(threadId);
    } else {
      expect(task?.cwd).toBe(project);
      expect(cwd).toBe(project);
    }
  } finally {
    await fixture.close();
    rmSync(project, { recursive: true, force: true });
  }
}, 45_000);

it.each([false, true])("starts the Chief's own thread with only its requested grant (granted=%s)", async granted => {
  const { fixture, api, bot, launch, dataDir } = await launchGrantFixture();
  try {
    const chief = await bot("Chief");
    const pair = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const owner = (await api("POST", "/api/auth/pair", { code: pair.code, label: "Fixture" })).token;
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true });
    writeFileSync(join(dataDir, "turn-access.json"), JSON.stringify({ bot_id: {
      [chief.id]: { allow: ["mcp:email:EMAIL_SEND_MESSAGE"] },
    } }));
    await api("POST", "/api/bots/" + chief.id + "/messages", {
      text: "Start a thread", threadId: chief.activeTaskId, sendId: "owner-start-1234567",
    }, owner, 202);
    const issuer = (await launch()).agents.env.OMB_COMMS_TOKEN;
    const receipt = await api("POST", "/api/internal/threads", {
      title: "Check fixture", message: "Check fixture",
      ...(granted ? { temporary_tool_grant: { allow: ["agents:coordinate_bots"] } } : {}),
    }, issuer, 201);
    expect(receipt.threadId).not.toBe(chief.activeTaskId);
    const mounted = await launch();
    expect(Object.keys(mounted)).toEqual(granted ? ["agents"] : []);
    if (granted) expect(JSON.parse(mounted.agents.env.OMB_GATE_TOOL_SCOPE).allow)
      .toEqual(["mcp:agents:list_bots", "mcp:agents:coordinate_bots"]);
  } finally { await fixture.close(); }
}, 45_000);

it("gives a routine reporter its assignment tool and gives the Chief only the configured notifier", async () => {
  const { fixture, api, bot, launch, dataDir } = await launchGrantFixture();
  try {
    const reporter = await bot("Reporter"), chief = await bot("Chief");
    const pair = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const owner = (await api("POST", "/api/auth/pair", { code: pair.code, label: "Fixture" })).token;
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true });
    await api("POST", "/api/mcp/servers", { name: "notify", command: process.execPath,
      args: ["--experimental-strip-types", fileURLToPath(new URL("./testing/fake-mcp-server.ts", import.meta.url))] }, owner, 201);
    await api("PATCH", "/api/mcp/servers/notify", { enabled: true }, owner);
    writeFileSync(join(dataDir, "turn-access.json"), JSON.stringify({ bot_id: {
      [reporter.id]: { allow: ["agents:coordinate_bots"] },
      [chief.id]: { allow: ["mcp:notify:send"] },
    } }));
    await api("POST", "/api/routines", { name: "Report", botId: reporter.id, prompt: "Report fixture status.",
      schedule: { type: "once", at: Date.now() + 1500 } }, owner, 201);
    const author = await launch();
    expect(Object.keys(author)).toEqual(["agents"]);
    const token = JSON.parse(author.agents.env.OMB_GATE_UPSTREAM).env.OMB_COMMS_TOKEN;
    await api("POST", "/api/internal/coordinate-bots", { botIds: [chief.id], message: "Report fixture status." }, token);
    const mounted = await launch();
    expect(Object.keys(mounted)).toEqual(["notify"]);
    expect(JSON.parse(mounted.notify.env.OMB_GATE_TOOL_SCOPE)).toEqual({ allow: ["mcp:notify:send"] });
  } finally { await fixture.close(); }
}, 45_000);

it.each([
  [undefined, undefined], [undefined, "/demo/data"], ["/demo", "/demo"], ["/demo", "/demo/data"],
])("delegates an owner assignment from %s to %s and retires both grants", async (from, to) => {
  const { fixture, api, bot, launch, dataDir, url } = await launchGrantFixture();
  try {
    const chief = await bot("Chief"), helper = await bot("Reviewer"), worker = await bot("Worker");
    const pairing = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const owner = (await api("POST", "/api/auth/pair", { code: pairing.code, label: "Owner phone" })).token;
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true });
    await api("PATCH", "/api/bots/" + helper.id, { toolScope: { deny: ["mcp:vps:*"] } });
    writeFileSync(join(dataDir, "turn-access.json"), JSON.stringify({ excluded_targets: ["example-pc", "example-a"] }));
    const catalog = join(dataDir, "tools.json");
    const calls = join(dataDir, "calls.json");
    writeFileSync(catalog, JSON.stringify(["host_info", "run_command"].map(name => ({ name, inputSchema: {
      type: "object", properties: { alias: { type: "string" }, command: { type: "string" } }, required: ["alias"],
    } }))));
    await api("POST", "/api/mcp/servers", { name: "vps", command: process.execPath,
      args: ["--experimental-strip-types", fileURLToPath(new URL("./testing/fake-mcp-server.ts", import.meta.url))],
      env: { FAKE_MCP_TOOLS_FILE: catalog, FAKE_MCP_CALL_FILE: calls } }, undefined, 201);
    await api("PATCH", "/api/mcp/servers/vps", { enabled: true });
    await api("POST", "/api/bots/" + chief.id + "/messages", { text: "Check the fixture", threadId: chief.activeTaskId, sendId: "owner-direct-1234567" }, owner, 202);
    const issuer = (await launch()).agents.env.OMB_COMMS_TOKEN;
    const pathAccess = "/api/internal/bot-access";
    const access = { allow: ["native:read", "browser", "shared_computer", "mcp:vps:*"], targets: ["example-pc", "mac"] };
    const config = { bot_id: helper.id, action: "set", access };
    const job = { routine_id: "daily", action: "set", access: { ...access, directories: [{ alias: "mac", root: "/demo/data" }] } };
    expect((await api("POST", pathAccess, job, issuer)).access).toEqual(job.access);
    await api("POST", pathAccess, config, issuer);
    expect((await api("POST", pathAccess, { action: "get", bot_id: helper.id }, issuer)).access).toEqual(config.access);
    await api("POST", pathAccess, { action: "clear", bot_id: helper.id }, issuer);
    const folders = (root?: string) => root ? { directories: [{ alias: "mac", root }] } : {};
    const tools = from ? ["mcp:vps:host_info", "mcp:vps:read_file"] : ["mcp:vps:*"];
    const grant = { allow: ["agents:coordinate_bots", ...tools, "shared_computer"],
      targets: ["example-pc", "mac"], ...folders(from) };
    const request = { botIds: [helper.id], message: "Check fixture data", thread: "new", temporary_tool_grant: grant };
    for (const invalid of [{ ...grant, ttl_minutes: 481 }, { ...grant, allow: Array(65).fill("native:read") }]) {
      const refused = await api("POST", "/api/internal/coordinate-bots", { ...request, temporary_tool_grant: invalid }, issuer, 400);
      expect(refused.error).toMatch(/^Provide 1-4 distinct botIds/);
    }
    const receipt = await api("POST", "/api/internal/coordinate-bots", request, issuer);
    const threadId = receipt.receipts[0].threadId;
    expect(threadId).not.toBe(helper.activeTaskId);
    const servers = await launch();
    expect(JSON.stringify(servers.vps).includes("FAKE_MCP_")).toBe(false);
    const upstream = JSON.parse(servers.vps.env.OMB_GATE_UPSTREAM);
    const spec = JSON.parse(upstream.env.OMB_REMOTE_MCP_SERVER);
    expect(spec.url).toBe(url + "/api/internal/temporary-tools/vps");
    const token = spec.headers.authorization.slice(7);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "host_info", arguments: { alias: "example-pc" } } };
    expect((await api("POST", "/api/internal/temporary-tools/vps", body, token)).result.content).toHaveLength(1);
    expect(JSON.parse(readFileSync(calls, "utf8"))).toEqual(body.params);
    const read = async () => ((await api("GET", "/api/bots", undefined, owner)).bots as WireBot[]).find(row => row.id === helper.id)!;
    const view = await read();
    expect(view.toolScope).toEqual({ deny: ["mcp:vps:*"] });
    expect(view.tasks?.find(task => task.threadId === threadId)?.toolGrant).toMatchObject({
      allow: expect.arrayContaining(["agents:coordinate_bots", "mcp:vps:host_info", "mcp:vps:read_file", "shared_computer"]),
      targets: grant.targets,
    });
    expect(JSON.stringify(view).includes("policyFingerprint")).toBe(false);
    await api("POST", "/api/internal/coordinate-bots", request, issuer, 409);
    const reviewer = JSON.parse(servers.agents.env.OMB_GATE_UPSTREAM).env.OMB_COMMS_TOKEN;
    await api("POST", pathAccess, config, reviewer, 403);
    const next = { ...request, botIds: [worker.id], message: "Execute fixture", temporary_tool_grant: {
      allow: ["mcp:vps:host_info", "mcp:vps:read_file"], targets: grant.targets, ttl_minutes: 5, ...folders(to),
    } };
    await api("POST", "/api/internal/coordinate-bots", { ...next, temporary_tool_grant: { allow: ["native:command"] } }, reviewer, 403);
    await api("POST", "/api/internal/coordinate-bots", { ...next, temporary_tool_grant: {
      allow: ["mcp:vps:host_info"], targets: ["example-a"],
    } }, reviewer, 403);
    if (from) for (const other of [undefined, "/demo-other"]) {
      await api("POST", "/api/internal/coordinate-bots", { ...next, temporary_tool_grant: {
        allow: ["mcp:vps:read_file"], targets: ["mac"], ...folders(other),
      } }, reviewer, 403);
    }
    await api("POST", "/api/internal/coordinate-bots", next, reviewer);
    const execution = await launch();
    const executionProxy = JSON.parse(execution.vps.env.OMB_GATE_UPSTREAM);
    const executionToken = JSON.parse(executionProxy.env.OMB_REMOTE_MCP_SERVER).headers.authorization.slice(7);
    expect((await api("POST", "/api/internal/temporary-tools/vps", body, executionToken)).result.content).toHaveLength(1);
    const file = (path: string) => api("POST", "/api/internal/temporary-tools/vps", { ...body,
      params: { name: "read_file", arguments: { alias: "mac", path } } }, executionToken);
    expect((await file(to ? "report.txt" : "/demo/report.txt")).result.content).toHaveLength(1);
    expect(JSON.parse(readFileSync(calls, "utf8"))).toMatchObject({ name: "run_command", arguments: { alias: "mac" } });
    expect((await file("../outside")).error.code).toBe(-32602);
    const path = "/api/bots/" + helper.id + "/tasks/" + threadId;
    await api("PATCH", path, { temporaryToolGrant: {} }, owner, 400);
    await api("POST", path + "/tool-grant/revoke", {}, undefined, 403);
    await api("POST", path + "/tool-grant/revoke", {}, owner);
    await api("POST", path + "/tool-grant/revoke", {}, owner);
    await api("POST", "/api/internal/temporary-tools/vps", body, token, 401);
    await api("POST", "/api/internal/temporary-tools/vps", body, executionToken, 401);
    expect((await read()).tasks?.find(task => task.threadId === threadId)?.toolGrant).toBeUndefined();
  } finally { await fixture.close(); }
}, 60_000);

it("resumes an unpaired local Chief and reissues a narrower grant in the same worker thread after review", async () => {
  const { fixture, api, bot, launch, dataDir } = await launchGrantFixture();
  try {
    const wrapper = join(dataDir, "finish-by-process.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'process.env.FAKE_CLAUDE_MODE = "slow";',
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(dataDir)} + "/" + process.pid + ".gate";`,
      `await import(${JSON.stringify(new URL("./testing/fake-claude-cli.ts", import.meta.url).href)});`,
    ].join("\n"), { mode: 0o700 });
    const chief = await bot("Local Chief"), review = await bot("Reviewer"), worker = await bot("Worker");
    await api("PATCH", "/api/instances/claude", { cli: wrapper });
    await api("PATCH", "/api/bots/" + chief.id, { chiefOfStaff: true, singleWindowMode: true });
    const job = (await api("POST", "/api/routines", { botId: worker.id, name: "Fixture only", prompt: "Fixture",
      schedule: { type: "once", at: Date.now() + 3600000 } }, undefined, 201)).routine;
    const rows = () => readHandoffs(dataDir);
    const start = async (id: string) => {
      let gate = "", cwd = "";
      const mounted = await launch(dump => { gate = join(dataDir, dump.pid + ".gate"); cwd = dump.cwd; });
      const env = mounted.agents.env;
      const upstream = env.OMB_GATE_UPSTREAM ? JSON.parse(env.OMB_GATE_UPSTREAM).env : env;
      expect(upstream.OMB_BOT_ID).toBe(id);
      const scope = env.OMB_GATE_TOOL_SCOPE && JSON.parse(env.OMB_GATE_TOOL_SCOPE).allow;
      return { mounted, scope, token: upstream.OMB_COMMS_TOKEN, thread: upstream.OMB_THREAD_ID, cwd,
        finish: async (state: "waiting" | "completed") => {
          writeFileSync(gate, "finish");
          await expect.poll(() => rows().findLast(n => n.botId === id)?.status, { timeout: 10000 }).toBe(state);
          rmSync(gate, { force: true });
        } };
    };
    const dispatch = async (token: string, botId: string, allow: string[], ttl_minutes: number, thread = "new", status = 200) =>
      api("POST", "/api/internal/coordinate-bots", { botIds: [botId], thread, rework: thread !== "new",
        message: thread === "new" ? "Review fixture" : "Recheck fixture", temporary_tool_grant: { allow, ttl_minutes } }, token, status);
    const inspect = ["mcp:agents:trigger_info"];
    const work = [...inspect, "mcp:agents:trigger", "mcp:agents:attach_file", "mcp:data:*", "mcp:email:EMAIL_SEND_MESSAGE"];
    await api("POST", "/api/bots/" + chief.id + "/messages", {
      text: "Delegate the fixture", threadId: chief.activeTaskId, sendId: "local-owner-1234567",
    }, undefined, 202);
    const root = await start(chief.id);
    expect(root.scope).toBeUndefined();
    await dispatch(root.token, review.id, ["agents:coordinate_bots", ...work], 120);
    const first = await start(review.id);
    await root.finish("waiting");
    await dispatch(first.token, worker.id, work, 60);
    const run = await start(worker.id);
    expect(run.scope).toEqual([...work].sort());
    expect(run.mounted.data).toBeDefined();
    await first.finish("waiting");
    const invoke = async (turn: typeof run, pause: boolean) => {
      const client = new ChatMcpClient(turn.mounted.agents);
      try {
        const signal = AbortSignal.timeout(8000);
        const names = (await client.tools(signal)).map((tool: any) => tool.name).sort();
        expect(names).toEqual(pause ? ["attach_file", "trigger", "trigger_info"] : ["trigger_info"]);
        const perform = async (name: string, args: object) => {
          const result = await client.call("tools/call", { name, arguments: args }, signal, 5000) as any;
          expect(result.isError, result.content?.[0]?.text).not.toBe(true);
        };
        await perform("trigger_info", { action: "list", trigger_id: job.id });
        if (pause) {
          await perform("trigger", { action: "pause", trigger_id: job.id });
          const path = join(turn.cwd, "fixture.txt");
          writeFileSync(path, "fixture");
          await perform("attach_file", { path });
        }
      } finally { await client.close(); }
    };
    await invoke(run, true);
    await run.finish("completed");
    const resumed = await start(review.id);
    expect(resumed.thread).toBe(first.thread);
    await dispatch(resumed.token, worker.id, ["native:command"], 10, run.thread, 403);
    await dispatch(resumed.token, worker.id, inspect, 200, run.thread, 403);
    const rework = await callTool("coordinate_bots", {
      bot_ids: [worker.id], message: "Recheck fixture", thread: run.thread, rework: true,
      in_my_folder: false, temporary_tool_grant: { allow: inspect, ttl_minutes: 10 },
    }, { botId: review.id, threadId: resumed.thread, externalRuntime: false, sharedComputers: false,
      client: createHarnessClient(fixture.info.url, resumed.token) });
    expect(JSON.parse(rework.text).receipts[0].threadId).toBe(run.thread);
    const again = await start(worker.id);
    expect(again.thread).toBe(run.thread);
    expect(again.cwd).toBe(run.cwd);
    expect(again.scope).toEqual(inspect);
    expect(Object.keys(again.mounted)).toEqual(["agents"]);
    const view = (await api("GET", "/api/bots")).bots.find((b: WireBot) => b.id === worker.id);
    const grant = view.tasks.find((t: { threadId: string }) => t.threadId === run.thread).toolGrant;
    expect(grant.expiresAt - Date.now()).toBeGreaterThan(9 * 60000);
    expect(grant.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60000);
    await resumed.finish("waiting");
    await invoke(again, false);
    await again.finish("completed");
    const result = await start(review.id);
    await result.finish("completed");
    const owner = await start(chief.id);
    expect(owner.scope).toBeUndefined();
    await api("POST", "/api/internal/bot-access", { action: "get", bot_id: worker.id }, owner.token);
    expect(rows().filter(n => n.botId === worker.id && n.status === "completed")).toHaveLength(2);
    await dispatch(owner.token, worker.id, inspect, 5);
    const followUp = await start(worker.id);
    expect(followUp.scope).toEqual(inspect);
    await owner.finish("waiting");
    await followUp.finish("completed");
    const final = await start(chief.id);
    expect(final.scope).toBeUndefined();
    await final.finish("completed");
  } finally { await fixture.close(); }
}, 90000);
