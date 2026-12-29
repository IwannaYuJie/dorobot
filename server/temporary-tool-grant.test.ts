import { afterEach, expect, it, vi } from "vitest";
import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
import { Store, toWireTask } from "./store.ts";
import { createTemporaryToolGrants } from "./temporary-tool-grant.ts";
import { checkChild, computerAllowed, serviceTargets, turnAccess, type TurnAccess } from "./host/turn-access.ts";
import { freezeCatalog, grantSchema } from "./temporary-tool-policy.ts";
import { McpHttpError, McpRpcError } from "./mcp-http.ts";
import { inspectTools, TemporaryProxy } from "./temporary-tool-proxy.ts";
import { noteGrantInput, takeGrantInput } from "./typed-sends.ts";
import { trustedGrantOwner, type RequestAuth } from "./request-auth.ts";

const target = "sample-host";
const spec = { command: "fixture", args: [], env: { KEY: "never-sent" } };
const tool = (name = "host_info") => ({ name, inputSchema: { type: "object", properties: { alias: { type: "string" } }, required: ["alias"] } });
const invoke = (alias: unknown, extra = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "host_info", arguments: { alias, ...extra } } });
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const selection = () => ({ instanceId: "test", model: "fixture" });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function fixture() {
  const store = new Store(selection);
  const chief = store.createBot({ name: "Lead" }), bot = store.createBot({ name: "Reader" });
  store.patchBot(chief.id, { chiefOfStaff: true });
  store.patchBot(bot.id, { toolScope: { deny: ["mcp:vps:*", "native:bash"] } });
  const task = store.createTask(bot.id, "Temporary", false, undefined, { botId: chief.id, threadId: chief.threadId, name: chief.name, oneShot: true, at: Date.now() })!;
  const threadId = task.threadId;
  const issuer = { botId: chief.id, threadId: chief.threadId, generation: "root" };
  const turn = { botId: bot.id, threadId, generation: "initial" };
  const root = { ...issuer, id: "root", rootId: "root", origin: { kind: "user" }, status: "source", restarts: 0 } as unknown as HandoffView;
  const node = { ...turn, id: "job", rootId: "root", parentId: "root", mode: "work", reply: "resume", status: "running", restarts: 0 } as unknown as HandoffView;
  const rows = new Map([[root.id, root], [node.id, node]]);
  const tools = [tool()];
  const request = vi.fn(async (method: string): Promise<unknown> => method === "tools/list" ? { tools } : { content: [] });
  const close = vi.fn(async () => {});
  const reset = vi.fn(), retire = vi.fn();
  const generation = new Map([[threadId, turn.generation], [chief.threadId, issuer.generation]]);
  type Deps = Parameters<typeof createTemporaryToolGrants>[0];
  const mint = vi.fn((binding: Parameters<Deps["mint"]>[0]) => "opaque-" + binding.generation);
  const access = new Map<string, TurnAccess>([[issuer.threadId, turnAccess({ bot_id: {}, routine_id: {}, excluded_targets: ["excluded"] },
    { botId: chief.id, main: true, chief: true, ownerRequest: true })]]);
  const deps: Deps = { store, access: t => access.get(t.threadId), bot: id => store.bot(id), mounted: () => ({ vps: spec }), supported: () => true,
    personal: () => false, active: t => generation.get(t.threadId) === t.generation, node: id => rows.get(id),
    open: async () => ({ request, close }), mint, retire, reset, origin: "http://127.0.0.1" };
  const manager = createTemporaryToolGrants(deps);
  manager.begin(issuer, { excluded: false });
  const call: CoordinateBotsCall = { botIds: [bot.id], message: "Check fixture", thread: "new", consult: false, rework: false, reply: "resume",
    temporary_tool_grant: { allow: ["mcp:vps:*"], targets: [target] } };
  const prepare = () => manager.prepare(issuer, call, bot.id);
  const activate = async () => {
    const draft = await prepare();
    manager.pending(draft, threadId);
    manager.activate(draft, threadId, node, false);
  };
  const mount = () => {
    const mounted = manager.mount(turn, node.id)!;
    const binding = mint.mock.calls.at(-1)![0];
    return { mounted, binding, rpc: (message: unknown) => manager.respond(binding, "vps", message) };
  };
  return { manager, mint, rows, access, deps, prepare, activate, mount, issuer, turn, threadId, root, node, call, task, store, chief, bot, generation, reset, retire, request, close, tools };
}

it("freezes the full wildcard, isolates parallel threads and only serializes a summary", async () => {
  const f = fixture();
  expect(f.manager.protectedTurn(f.issuer.threadId)).toBe(false);
  await f.activate();
  expect(f.manager.protectedTurn(f.issuer.threadId)).toBe(true);
  expect(f.manager.protectedTurn(f.threadId)).toBe(true);
  f.tools.push(tool("added"));
  const { mounted, rpc } = f.mount();
  expect(Object.keys(mounted.custom)).toEqual(["vps"]);
  expect(f.bot.toolScope?.deny).toContain("mcp:vps:*");
  expect(JSON.stringify(mounted)).not.toContain("never-sent");
  expect(await rpc(list)).toMatchObject({ result: { tools: [tool()] } });
  expect(await rpc(invoke(target))).toMatchObject({ result: { content: [] } });
  expect(await rpc({ ...list, method: "tools/call", params: { name: "added" } })).toHaveProperty("error");
  expect(f.manager.mount({ ...f.turn, threadId: f.bot.threadId }, "job")).toBeUndefined();
  const wire = toWireTask(f.task, selection());
  expect(wire.toolGrant).toEqual({ allow: ["mcp:vps:host_info"], targets: [target], expiresAt: expect.any(Number) });
  expect(wire).not.toHaveProperty("temporaryToolGrant");
  expect(JSON.stringify(f.task)).not.toContain("never-sent");
  f.manager.revoke(f.threadId, "manual");
});

