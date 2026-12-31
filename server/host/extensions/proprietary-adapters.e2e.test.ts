import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import { TurnAuthenticationRefusedError, type ProviderInstance } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import * as executors from "./process.ts";
import { openProprietary } from "./proprietary-provider.ts";

const dir = mkdtempSync(join(tmpdir(), "proprietary-"));
const catalog = createExtensionCatalog(join(dir, "extensions"), probeEntry);
const muse = join(dir, "muse.mjs");
const cases = [
  { id: "claude", kind: "claudeAgent", cli: resolve("server/testing/fake-claude-cli.ts"), model: "claude-fixture" },
  { id: "pi", kind: "piAgent", cli: resolve("server/testing/fake-pi-cli.ts"), model: "openai/gpt-4o" },
  { id: "muse-code", kind: "museCode", cli: muse, model: "muse-fixture" },
] as const;
type Fixture = typeof cases[number];
const key = (id: string, version = "1.0.0") => ({ kind: "executor" as const, id, version });
const started = vi.spyOn(executors, "startExecutor");
const live = new Set<ProviderInstance>();

const museCli = `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("1.4.9"); process.exit(0); }
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "session";
let turnId;
const notify = (method, fields) => send({ method, params: { sessionId, turnId, ...fields } });
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = result => send({ id, result });
  if (method === "initialize") return result({ schema: { fingerprint: "sha256:fake" }, grantedCapabilities: [] });
  if (method === "model/list") return result({ models: [{ modelId: "muse-fixture", isDefault: true }] });
  if (method === "session/start") return result({ session: { sessionId, modelId: params.modelId } });
  result({ commandId: params.commandId });
  if (method === "turn/interrupt") return notify("turn/completed", { terminal: "cancelled" });
  if (method === "approval/decide") {
    if (params.choiceId !== "once") return notify("turn/completed", { terminal: "failed" });
    notify("item/completed", { item: { turnId, itemId: "bash", kind: "toolCall", tool: "bash", status: "completed", visibleOutput: "ok" } });
    return notify("turn/completed", { terminal: "completed" });
  }
  if (method !== "turn/start") return;
  turnId = params.commandId;
  const text = params.input[0].text;
  if (text === "error") return notify("turn/completed", { terminal: "failed", reason: "fixture error" });
  notify("item/started", { item: { turnId, itemId: "msg", kind: "agentMessage", status: "inProgress" } });
  notify("item/delta", { itemId: "msg", field: "text", delta: "hello" });
  if (text === "hold") return;
  if (text === "approve") return notify("approval/requested", { approvalId: "ask", currentRequirementId: "r",
    toolName: "bash", subject: { command: "echo ok" }, availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }] });
  notify("turn/completed", { terminal: "completed" });
});
`;

beforeAll(async () => {
  ensureDirs();
  writeFileSync(muse, museCli, { mode: 0o755 });
  for (const { id } of cases) {
    const src = join("extensions", id);
    const out = join(dir, id);
    await build({
      entryPoints: [join(src, "index.ts")], outfile: join(out, "index.mjs"),
      bundle: true, platform: "node", target: "node24", format: "esm",
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    });
    copyFileSync(join(src, "manifest.json"), join(out, "manifest.json"));
    catalog.stage(out, key(id));
    await catalog.activate(key(id));
  }
  expect(started).not.toHaveBeenCalled();
}, 30000);

async function open({ id, cli, kind, model }: Fixture, mode = "stream") {
  const version = catalog.current("executor", id);
  if (!version) throw new Error("Package disabled: " + id);
  const { entry } = catalog.installed(key(id, version));
  const environment: Record<string, string> = {};
  if (id === "claude") Object.assign(environment, {
    FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_VERSION: "2.1.295", FAKE_CLAUDE_CHECK: "hang",
    FAKE_CLAUDE_CHECK_LOG: join(dir, "checks"), FAKE_CLAUDE_CONTROL_LOG: join(dir, "decisions"),
    FAKE_CLAUDE_ELICIT: JSON.stringify({ mcp_server_name: "sample", message: "Proceed?", mode: "form",
      requested_schema: { type: "object", properties: {} } }),
  });
  if (id === "pi") environment.FAKE_PI_MODE = mode === "stream" ? "happy" : mode;
  if (id === "muse-code") environment.META_API_KEY = "fixture";
  const instance = await openProprietary(entry, kind, {
    instanceId: id, enabled: true, displayName: id, environment,
    config: id === "claude" ? { cli, endpointModels: [model] } : { cli },
  }, DATA_DIR);
  live.add(instance);
  return instance;
}

