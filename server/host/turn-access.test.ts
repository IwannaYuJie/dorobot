import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TemporaryProxy } from "../temporary-tool-proxy.ts";
import { freezeTool, grantSchema } from "../temporary-tool-policy.ts";
import { checkChild, computerAllowed, mailAllowed, readAccess, selectIntegrations, setBotAccess, turnAccess, type AccessConfig } from "./turn-access.ts";

const empty: AccessConfig = { bot_id: {}, routine_id: {}, excluded_targets: ["excluded"] };
const chief = { botId: "lead", chief: true, main: true, ownerRequest: true };

it("requires a Chief in the main private owner request and strips every integration otherwise", () => {
  expect(turnAccess(empty, chief).scope).toBeUndefined();
  for (const change of [{ chief: false }, { main: false }, { ownerRequest: false }, { external: true }, { routineId: "job" }]) {
    const access = turnAccess(empty, { ...chief, ...change });
    expect(access.scope).toEqual({ allow: [] });
    const spec = { command: "fixture", args: [], env: {} };
    const mounted = { agents: spec, email: spec, browser: spec, custom: { fixture: spec } };
    selectIntegrations(mounted, access.scope);
    expect(mounted).toEqual({});
  }
});

it("delivers internal reports only to the configured mailbox with no mail read, forwarding or Chief rights", () => {
  const config = { ...empty, owner_email: "owner@example.test", bot_id: { lead: {
    allow: ["mcp:qq-notify:send", "mcp:qq-notify:query", "mcp:email:EMAIL_SEND_MESSAGE"],
  } } };
  const report = turnAccess(config, { ...chief, ownerRequest: false });
  expect(report.root).toBe(false);
  expect(turnAccess(config, { ...chief, main: false, selfThread: true }).allow).toEqual([]);
  expect(report.allow).toEqual(config.bot_id.lead.allow);
  const send = (args: object) => mailAllowed(report, { method: "tools/call", params: { name: "EMAIL_SEND_MESSAGE", arguments: args as Record<string, unknown> } });
  expect(send({ to: [config.owner_email] })).toBe(true);
  expect(send({ to: ["other@example.test"] })).toBe(false);
  expect(send({ to: [config.owner_email], bcc: ["other@example.test"] })).toBe(false);
  expect(mailAllowed(report, { method: "tools/call", params: { name: "EMAIL_READ_MESSAGE" } })).toBe(false);
  expect(turnAccess(config, { ...chief, external: true }).allow).toEqual([]);
});

it("uses only explicit routine tools for member webhooks and keeps member tools on ordinary runs", () => {
  const member = { botId: "worker", chief: false, main: false, ownerRequest: false };
  const config = { ...empty, bot_id: { worker: { allow: ["browser"] } }, routine_id: { job: { allow: ["native:read"] } } };
  expect(turnAccess(config, { ...member, webhook: true, routineId: "other" }).scope).toEqual({ allow: [] });
  expect(turnAccess(config, { ...member, webhook: true, routineId: "wait:unknown" }).allow).toEqual([]);
  expect(turnAccess(config, { ...member, webhook: true, routineId: "job" }).allow).toEqual(["native:read"]);
  expect(turnAccess(config, { ...member, routineId: "job" }).allow).toEqual(["browser", "native:read"]);
  expect(turnAccess(config, { ...member, ownerRequest: true, webhook: false }).allow).toEqual(["browser"]);
});