it("freezes a mixed VPS catalog and only requires aliases on tools that declare them", async () => {
  const f = fixture();
  const docs = { name: "docs_list", inputSchema: { type: "object", properties: {} } };
  f.request.mockImplementation(async method => method === "tools/list" ? { tools: [tool(), docs] } : { content: [] });
  f.call.temporary_tool_grant = { allow: ["mcp:vps:docs_list"] };
  expect((await f.prepare()).record.allow).toEqual(["mcp:vps:docs_list"]);
  f.call.temporary_tool_grant = { allow: ["mcp:vps:*"] };
  await expect(f.prepare()).rejects.toThrow("Missing explicit service target");
  f.call.temporary_tool_grant.targets = [target];
  await f.activate();
  const { rpc } = f.mount();
  expect(await rpc(list)).toMatchObject({ result: { tools: [tool(), docs] } });
  expect(await rpc({ ...list, method: "tools/call", params: { name: "docs_list", arguments: {} } })).toHaveProperty("result");
  expect(await rpc(invoke(target))).toHaveProperty("result");
  expect(await rpc(invoke("excluded"))).toHaveProperty("error");
  f.manager.revoke(f.threadId, "manual");
});

it("keeps built-in selectors on the host and never looks them up as custom servers", async () => {
  const f = fixture();
  const allow = ["mcp:agents:trigger", "mcp:agents:attach_file", "mcp:email:EMAIL_SEND_MESSAGE", "mcp:data:*"];
  f.deps.mounted = () => { throw new Error("unexpected custom server"); };
  f.call.temporary_tool_grant = { allow };
  await f.activate();
  expect(f.manager.activeRecord(f.threadId)?.allow).toEqual([...allow].sort());
  expect(f.mount().mounted.custom).toEqual({});
  expect(f.request).not.toHaveBeenCalled();
  f.manager.revoke(f.threadId, "manual");
});

it("uses the issuer catalog for a recipient with no static tools and checks service ownership", async () => {
  const f = fixture();
  f.bot.mcpServers = [];
  f.bot.toolScope = { allow: [] };
  f.deps.mounted = bot => bot.id === f.chief.id ? { vps: spec } : Object.create(null);
  await expect(f.prepare()).resolves.toBeTruthy();
  f.deps.supported = () => false;
  await expect(f.prepare()).rejects.toThrow();
  f.deps.supported = () => true;
  f.deps.personal = () => true;
  await expect(f.prepare()).rejects.toThrow();
  f.deps.personal = () => false;
  f.deps.mounted = () => ({});
  await expect(f.prepare()).rejects.toThrow();
});

it("checks tool names, durations and target syntax at creation and call time", async () => {
  const f = fixture();
  for (const bad of [0, -1, 0.1, 481, "60"]) expect(grantSchema.safeParse({ ...f.call.temporary_tool_grant, ttl_minutes: bad }).success).toBe(false);
  for (const bad of ["native:bash", "mcp:agents:*", "mcp:computer:*", "mcp:browser:*", "mcp:*:*"]) {
    expect(grantSchema.safeParse({ allow: [bad] }).success).toBe(false);
  }
  const blocked = ["bad name", "sample-pc ", "*"];
  for (const bad of blocked) expect(grantSchema.safeParse({ allow: ["mcp:vps:*"], targets: [target, bad] }).success).toBe(false);
  f.tools[0]!.inputSchema.required = [];
  await expect(f.prepare()).resolves.toBeTruthy();
  f.call.temporary_tool_grant!.targets = undefined;
  await expect(f.prepare()).rejects.toThrow();
  f.call.temporary_tool_grant!.targets = [target];
  f.tools[0] = tool();
  f.call.temporary_tool_grant!.allow.push("mcp:vps:missing");
  await expect(f.prepare()).rejects.toThrow();
  f.call.temporary_tool_grant!.allow.pop();
  await f.activate();
  const { rpc } = f.mount();
  for (const bad of [...blocked, "elsewhere", [target], null, undefined]) expect(await rpc(invoke(bad))).toHaveProperty("error");
  expect(await rpc(invoke(target, { host: "sample-pc" }))).toHaveProperty("error");
  expect(f.request.mock.calls.some(([method]) => method === "tools/call")).toBe(false);
  f.manager.revoke(f.threadId, "manual");
});

it("accepts only a single new work assignment", async () => {
  const f = fixture();
  for (const patch of [{ botIds: ["a", "b"] }, { thread: "standing" }, { thread: "old" }, { consult: true },
    { reply: "none" as const }, { groupId: "room" }, { answers: "job" }]) {
    await expect(f.manager.prepare(f.issuer, { ...f.call, ...patch }, f.bot.id)).rejects.toThrow();
  }
  expect(f.request).not.toHaveBeenCalled();
});

it("requires a fresh non-transferable human proof and rejects session shares or unverified loopback", () => {
  const trigger = { kind: "user" };
  const line = { sendId: "id", text: "Check" };
  noteGrantInput(trigger, "b", "t", "id", "Check");
  expect(takeGrantInput({ ...trigger }, "b", "t", line)).toBe(false);
  expect(takeGrantInput(trigger, "b", "t", line)).toBe(true);
  expect(takeGrantInput(trigger, "b", "t", line)).toBe(false);
  noteGrantInput(trigger, "b", "t", "id", "Check");
  expect(takeGrantInput(trigger, "b", "other", line)).toBe(false);
  expect(trustedGrantOwner({ kind: "loopback", scopes: ["admin"] }, false)).toBe(false);
  expect(trustedGrantOwner({ kind: "session", scopes: ["admin"], via: "bearer", threadScope: {} } as unknown as RequestAuth, true)).toBe(false);
});

it("accepts a verified owner resume without the earlier cache and rejects stale or outside turns", async () => {
  const f = fixture();
  const resumed = { ...f.issuer, generation: "resumed" };
  f.generation.set(resumed.threadId, resumed.generation);
  const input = { assignment: "root", resumed: true, excluded: false };
  f.manager.begin(resumed, input);
  await expect(f.prepare()).rejects.toThrow();
  await expect(f.manager.prepare(resumed, f.call, f.bot.id)).resolves.toBeTruthy();
  f.manager.begin(resumed, { ...input, excluded: true });
  await expect(f.manager.prepare(resumed, f.call, f.bot.id)).rejects.toThrow();
  f.manager.begin(resumed, input);
  await expect(f.manager.prepare(resumed, f.call, f.bot.id)).resolves.toBeTruthy();
  f.root.origin = { kind: "outside" };
  f.manager.begin(resumed, input);
  await expect(f.manager.prepare(resumed, f.call, f.bot.id)).rejects.toThrow();
  f.bot.chiefOfStaff = true;
  f.manager.begin(f.turn, { ...input, assignment: f.node.id });
  await expect(f.manager.prepare(f.turn, f.call, f.chief.id)).rejects.toThrow();
});