async function close(instance: ProviderInstance) {
  await instance.dispose();
  live.delete(instance);
}

afterEach(async () => {
  await Promise.all([...live].map(close));
  for (const { value } of started.mock.results) expect(() => process.kill(value.pid, 0)).toThrow();
  started.mockClear();
});

afterAll(() => {
  started.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

async function turn(instance: ProviderInstance, text: string) {
  const { adapter, instanceId: threadId } = instance;
  const recorder = recordEvents(adapter);
  const { turnId } = await adapter.sendTurn({ threadId, text, cwd: dir, model: instance.models.default, approvalMode: "ask",
    approvalModeNow: () => "ask", engineAdmission: async () => {}, hasTurnDelivery: () => false });
  const until = (type: string) => recorder.until(e => e.type === type && e.turnId === turnId);
  await until("turn.started");
  async function finish() {
    const result = await until("turn.completed");
    recorder.stop();
    expect(recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.every(e => e.provider === instance.driverKind && e.threadId === threadId)).toBe(true);
    return result;
  }
  return { until, finish, threadId, turnId, events: recorder.events };
}

it.each(cases)("discovers models and streams through $kind", async fixture => {
  const instance = await open(fixture);
  const { adapter } = instance;
  await instance.startupModelRefresh;
  await instance.refreshModels!();
  expect(instance.models.options.map(m => m.id)).toContain(fixture.model);
  expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  expect(adapter.capabilities).toMatchObject({ sessionModelSwitch: "in-session", images: true, customMcp: true, queueing: true });
  expect(started).toHaveBeenCalledTimes(1);
  const stream = await turn(instance, "stream");
  expect(await stream.until("content.delta")).toMatchObject({ delta: expect.any(String) });
  expect(await stream.finish()).toMatchObject({ ok: true });
  expect(adapter.hasSession(stream.threadId)).toBe(fixture.id === "muse-code");
  if (fixture.id === "claude") {
    expect(adapter.capabilities.strictResume).toBe(true);
    expect(adapter.cacheKeepWarm!.hold(stream.threadId, Date.now() + 60000)).toBe(true);
    expect(await adapter.cacheKeepWarm!.ping(stream.threadId)).toMatchObject({ ok: true, output: 3 });
    adapter.clearTemporaryTools!(stream.threadId, "fixture");
    expect(adapter.cacheKeepWarm!.hold(stream.threadId, null)).toBe(false);
  }
  if (fixture.id === "muse-code") {
    const next = await turn(instance, "more");
    expect(await next.finish()).toMatchObject({ ok: true });
    expect(next.events.some(e => e.type === "session.started")).toBe(false);
  }
  console.info(fixture.kind, instance.models.default, "stream", started.mock.results[0].value.pid);
}, 20000);

it.each(cases)("routes approval and interrupts $kind", async fixture => {
  const instance = await open(fixture, fixture.id === "claude" ? "hang" : "permission");
  const { adapter } = instance;
  const first = await turn(instance, "approve");
  const card = await first.until("request.opened");
  if (card.type !== "request.opened") throw new Error("Missing approval card");
  expect(adapter.hasSession(first.threadId)).toBe(true);
  expect(await adapter.respondToRequest(first.threadId, card.requestId!, { behavior: "allow" })).toBe("allowed-once");
  await first.until("request.resolved");
  if (fixture.id === "claude") {
    expect(adapter.enginePid!(first.threadId)).toBeGreaterThan(0);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(dir, "decisions"), "utf8")).response.response.action).toBe("accept"));
  } else {
    expect(await first.finish()).toMatchObject({ ok: true });
    expect(first.events.some(e => e.type === "item.completed" && e.itemType === "tool")).toBe(true);
  }
  const held = fixture.id === "claude" ? first : await turn(instance, "hold");
  if (fixture.id === "pi") await held.until("request.opened");
  if (fixture.id === "muse-code") await held.until("content.delta");
  expect(await adapter.steer!(held.threadId, "another")).toBe("steered");
  await adapter.interruptTurn(held.threadId, held.turnId);
  const result = await held.finish();
  expect(result).toMatchObject(fixture.id === "pi" ? { ok: true, stopReason: "cancelled" } : { ok: false, stopReason: "interrupted" });
  if (result.type === "turn.completed") console.info(fixture.kind, card.tool, result.stopReason);
}, 20000);