it("reads bot and routine entries on each turn, with separate get, set and clear", () => {
  const dir = mkdtempSync(join(tmpdir(), "access-"));
  const file = join(dir, "turn-access.json");
  try {
    const get = (routineId?: string) => turnAccess(readAccess(file), { ...chief, chief: false, main: false, routineId }).allow;
    expect(get()).toEqual([]);
    const request = { action: "set", bot_id: "lead", access: { allow: ["browser"] } };
    expect(() => setBotAccess(file, false, request)).toThrow();
    expect(() => setBotAccess(file, true, { ...request, routine_id: "job" })).toThrow();
    setBotAccess(file, true, request);
    setBotAccess(file, true, { action: "set", routine_id: "job", access: { allow: ["native:read"] } });
    expect(setBotAccess(file, true, { action: "get", bot_id: "lead" })).toEqual(request.access);
    expect(get("job")).toEqual(["browser", "native:read"]);
    expect(get("another")).toEqual(["browser"]);
    setBotAccess(file, true, { action: "clear", bot_id: "lead" });
    expect(get()).toEqual([]);
    expect(get("job")).toEqual(["native:read"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("selects ordinary host operations from the permanent and temporary lists and keeps Chief management private", () => {
  const dir = mkdtempSync(join(tmpdir(), "builtins-"));
  try {
    const file = join(dir, "turn-access.json");
    const allow = ["trigger", "trigger_info", "attach_file", "session_search", "memory_log", "memory_update",
      "wait_until", "assignment_status"].map(name => "mcp:agents:" + name);
    allow.push("mcp:email:EMAIL_SEND_MESSAGE", "mcp:data:*", "mcp:vps:docs_read");
    setBotAccess(file, true, { action: "set", routine_id: "job", access: { allow } });
    const spec = { command: "fixture", args: [], env: {} };
    const config = { ...readAccess(file), owner_email: "owner@example.test" };
    for (const request of [{ routineId: "job" }, { temporary: { allow, expiresAt: Date.now() + 60000 } }]) {
      const access = turnAccess(config, { ...chief, main: false, ...request });
      const mounted = { agents: spec, email: spec, data: spec, browser: spec };
      selectIntegrations(mounted, access.scope);
      expect(Object.keys(mounted)).toEqual(["agents", "email", "data"]);
      expect(access.scope?.allow).toEqual(allow);
      const send = (to: string) => mailAllowed(access, { method: "tools/call", params: {
        name: "EMAIL_SEND_MESSAGE", arguments: { to: [to] },
      } });
      expect(send(config.owner_email)).toBe(true);
      expect(send("other@example.test")).toBe(false);
    }
    for (const name of ["*", "set_bot_access", "create_bot", "propose_team_setup", "propose_bot_deletion", "manage_room"]) {
      const access = { allow: ["mcp:agents:" + name] };
      expect(grantSchema.safeParse(access).success).toBe(false);
      expect(() => setBotAccess(file, true, { action: "set", bot_id: "worker", access })).toThrow();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("supports scoped self threads and enforces directory boundaries, excluded targets and expiration", () => {
  const temporary = { allow: ["agents:coordinate_bots", "shared_computer", "browser", "native:workspace"],
    targets: ["desktop"], directories: [{ alias: "desktop", root: "/tmp/work" }], expiresAt: 60001 };
  const child = turnAccess(empty, { ...chief, main: false, now: 1, temporary });
  expect(child.root).toBe(false);
  expect(child.scope?.allow).toContain("mcp:browser:*");
  expect(computerAllowed(child, { id: "desktop", name: "fixture" })).toBe(true);
  expect(computerAllowed(child, { id: "desktop", name: "excluded" })).toBe(false);
  expect(computerAllowed(child, { id: "other", name: "other" })).toBe(false);
  expect(turnAccess(empty, { ...chief, main: false, now: 60001, temporary }).allow).toEqual([]);
  const sub = (root: string) => checkChild(child, { allow: ["shared_computer"], targets: ["desktop"], directories: [{ alias: "desktop", root }] }, 1);
  expect(() => sub("/tmp/work/review")).not.toThrow();
  expect(() => sub("/tmp/work-two")).toThrow();
  expect(() => sub("/tmp/work/../other")).toThrow();
  expect(() => checkChild(turnAccess(empty, chief), { allow: ["mcp:vps:run_command"], targets: ["excluded"] })).toThrow();
});

it("checks explicit aliases and instances while permitting command and URL arguments", () => {
  const make = (server: string, name: string, properties: Record<string, unknown>, targets: string[]) => {
    expect(grantSchema.safeParse({ allow: ["mcp:" + server + ":" + name] }).success).toBe(true);
    return freezeTool(server, { name, inputSchema: { type: "object", properties, required: Object.keys(properties) } }, targets);
  };
  const string = { type: "string" };
  const vps = make("vps", "run_command", { alias: string, command: string }, ["fixture"]);
  expect(vps.accepts({ alias: "fixture", command: "date" })).toBe(true);
  expect(vps.accepts({ alias: "excluded", command: "date" })).toBe(false);
  const extract = make("tavily", "tavily_extract", { urls: { type: "array", items: string } }, ["fixture"]);
  expect(extract.accepts({ urls: ["https://example.test/"] })).toBe(true);
  const emulator = make("mumu-lite", "capture", { instance: { type: "integer" } }, ["1"]);
  expect(emulator.accepts({ instance: 1 })).toBe(true);
  expect(emulator.accepts({ instance: 2 })).toBe(false);
  const status = freezeTool("mumu-lite", { name: "status", inputSchema: {
    type: "object", properties: { instance: { type: "integer" } },
  } }, ["1"]);
  expect(status.entry.inputSchema.required).toEqual(["instance"]);
  expect(status.accepts({})).toBe(false);
  expect(status.accepts({ instance: 1 })).toBe(true);
  expect(status.accepts({ instance: 2 })).toBe(false);
});

it("keeps the Chief report mailbox separate from scheduled reminders", () => {
  const cfg = { ...empty, bot_id: { lead: { allow: ["mcp:email:EMAIL_SEND_MESSAGE"] } },
    routine_id: { reminder: { allow: ["mcp:notice:send"] } } };
  expect(turnAccess(cfg, { ...chief, routineId: "reminder" }).allow).toEqual(["mcp:notice:send"]);
  expect(turnAccess(cfg, { ...chief, routineId: "paused" }).allow).toEqual([]);
});

it("respects target exclusions on direct Chief calls while leaving other targets available", async () => {
  const root = turnAccess(empty, chief);
  expect(computerAllowed(root, { id: "id", name: "excluded" })).toBe(false);
  expect(computerAllowed(root, { id: "ok", name: "other" })).toBe(true);
  const calls: unknown[] = [];
  const proxy = new TemporaryProxy(async () => ({
    request: async (_, params) => { calls.push(params); return {}; }, close: async () => {},
  }), new Map(), root.excluded);
  const call = (alias: string) => proxy.respond("vps", { id: 1, jsonrpc: "2.0", method: "tools/call",
    params: { name: "run_command", arguments: { alias } } }, () => ({ command: "fixture", args: [], env: {} }));
  expect(await call("excluded")).toHaveProperty("error");
  expect(await call(" excluded ")).toHaveProperty("error");
  expect(await call("ok")).toHaveProperty("result");
  expect(calls).toHaveLength(1);
  proxy.close();
});

it("matches registered shared computer IDs to the same aliases as delegated targets", () => {
  const cfg = { ...empty, computer_aliases: { pc1: "allowed", pc2: "excluded" } };
  const root = turnAccess(cfg, chief);
  expect(computerAllowed(root, { id: "pc2", name: "office" })).toBe(false);
  expect(() => checkChild(root, { allow: ["shared_computer"], targets: ["pc2"] })).toThrow();
  const child = turnAccess(cfg, { ...chief, temporary: { allow: ["shared_computer"], targets: ["allowed"], expiresAt: Date.now() + 1000 } });
  expect(computerAllowed(child, { id: "pc1", name: "desktop" })).toBe(true);
  expect(computerAllowed(child, { id: "pc2", name: "desktop" })).toBe(false);
});

it("accepts the registered computer ID for a routine delegated by alias", () => {
  const config = { ...empty, computer_aliases: { pc1: "home", pc2: "excluded", pc3: "other" },
    routine_id: { daily: { allow: ["agents:coordinate_bots", "shared_computer", "mcp:vps:run_command"], targets: ["home"] } } };
  const parent = turnAccess(config, { ...chief, routineId: "daily" });
  const lend = (id: string) => checkChild(parent, { allow: ["shared_computer"], targets: [id] });
  expect(() => lend("pc1")).not.toThrow();
  expect(() => lend("pc2")).toThrow("Excluded target");
  expect(() => lend("pc3")).toThrow("Target outside parent scope");
  expect(() => checkChild(parent, { allow: ["mcp:vps:run_command"], targets: ["pc1"] })).toThrow();
});