it("never activates a pending record on an enqueue failure, duplicate or wrong destination", async () => {
  for (const duplicate of [true, false]) {
    const f = fixture();
    const draft = await f.prepare();
    f.manager.pending(draft, f.threadId);
    expect(toWireTask(f.task, selection()).toolGrant).toBeUndefined();
    expect(f.manager.mount(f.turn, "job")).toBeUndefined();
    if (!duplicate) f.node.threadId = "other";
    expect(() => f.manager.activate(draft, f.threadId, f.node, duplicate)).toThrow();
    f.manager.discard(draft, f.threadId);
    expect(f.task.temporaryToolGrant?.revokedAt).toBeDefined();
    expect(f.manager.granted(f.threadId)).toBe(false);
  }
});

it("parks without credentials, rotates on resume, and never extends the original TTL", async () => {
  const f = fixture();
  vi.useFakeTimers();
  await f.activate();
  const first = f.mount();
  const expiry = Date.now() + 120 * 60_000;
  f.node.status = "waiting";
  f.manager.reconcile();
  expect(f.retire).toHaveBeenCalledWith("opaque-initial");
  expect(await first.rpc(list)).toHaveProperty("error");
  vi.advanceTimersByTime(600_000);
  f.node.status = "running";
  f.turn.generation = "resumed";
  f.generation.set(f.threadId, "resumed");
  const second = f.mount();
  expect(second.mounted.custom).not.toEqual(first.mounted.custom);
  expect(await first.rpc(list)).toHaveProperty("error");
  expect(await second.rpc(list)).toHaveProperty("result");
  f.manager.beforeAddition(f.threadId, f.chief.id, f.chief.threadId, "job", "root");
  expect(f.task.temporaryToolGrant?.expiresAt).toBe(expiry);
  vi.advanceTimersByTime(110 * 60_000);
  expect(f.task.temporaryToolGrant?.endReason).toBe("expired");
  expect(await second.rpc(list)).toHaveProperty("error");
});

it("keeps the original grant through a separate follow-up from the issuer without lending it to that turn", async () => {
  const f = fixture();
  await f.activate();
  const original = structuredClone(f.task.temporaryToolGrant);
  f.node.status = "waiting";
  f.rows.set("later", { ...f.root, id: "later", rootId: "later" });
  f.deps.validRoot = id => id === "later";
  f.rows.set("note", { ...f.node, id: "note", parentId: "later", rootId: "later", status: "running", origin: f.root.origin });
  f.manager.begin(f.turn, { assignment: "note", excluded: false });
  expect(f.manager.mount(f.turn, "note")).toBeUndefined();
  expect(f.manager.activeRecord(f.threadId)).toEqual(original);
  f.node.status = "running";
  f.manager.begin(f.turn, { assignment: "job", resumed: true, excluded: false });
  expect(await f.mount().rpc(list)).toHaveProperty("result");
  f.manager.revoke(f.threadId, "manual");
});

it.each(["outside", "proactiveOrigin", "proactiveExecutor", "invalid root"])("revokes a grant on a cross-root follow-up from the same issuer (%s)", async reason => {
  const f = fixture();
  await f.activate();
  f.node.status = "waiting";
  f.rows.set("later", { ...f.root, id: "later", rootId: "later" });
  f.deps.validRoot = id => id !== "later" || reason !== "invalid root";
  const note: HandoffView = { ...f.node, id: "note", parentId: "later", rootId: "later", status: "running", origin: f.root.origin };
  if (reason === "outside") note.origin = { kind: "outside" };
  if (reason === "proactiveOrigin") note.proactiveOrigin = { chainDepth: 0 };
  if (reason === "proactiveExecutor") note.proactiveExecutor = true;
  f.rows.set("note", note);
  f.manager.begin(f.turn, { assignment: "note", excluded: false });
  expect(f.manager.activeRecord(f.threadId)).toBeUndefined();
  expect(f.task.temporaryToolGrant?.endReason).toBe("different request");
});

it("keeps a running grant on a verified addition from the issuer's next owner turn", async () => {
  const f = fixture();
  await f.activate();
  const { rpc } = f.mount();
  const next = { ...f.issuer, generation: "later" };
  f.manager.begin(next, { excluded: false });
  f.manager.beforeAddition(f.threadId, f.chief.id, f.chief.threadId, "job", "later");
  expect(await rpc(list)).toHaveProperty("result");
  f.manager.revoke(f.threadId, "manual");
});

it("retires credentials and remembered decisions on terminal status, policy change, unrelated message or archive", async () => {
  for (const end of ["completed", "failed", "cancelled", "policy", "archive", "message", "unrelated", "unverified"] as const) {
    const f = fixture();
    await f.activate();
    const { rpc } = f.mount();
    if (end === "policy") f.chief.chiefOfStaff = false;
    else if (end === "archive") f.task.archivedAt = Date.now();
    else if (end === "message") f.manager.begin(f.turn, { excluded: false });
    else if (end === "unverified") f.manager.unverifiedInput(f.threadId);
    else if (end === "unrelated") f.manager.beforeAddition(f.threadId, f.chief.id, "other", "job", "root");
    else f.node.status = end;
    f.manager.reconcile();
    expect(f.manager.granted(f.threadId)).toBe(false);
    expect(f.reset).toHaveBeenCalledWith(f.bot.id, f.threadId, true);
    expect(await rpc(invoke(target))).toHaveProperty("error");
  }
});

it("rechecks after a slow list or approval and rejects a call revoked before dispatch", async () => {
  const f = fixture();
  await f.activate();
  const { rpc } = f.mount();
  f.request.mockImplementationOnce(async () => {
    f.manager.revoke(f.threadId, "manual");
    return { tools: f.tools };
  });
  expect(await rpc(invoke(target))).toHaveProperty("error");
  expect(f.request.mock.calls.some(([method]) => method === "tools/call")).toBe(false);
  expect(await rpc(invoke(target))).toHaveProperty("error");
  expect(f.close).toHaveBeenCalledTimes(2);
});