it.each(cases)("preserves the failure terminal for $kind", async fixture => {
  const instance = await open(fixture, fixture.id === "claude" ? "error-result" : "turn-error");
  const failed = await turn(instance, "error");
  expect(await failed.finish()).toMatchObject({ ok: false });
  expect(failed.events.some(e => e.type === "runtime.error")).toBe(true);
});

it("releases the worker on a driver configuration error", async () => {
  const { entry } = catalog.installed(key("pi"));
  await expect(openProprietary(entry, "piAgent", {
    instanceId: "invalid", displayName: undefined, config: { fullAuto: "no" }, enabled: true, environment: {},
  }, DATA_DIR)).rejects.toThrow("fullAuto");
  expect(started).toHaveBeenCalledTimes(1);
});

it("retains Claude startup refusal types and cancels a helper by request ID", async () => {
  const instance = await open(cases[0], "not-logged-in");
  await expect(instance.adapter.sendTurn({ threadId: "login", text: "hello", cwd: dir, startupRecovery: true }))
    .rejects.toBeInstanceOf(TurnAuthenticationRefusedError);
  const controller = new AbortController();
  const slow = instance.generateText!("This is a connection check.", { signal: controller.signal });
  const aborted = expect(slow).rejects.toThrow();
  await vi.waitFor(() => expect(readFileSync(join(dir, "checks"), "utf8")).toContain("connection check"));
  controller.abort();
  await aborted;
  const usage: unknown[] = [];
  await instance.generateText!("another", { onUsage: u => usage.push(u) });
  expect(usage).toMatchObject([{ input: 15, output: 5, cachedInput: 2, cacheWrite: 3 }]);
}, 15000);

it.each(cases)("rolls back only $id and leaves the other processes usable", async fixture => {
  const { id } = fixture;
  const others = await Promise.all(cases.filter(c => c !== fixture).map(c => open(c)));
  const out = join(dir, id);
  const manifest = join(out, "manifest.json");
  const next = key(id, "1.0.1");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: next.version }));
  catalog.stage(out, next);
  await catalog.activate(next);
  const newer = await open(fixture);
  const worker = started.mock.results.at(-1)!.value;
  expect(started.mock.calls.at(-1)![0]).toContain(next.version);
  await close(newer);
  expect(() => process.kill(worker.pid, 0)).toThrow();
  await catalog.rollback(key(id));
  catalog.uninstall(next);
  const restored = await open(fixture);
  expect(started.mock.calls.at(-1)![0]).toContain("1.0.0");
  expect(started).toHaveBeenCalledTimes(4);
  for (const instance of [...others, restored]) {
    expect(await (await turn(instance, "stream")).finish()).toMatchObject({ ok: true });
  }
  console.info(id, "rollback", started.mock.results.map(r => r.value.pid));
  await close(restored);
  catalog.disable("executor", id);
  await expect(open(fixture)).rejects.toThrow("Package disabled");
  expect(started).toHaveBeenCalledTimes(4);
  await catalog.activate(key(id));
}, 30000);