it("invalidates persisted grants on boot and ignores late cursors without affecting legacy tasks", async () => {
  const f = fixture();
  f.store.setResumeCursor(f.bot.id, "engine", "previous", f.threadId);
  f.store.setHandedMessages(f.bot.id, f.threadId, "engine", { ids: ["one"] });
  await f.activate();
  const store = new Store(selection);
  const fresh = createTemporaryToolGrants({ ...f.deps, store });
  const task = store.taskByThread(f.bot.id, f.threadId)!;
  expect(fresh.granted(f.threadId)).toBe(false);
  expect(task.temporaryToolGrant?.endReason).toBe("restart");
  store.setResumeCursor(f.bot.id, "engine", "late", f.threadId);
  store.setHandedMessages(f.bot.id, f.threadId, "engine", { ids: ["late"] });
  expect(task.resumeCursors).toEqual({});
  expect(task.handedMessages).toBeUndefined();
  store.setResumeCursor(f.bot.id, "engine", "static", f.bot.threadId);
  expect(store.taskByThread(f.bot.id, f.bot.threadId)?.resumeCursors.engine).toBe("static");
  f.manager.revoke(f.threadId, "manual");
});

function commandFixture() {
  const f = fixture();
  const command = tool("run_command");
  Object.assign(command.inputSchema.properties, { timeout_seconds: { type: "number" }, timeout_ms: { type: "number" }, timeout: { type: "number" } });
  f.tools[0] = command;
  f.call.temporary_tool_grant!.allow = ["mcp:vps:run_command"];
  return { ...f, command: (args = {}) => ({ ...invoke(target), params: { name: command.name, arguments: { alias: target, ...args } } }) };
}

it.each([
  [{ timeout_seconds: 600 }, 630_000],
  [{ timeout_ms: 300_000 }, 330_000],
  [{ timeout: 240 }, 270_000],
  [{}, 120_000],
  [{ timeout_seconds: -1 }, 120_000],
  [{ timeout_ms: 1e15 }, 8 * 3600_000],
] as const)("applies the declared temporary tool timeout for %j without rewriting arguments", async (args, budget) => {
  const f = commandFixture();
  await f.activate();
  const { rpc } = f.mount();
  const timer = vi.spyOn(AbortSignal, "timeout");
  try {
    const frame = f.command(args);
    expect(await rpc(frame)).toHaveProperty("result");
    expect(timer).toHaveBeenCalledWith(budget);
    expect(f.request).toHaveBeenCalledWith("tools/call", frame.params, expect.any(AbortSignal));
  } finally {
    timer.mockRestore();
    f.manager.revoke(f.threadId, "manual");
  }
});

it("reports a temporary tool timeout without retiring the token or interrupting the turn", async () => {
  const f = commandFixture();
  await f.activate();
  const { rpc } = f.mount();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  f.request.mockResolvedValueOnce({ tools: f.tools }).mockImplementationOnce(async () => {
    deadline.abort();
    throw new McpHttpError("network", "aborted");
  });
  const answer = await rpc(f.command({ timeout_seconds: 600 }));
  expect(answer).toMatchObject({ id: 2, result: { isError: true, content: [{ text: expect.stringContaining("Tool call timeout") }] } });
  expect(f.task.temporaryToolGrant?.revokedAt).toBeUndefined();
  expect(f.reset).not.toHaveBeenCalled();
  expect(f.retire).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(await rpc(f.command())).toHaveProperty("result");
  f.manager.revoke(f.threadId, "manual");
});

it("keeps upstream timeouts local to the call, but retires an unavailable service", async () => {
  const f = commandFixture();
  await f.activate();
  const { rpc } = f.mount();
  for (const error of [new McpRpcError(-32001, "Request timed out"), new McpHttpError("status", "HTTP 504", 504)]) {
    f.request.mockResolvedValueOnce({ tools: f.tools }).mockRejectedValueOnce(error);
    expect(await rpc(f.command())).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining("Tool call timeout") }] } });
    expect(f.reset).not.toHaveBeenCalled();
  }
  f.request.mockRejectedValueOnce(new McpHttpError("network", "the server stopped"));
  expect(await rpc(f.command())).toMatchObject({ error: { code: -32001 } });
  expect(f.task.temporaryToolGrant?.endReason).toBe("unavailable");
  expect(f.reset).toHaveBeenCalledWith(f.bot.id, f.threadId, true);
});

it("drops a timed out connection attempt without ending concurrent calls or caching its rejection", async () => {
  const frozen = freezeCatalog("vps", ["mcp:vps:host_info"], [target], [tool()]);
  const open = vi.fn().mockImplementationOnce((_spec, signal: AbortSignal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new McpHttpError("network", "aborted")), { once: true });
  })).mockResolvedValue({ request: async () => ({ tools: [tool()] }), close: async () => {} });
  const proxy = new TemporaryProxy(open, frozen);
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const rpc = () => proxy.respond("vps", invoke(target), () => spec);
  const pair = [rpc(), rpc()];
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  for (const answer of await Promise.all(pair)) expect(answer).toMatchObject({ result: { isError: true } });
  expect(await rpc()).toMatchObject({ result: { tools: [tool()] } });
  expect(open).toHaveBeenCalledTimes(2);
  proxy.close();
});

it("expires the grant during a longer call and rejects the late result", async () => {
  vi.useFakeTimers();
  const f = commandFixture();
  f.call.temporary_tool_grant!.ttl_minutes = 1;
  await f.activate();
  const { rpc } = f.mount();
  f.request.mockResolvedValueOnce({ tools: f.tools }).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(60_000);
    return { content: [] };
  });
  expect(await rpc(f.command({ timeout_seconds: 600 }))).toMatchObject({ error: { code: -32001 } });
  expect(f.task.temporaryToolGrant?.endReason).toBe("expired");
  expect(f.reset).toHaveBeenCalledWith(f.bot.id, f.threadId, true);
});

it("closes on a hidden catalog, changed schema or unavailable proxy without retrying a direct transport", async () => {
  const close = vi.fn(async () => {});
  const hidden = { ...tool(), _meta: { ui: { visibility: ["app"] } } };
  await expect(inspectTools(async () => ({ request: async () => ({ tools: [hidden] }), close }), spec)).rejects.toThrow();
  expect(close).toHaveBeenCalledOnce();
  const f = fixture();
  await f.activate();
  const { rpc } = f.mount();
  f.tools[0]!.inputSchema.required = [];
  expect(await rpc(invoke(target))).toHaveProperty("error");
  expect(f.manager.granted(f.threadId)).toBe(false);
  expect(f.retire).toHaveBeenCalledOnce();
  expect(f.request.mock.calls.some(([method]) => method === "tools/call")).toBe(false);
});

it("T13 个人文件目录限制、独占上传、固定到期和结束回收", async () => {
  const { realpathSync, mkdtempSync, symlinkSync, rmSync, readFileSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { directory, relativeFile } = await import("./personal-tools.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "temporary-files-")));
  const root = join(dir, "project");
  mkdirSync(root);
  writeFileSync(join(dir, "external"), "private");
  symlinkSync(join(dir, "external"), join(root, "link"));
  symlinkSync(dir, join(root, "elsewhere"));
  try {
    expect(directory("C:\\Users\\Owner\\Project")).toBe(true);
    expect(directory("/Users/owner/Project")).toBe(true);
    for (const bad of ["../x", "..\\x", "/tmp/x", "C:\\secret", "a//b", "foo:bar", "CON.txt", "a/.. /other"]) expect(relativeFile(bad)).toBe(false);
    const f = fixture();
    f.deps.validRoot = () => true;
    f.call.temporary_tool_grant = { allow: ["mcp:vps:read_file", "mcp:vps:upload_file", "mcp:vps:download_file", "mcp:vps:host_resources"],
      targets: [target], directories: [{ alias: target, root }] };
    const catalog = [{ name: "run_command", inputSchema: { type: "object", properties: { alias: { type: "string" }, command: { type: "string" } }, required: ["alias", "command"] } }];
    f.deps.open = async () => ({ close: async () => {}, request: async (method, params) => {
      if (method === "tools/list") return { tools: catalog };
      const call = params as { name: string; arguments: { command: string } };
      expect(call.name).toBe("run_command");
      const result = spawnSync("sh", ["-c", call.arguments.command], { encoding: "utf8", cwd: dir });
      return { status: result.status, out: result.stdout };
    } });
    f.tools.splice(0, f.tools.length, ...catalog);
    f.request.mockImplementation(async (method: string, ...args: unknown[]) =>
      (await f.deps.open!(spec, new AbortController().signal)).request(method, args[0] as Record<string, unknown>, new AbortController().signal));
    vi.useFakeTimers();
    await f.activate();
    const { rpc } = f.mount();
    const run = (name: string, path: string, extra = {}) => rpc({ ...list, method: "tools/call", params: { name, arguments: { alias: target, path, ...extra } } });
    expect(await run("run_command", "x")).toHaveProperty("error");
    expect(await rpc({ ...list, method: "tools/call", params: { name: "host_resources", arguments: { alias: target } } }))
      .toMatchObject({ result: { status: 0, out: expect.stringContaining("total=") } });
    expect(await run("upload_file", "new", { base64: "YWJj" })).toMatchObject({ result: { status: 0 } });
    expect(await run("read_file", "new")).toMatchObject({ result: { status: 0, out: expect.stringContaining("abc") } });
    expect(await run("download_file", "new")).toMatchObject({ result: { status: 0, out: expect.stringContaining("YWJj") } });
    expect(await run("upload_file", "new", { base64: "eHl6" })).toMatchObject({ result: { status: 1 } });
    expect(readFileSync(join(root, "new"), "utf8")).toBe("abc");
    const { personalOperation } = await import("./personal-tools.ts");
    const whole = personalOperation("read_file", ["mac"], [])!;
    const file = (path: string) => whole.call({ alias: "mac", path });
    const local = spawnSync("sh", ["-c", file(join(root, "new"))!.arguments.command], { encoding: "utf8" });
    expect(local.status).toBe(0);
    expect(JSON.parse(local.stdout)).toEqual({ text: "abc" });
    expect(file("C:/Users/Owner/data.txt")?.arguments.command).toMatch(/^python /);
    expect(file("relative")).toBeUndefined();
    expect(file("/demo/../other")).toBeUndefined();
    expect(await run("read_file", "../external")).toHaveProperty("error");
    for (const path of ["link", "elsewhere/external"]) expect(await run("read_file", path)).toMatchObject({ result: { status: 1 } });
    const expires = f.task.temporaryToolGrant!.expiresAt;
    vi.advanceTimersByTime(31 * 60_000);
    await run("read_file", "new");
    expect(f.task.temporaryToolGrant!.expiresAt).toBe(expires);
    f.node.status = "completed";
    f.manager.reconcile();
    expect(await run("read_file", "new")).toHaveProperty("error");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("已完成派单的返工重新核验主人、目录、设备和工具范围", async () => {
  const f = fixture();
  f.deps.validRoot = () => true;
  await f.activate();
  f.call.rework = true;
  f.call.thread = f.threadId;
  const busy = await f.prepare();
  expect(() => f.manager.pending(busy, f.threadId)).toThrow("still active");
  f.node.status = "completed";
  f.manager.reconcile();
  const draft = await f.prepare();
  f.manager.pending(draft, f.threadId);
  expect(f.task.temporaryToolGrant?.grantId).toBe(draft.record.grantId);
  f.manager.discard(draft, f.threadId);
  f.call.thread = "new";
  expect((await f.prepare()).record.grantId).not.toBe(f.task.temporaryToolGrant!.grantId);
  f.call.temporary_tool_grant!.ttl_minutes = 240;
  expect((await f.prepare()).ttl).toBe(240 * 60_000);
  delete f.call.temporary_tool_grant!.ttl_minutes;
  f.deps.validRoot = () => false;
  await expect(f.prepare()).rejects.toThrow("Invalid owner request");
});

it("rechecks a second hop and rework against the direct parent, including its deadline", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.call.temporary_tool_grant = { allow: ["mcp:vps:*", "agents:coordinate_bots", "native:read"], targets: [target], ttl_minutes: 90 };
  await f.activate();
  const parent = f.manager.activeRecord(f.threadId)!;
  f.access.set(f.threadId, turnAccess({ bot_id: {}, routine_id: {}, excluded_targets: [] },
    { botId: f.bot.id, main: false, chief: false, ownerRequest: false, temporary: parent }));
  f.manager.begin(f.turn, { excluded: false, assignment: f.node.id });
  const worker = f.store.createBot({ name: "Worker" });
  const issue = async (rework: boolean, ttl: number, allow: string[], targets = [target]) => {
    const draft = await f.manager.prepare(f.turn, { ...f.call, botIds: [worker.id], rework,
      temporary_tool_grant: { allow, targets, ttl_minutes: ttl } }, worker.id);
    const task = f.store.createTask(worker.id, "Execution", false, undefined,
      { botId: f.bot.id, threadId: f.threadId, name: f.bot.name, at: Date.now() })!;
    const child = { ...f.node, id: task.threadId, botId: worker.id, parentId: f.node.id, threadId: task.threadId };
    f.rows.set(child.id, child);
    f.manager.pending(draft, child.threadId);
    f.manager.activate(draft, child.threadId, child, false);
    return child;
  };
  const first = await issue(false, 20, ["native:read"]);
  first.status = "completed";
  f.manager.reconcile();
  vi.advanceTimersByTime(10 * 60000);
  await expect(issue(true, 81, ["native:read"])).rejects.toThrow("deadline");
  await expect(issue(true, 10, ["native:command"])).rejects.toThrow("Tool");
  await expect(issue(true, 10, ["native:read"], ["other"])).rejects.toThrow("Target");
  const second = await issue(true, 30, ["mcp:vps:host_info"]);
  expect(f.manager.activeRecord(second.threadId)?.expiresAt).toBe(Date.now() + 30 * 60000);
  f.manager.revoke(f.threadId, "manual");
  expect(f.manager.granted(second.threadId)).toBe(false);
});

it("accepts a Chief self-thread grant only with the matching self address", async () => {
  const f = fixture();
  const own = { ...f.call, botIds: [f.chief.id], ownThread: {}, temporary_tool_grant: { allow: ["native:read"] } };
  expect((await f.manager.prepare(f.issuer, own, f.chief.id)).record.allow).toEqual(["native:read"]);
  await expect(f.manager.prepare(f.issuer, own, f.bot.id)).rejects.toThrow();
});

it.each([
  ["native", ["native:read"], undefined, false],
  ["shared", ["shared_computer"], "17.dev", true],
  ["mixed", ["shared_computer", "native:read"], "17.dev", true],
  ["alias", ["shared_computer"], "mac", true],
  ["file", ["shared_computer"], "mac", true],
  ["routine", ["shared_computer"], "17.dev", true],
  ["replacement", ["mcp:vps:host_status"], "mac", false],
  ["expired", ["shared_computer"], "mac", false],
  ["external", ["shared_computer"], "mac", false],
  ["delegation", ["shared_computer", "native:read"], "mac", true],
] as const)("keeps service targets separate for %s", async (kind, allow, id, available) => {
  const f = fixture();
  const selector = kind === "file" ? "mcp:vps:read_file" : "mcp:vps:host_status";
  const directories = [{ alias: "lab", root: "/demo/data" }];
  const base = { allow: [selector, "agents:coordinate_bots"], targets: ["lab"], directories };
  const temporary = { allow: [...allow], targets: id ? [id] : undefined, expiresAt: kind === "expired" ? 10 : 20 };
  const access = turnAccess({ bot_id: kind === "routine" ? {} : { b: base }, routine_id: { job: base },
    excluded_targets: ["excluded"], computer_aliases: { "17.dev": "mac" } }, {
    botId: "b", chief: false, main: false, ownerRequest: false, temporary, now: 15,
    routineId: kind === "routine" ? "job" : undefined, external: kind === "external",
  });
  expect(computerAllowed(access, { id: "17.dev", name: "Desktop" })).toBe(available);
  expect(computerAllowed(access, { id: "lab", name: "Other" })).toBe(false);
  const targets = kind === "external" ? [] : [kind === "replacement" ? "mac" : "lab"];
  expect(serviceTargets(access, "vps")).toEqual({ targets, directories: targets.includes("lab") ? directories : [] });
  if (kind === "delegation") {
    const child = (allow: string[], target?: string) => checkChild(access, { allow, targets: target ? [target] : undefined }, 15);
    expect(() => child(["shared_computer"], "17.dev")).not.toThrow();
    expect(() => child(["shared_computer"])).toThrow("Missing targets");
    expect(() => child(["shared_computer"], "excluded")).toThrow("Excluded target");
    expect(() => child([selector], "mac")).toThrow("Target outside");
    expect(() => child([selector, "shared_computer"], "17.dev")).toThrow("Target outside");
  }
  if (kind === "external") return;
  f.tools.splice(0, 1, tool("run_command"));
  try {
    await f.manager.scopeTargets(f.turn, access, { vps: spec });
    const binding = f.mint.mock.calls[0][0];
    expect(await f.manager.respond(binding, "vps", list)).toMatchObject({
      result: { tools: [{ inputSchema: { properties: { alias: { enum: targets } } } }] },
    });
  } finally { f.manager.disconnect(); }
});

it("incremental resume keeps a running sibling's grant and its original expiry through an addition", async () => {
  const f = fixture();
  await f.activate();
  const grant = structuredClone(f.task.temporaryToolGrant);
  const { rpc } = f.mount();
  f.rows.set("fast", { ...f.node, id: "fast", threadId: "other", status: "completed" });
  for (const status of ["waiting", "resume", "running"] as const) {
    f.root.status = status;
    f.manager.reconcile();
  }
  f.manager.begin(f.issuer, { assignment: "root", resumed: true, excluded: false });
  f.manager.beforeAddition(f.threadId, f.chief.id, f.chief.threadId, "job", "root");
  expect(f.manager.activeRecord(f.threadId)).toEqual(grant);
  expect(await rpc(list)).toHaveProperty("result");
  f.node.status = "completed";
  f.manager.reconcile();
  expect(f.manager.activeRecord(f.threadId)).toBeUndefined();
});

it.each(["expired", "revoked", "replaced", "ended", "paused", "different record"])(
  "checks the mounted browser grant again when the turn is %s", async reason => {
    vi.useFakeTimers();
    const f = fixture();
    f.bot.browser = false;
    f.call.temporary_tool_grant = { allow: ["browser"] };
    expect(f.manager.browserGranted(f.turn)).toBe(false);
    await f.activate();
    const temporary = f.manager.activeRecord(f.threadId)!;
    const access = turnAccess({ bot_id: {}, routine_id: {}, excluded_targets: [] },
      { botId: f.bot.id, main: false, chief: false, ownerRequest: false, temporary });
    f.access.set(f.threadId, access);
    expect(access.allow).toContain("browser");
    expect(f.manager.browserGranted(f.turn)).toBe(false);
    f.mount();
    expect(f.manager.browserGranted(f.turn)).toBe(true);
    expect(f.manager.browserGranted({ ...f.turn, botId: f.chief.id })).toBe(false);
    switch (reason) {
      case "expired": vi.setSystemTime(temporary.expiresAt); break;
      case "revoked": f.manager.revoke(f.threadId, "manual"); break;
      case "replaced": f.generation.set(f.threadId, "next"); break;
      case "ended": f.manager.endTurn(f.threadId, f.turn.generation); break;
      case "paused": f.node.status = "waiting"; break;
      case "different record": f.access.set(f.threadId, { ...access, temporary: { ...temporary } }); break;
    }
    expect(f.manager.browserGranted(f.turn)).toBe(false);
    f.manager.disconnect();
  },
);

it("does not treat an unrelated grant or static tool selection as a temporary browser", async () => {
  const f = fixture();
  f.call.temporary_tool_grant = { allow: ["native:read"] };
  await f.activate();
  f.access.set(f.threadId, turnAccess({ bot_id: { [f.bot.id]: { allow: ["browser"] } }, routine_id: {}, excluded_targets: [] },
    { botId: f.bot.id, main: false, chief: false, ownerRequest: false, temporary: f.manager.activeRecord(f.threadId) }));
  f.mount();
  expect(f.manager.browserGranted(f.turn)).toBe(false);
  f.manager.disconnect();
});

it.each([
  [undefined, undefined], [undefined, "/demo/project"], ["/demo", "/demo"], ["/demo", "/demo/project"],
  ["C:/Users/Owner", "C:/Users/Owner/Project"],
])("passes a managed file grant between workers from %s to %s", async (from, to) => {
  const f = fixture();
  const selector = "mcp:vps:read_file";
  const scope = (root?: string) => ({ targets: ["mac"], directories: root ? [{ alias: "mac", root }] : undefined });
  f.tools[0] = tool("run_command");
  f.call.temporary_tool_grant = { allow: ["agents:coordinate_bots", selector], ...scope(from) };
  try {
    await f.activate();
    const parent = f.manager.activeRecord(f.threadId)!;
    f.access.set(f.threadId, turnAccess({ bot_id: {}, routine_id: {}, excluded_targets: ["example-pc"] },
      { botId: f.bot.id, main: false, chief: false, ownerRequest: false, temporary: parent }));
    f.manager.begin(f.turn, { excluded: false, assignment: f.node.id });
    const worker = f.store.createBot({ name: "Execution" });
    const issue = (root?: string, alias = "mac", name = selector) => f.manager.prepare(f.turn, { ...f.call,
      botIds: [worker.id], temporary_tool_grant: { allow: [name], ...scope(root), targets: [alias] } }, worker.id);
    await expect(issue(undefined, "example-pc")).rejects.toThrow("Excluded target");
    await expect(issue(undefined, "other")).rejects.toThrow("Target outside");
    await expect(issue(undefined, "mac", "mcp:vps:run_command")).rejects.toThrow("Tool outside");
    if (from) {
      for (const other of [undefined, from + "-two", "/other", "D:/Users/Owner"]) {
        await expect(issue(other)).rejects.toThrow("Directory outside");
      }
    }
    const draft = await issue(to);
    expect(draft.record.directories).toEqual(scope(to).directories);
    const file = draft.frozen.get(selector)!;
    expect(file.accepts({ alias: "mac", path: to ? "data.txt" : "/demo/data.txt" })).toBe(true);
    expect(file.accepts({ alias: "mac", path: to ? "/outside/data.txt" : "data.txt" })).toBe(false);
    expect(file.accepts({ alias: "example-pc", path: "/demo/data.txt" })).toBe(false);
  } finally { f.manager.disconnect(); }
});

it("keeps the Chief service direct and separates routine targets by tool", async () => {
  const f = fixture();
  const custom = { vps: spec };
  await f.manager.scopeTargets(f.issuer, f.access.get(f.issuer.threadId)!, custom);
  expect(custom.vps).toBe(spec);
  const parent = turnAccess({ excluded_targets: ["example-pc"], bot_id: { b: {
    allow: ["agents:coordinate_bots", "mcp:vps:host_info"], targets: ["mac"] } },
    routine_id: { job: { allow: ["mcp:vps:run_command"], targets: ["example-pc"] } } },
    { botId: "b", chief: false, main: false, ownerRequest: false, routineId: "job" });
  const issue = (alias: string) => checkChild(parent, { allow: ["mcp:vps:run_command"], targets: [alias] });
  expect(() => issue("example-pc")).not.toThrow();
  expect(() => issue("mac")).toThrow("Target outside");
});

const routineTurn = { botId: "b1", chief: false, main: false, ownerRequest: false, routineId: "r1" };

it.each([true, false])("combines named and wildcard targets at dispatch (named first %s)", async namedFirst => {
  const f = fixture();
  const named = { allow: ["mcp:vps:run_command", "mcp:vps:read_file"], targets: ["example-pc"],
    directories: [{ alias: "example-pc", root: "C:/Work" }] };
  const all = { allow: ["mcp:vps:*"], targets: ["tokyo"] };
  const access = turnAccess({ bot_id: { b1: namedFirst ? named : all }, routine_id: { r1: namedFirst ? all : named },
    excluded_targets: ["example-pc"] }, routineTurn);
  f.tools[0] = tool("run_command");
  Object.assign(f.tools[0].inputSchema.properties, { command: { type: "string" } });
  try {
    await f.manager.scopeTargets(f.turn, access, { vps: spec });
    const call = (name: string, alias: string, args = {}) => f.manager.respond(f.mint.mock.calls[0][0], "vps",
      { ...list, method: "tools/call", params: { name, arguments: { alias, ...args } } });
    for (const alias of ["example-pc", "tokyo"]) {
      expect(await call("run_command", alias, { command: "id" })).toHaveProperty("result");
      expect(await call("read_file", alias, { path: alias === "tokyo" ? "/demo/a" : "a" })).toHaveProperty("result");
    }
    expect(await call("read_file", "example-pc", { path: "C:/Other/a" })).toHaveProperty("error");
    expect(await call("host_status", "example-pc")).toHaveProperty("error");
    expect(await call("run_command", "other", { command: "id" })).toHaveProperty("error");
  } finally { f.manager.disconnect(); }
});

it.each([true, false])("combines whole and directory grants by matching target (whole first %s)", async wholeFirst => {
  const f = fixture();
  const read = "mcp:vps:read_file";
  const whole = { allow: [read], targets: ["mac"] };
  const limited = { allow: [read, "agents:coordinate_bots"], targets: ["mac", "lab"],
    directories: [{ alias: "mac", root: "/Users/me/sub" }, { alias: "lab", root: "/demo/data" }] };
  const access = turnAccess({ bot_id: { b1: wholeFirst ? whole : limited },
    routine_id: { r1: wholeFirst ? limited : whole }, excluded_targets: [] }, routineTurn);
  expect(access.directories).toEqual([limited.directories[1]]);
  expect(serviceTargets(access, "vps").directories).toEqual(access.directories);
  expect(() => checkChild(access, whole)).not.toThrow();
  expect(() => checkChild(access, { ...whole, targets: ["lab"] })).toThrow("Directory outside");
  const otherTool = turnAccess({ bot_id: { b1: limited }, routine_id: { r1: { ...whole, allow: ["mcp:vps:host_status"] } },
    excluded_targets: [] }, routineTurn);
  expect(() => checkChild(otherTool, whole)).toThrow("Directory outside");
  f.tools[0] = tool("run_command");
  try {
    await f.manager.scopeTargets(f.turn, access, { vps: spec });
    const call = (alias: string) => f.manager.respond(f.mint.mock.calls[0][0], "vps",
      { ...list, method: "tools/call", params: { name: "read_file", arguments: { alias, path: "/elsewhere/a" } } });
    expect(await call("mac")).toHaveProperty("result");
    expect(await call("lab")).toHaveProperty("error");
  } finally { f.manager.disconnect(); }
});

it("passes shared computers and host operations independently of managed files", () => {
  const id = "6c806af6-a012-41c5-83fc-a5785eba10cd";
  const alias = "example-pc";
  const config = { excluded_targets: [alias], computer_aliases: { [id]: alias }, routine_id: {} };
  const access = turnAccess({ ...config, bot_id: { b1: {
    allow: ["agents:coordinate_bots", "shared_computer", "mcp:vps:*"], targets: [alias],
    directories: [{ alias, root: "C:/Work" }],
  } } }, routineTurn);
  const lend = (allow: string, target = alias, root?: string) => checkChild(access, grantSchema.parse({
    allow: [allow], targets: [target], directories: root ? [{ alias: target, root }] : undefined,
  }));
  for (const selector of ["shared_computer", "mcp:vps:host_status", "mcp:vps:run_command"]) {
    expect(() => lend(selector)).not.toThrow();
    expect(() => lend(selector, alias, "C:/Work/sub")).not.toThrow();
    expect(() => lend(selector, alias, "C:/Other")).toThrow("Directory outside");
  }
  expect(() => lend("shared_computer", id)).not.toThrow();
  expect(() => lend("mcp:vps:host_status", id)).toThrow("Excluded target");
  for (const name of ["read_file", "download_file", "upload_file", "*"]) {
    expect(() => lend("mcp:vps:" + name)).toThrow("Directory outside");
    expect(() => lend("mcp:vps:" + name, alias, "C:/Work/sub")).not.toThrow();
  }
  const byId = turnAccess({ ...config, bot_id: { b1: {
    allow: ["agents:coordinate_bots", "shared_computer"], targets: [id],
  } } }, routineTurn);
  const share = (target: string) => checkChild(byId, { allow: ["shared_computer"], targets: [target] });
  expect(() => share(alias)).not.toThrow();
  expect(() => share("other")).toThrow("Target outside");
});

it("prepares a second shared or status grant without copying the file directory", async () => {
  const f = fixture();
  const id = "6c806af6-a012-41c5-83fc-a5785eba10cd";
  const alias = "example-pc";
  const directories = [{ alias, root: "C:/Work" }];
  f.tools[0] = tool("run_command");
  f.call.temporary_tool_grant = { allow: ["agents:coordinate_bots", "shared_computer", "mcp:vps:read_file", "mcp:vps:host_status"],
    targets: [alias], directories };
  try {
    await f.activate();
    f.access.set(f.threadId, turnAccess({ bot_id: {}, routine_id: {}, excluded_targets: [alias], computer_aliases: { [id]: alias } },
      { ...routineTurn, botId: f.bot.id, temporary: f.manager.activeRecord(f.threadId) }));
    f.manager.begin(f.turn, { excluded: false, assignment: f.node.id });
    const worker = f.store.createBot({ name: "Worker" });
    const issue = (name: string, target = alias) => f.manager.prepare(f.turn, { ...f.call, botIds: [worker.id],
      temporary_tool_grant: { allow: [name], targets: [target] } }, worker.id);
    await expect(issue("shared_computer", id)).resolves.toMatchObject({ record: { targets: [id] } });
    await expect(issue("shared_computer")).resolves.toMatchObject({ record: { targets: [alias] } });
    await expect(issue("mcp:vps:host_status")).resolves.toMatchObject({ record: { targets: [alias] } });
    await expect(issue("mcp:vps:read_file")).rejects.toThrow("Directory outside");
    await expect(issue("mcp:vps:run_command")).rejects.toThrow("Tool outside");
  } finally { f.manager.disconnect(); }
});
