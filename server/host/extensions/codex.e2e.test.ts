import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { check as checkSource } from "../../../extensions/codex/index.ts";
import { createCodexResetCredits } from "../../boot/stats-routes.ts";
import { ensureDirs } from "../../config.ts";
import { installedDrivers } from "../../drivers/builtIn.ts";
import { CodexDriver } from "../../drivers/codex.ts";
import { parseCodexUsage, planAccountsFromInstances } from "../../plan-usage.ts";
import { recordEvents } from "../../testing/events.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import { codexDriver, type CodexInstance } from "./codex-provider.ts";
import { createExtensionRuntime } from "./runtime.ts";

const dir = mkdtempSync(join(tmpdir(), "codex-extension-"));
const root = join(dir, "installed");
const catalog = createExtensionCatalog(root, probeEntry);
const key = (version: string) => ({ kind: "executor" as const, id: "codex", version });
const old = key("1.0.0"), next = key("1.1.0"), other = key("2.0.0"), broken = key("1.2.0");
const built = join(dir, "codex", old.version);
const fake = pathToFileURL(resolve("server/testing/fake-codex-app-server.ts")).href;
const live = new Set<CodexInstance>();
const home = (id: string) => join(dir, id, "codex");
const dump = (id = "account") => join(dir, id, "turn.json");
const read = (id?: string) => JSON.parse(readFileSync(dump(id), "utf8"));
const cli = (version: string) => join(dir, "cli-" + version + ".mjs");
const a = "0.180.0", b = "0.181.0";
const originalTarget = { version: old.version, cli: cli(a), cliVersion: a };
const upgrade = { version: next.version, cli: cli(b), cliVersion: b };
const threadId = "conversation";

beforeAll(async () => {
  ensureDirs();
  execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "codex", "--out", dir]);
  expect(await checkSource()).toBe(true);
  catalog.stage(built, old);
  for (const target of [next, other, broken]) {
    const src = join(dir, target.version);
    mkdirSync(src);
    const manifest = JSON.parse(readFileSync(join(built, "manifest.json"), "utf8"));
    writeFileSync(join(src, "manifest.json"), JSON.stringify({ ...manifest, version: target.version }));
    copyFileSync(join(built, "index.mjs"), join(src, "native.mjs"));
    writeFileSync(join(src, "index.mjs"), target === broken ? "export const check = () => false;" : `
      import { open as native } from "./native.mjs";
      export { check } from "./native.mjs";
      export function open(host) {
        const pkg = native(host);
        return { ...pkg, cursorFormat: ${target === other ? '"different"' : "pkg.cursorFormat"},
          create(input, version) {
            return pkg.create({ ...input, environment: { ...input.environment, FAKE_PACKAGE: "${target.version}" } }, version);
          }
        };
      }`);
    catalog.stage(src, target);
  }
  for (const version of [a, b]) {
    writeFileSync(cli(version), `#!/usr/bin/env node
process.env.FAKE_CODEX_VERSION = "codex-cli ${version}";
await import(${JSON.stringify(fake)});
`, { mode: 0o755 });
  }
}, 20000);

beforeEach(async () => { await catalog.activate(old); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all([...live].map(instance => instance.dispose()));
  live.clear();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function start(mode: string, id = "account", version = a, endpoint = false) {
  const driver = codexDriver(root)!;
  mkdirSync(home(id), { recursive: true });
  const instance = await driver.create({
    instanceId: id, enabled: true, displayName: "Test",
    environment: {
      HOME: join(dir, id), CODEX_HOME: home(id), FAKE_CODEX_MODE: mode, FAKE_CODEX_DUMP: dump(id),
      FAKE_CODEX_DUMP_TURNS_ONLY: "1", ...(endpoint ? { OPENMAUSBOT_CODEX_API_KEY: "test-only" } : {}),
    },
    config: driver.decodeConfig({ cli: cli(version), ...(endpoint ? {
      endpoint: { url: "https://fixture.invalid/v1", models: ["example"] },
    } : {}) }),
  });
  live.add(instance);
  await instance.startupModelRefresh;
  return instance;
}

async function revise(current: CodexInstance, target: typeof upgrade) {
  const candidate = await current.prepareRevision(target);
  if (typeof candidate === "string") throw new Error(candidate);
  live.add(candidate);
  await candidate.startupModelRefresh;
  expect(candidate.instanceId).toBe(current.instanceId);
  await current.dispose();
  live.delete(current);
  return candidate;
}

async function card(instance: CodexInstance, cursor?: string) {
  const { adapter } = instance;
  const events = recordEvents(adapter);
  const { turnId } = await adapter.sendTurn({ threadId, text: "helper", cwd: dir, resumeCursor: cursor });
  const opened = await events.until(e => e.type === "request.opened");
  expect(opened).toMatchObject({ threadId, turnId, requestType: "permission", summary: "echo parent continues" });
  expect(events.events.some(e => e.type === "turn.completed")).toBe(false);
  expect(events.events.find(e => e.type === "session.started")).toMatchObject({ sessionId: "codex-thread-1" });
  const pid = adapter.enginePid!(threadId)!;
  expect(pid).toBeGreaterThan(0);
  return async (version: string, pkg?: string) => {
    expect(adapter.enginePid!(threadId)).toBe(pid);
    await adapter.respondToRequest(threadId, opened.requestId!, { behavior: "allow" });
    expect(await events.until(e => e.type === "turn.completed")).toMatchObject({ ok: true, turnId, usage: { input: 7, output: 3 } });
    expect(events.events.filter(e => e.type === "turn.completed")).toHaveLength(1);
    expect(events.events.filter(e => e.type === "request.resolved")).toHaveLength(1);
    expect(JSON.stringify(events.events)).not.toContain("FOREIGN");
    expect(adapter.hasSession(threadId)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
    const { calls, decision, env } = read();
    expect(decision).toEqual({ decision: "approved" });
    expect(env.FAKE_PACKAGE).toBe(pkg);
    expect(env.FAKE_CODEX_VERSION).toBe("codex-cli " + version);
    expect(env.CODEX_HOME).toBe(home("account"));
    const methods = calls.map((c: { method: string }) => c.method);
    expect(methods.filter((m: string) => m === "turn/start")).toHaveLength(1);
    expect(methods).toContain(cursor ? "thread/resume" : "thread/start");
    expect(methods).not.toContain(cursor ? "thread/start" : "thread/resume");
    if (cursor) expect(calls.find((c: { method: string }) => c.method === "thread/resume").params.threadId).toBe(cursor);
    events.stop();
  };
}

it("answers host activation and rollback probes and exits without an active worker", async () => {
  const runtime = createExtensionRuntime(root);
  try {
    runtime.disable(old.id);
    await runtime.activate(old.id, old.version);
    expect(runtime.current(old.id)).toBe(old.version);
    runtime.disable(old.id);
    expect(codexDriver(root)).toBeUndefined();
    await runtime.rollback(old.id, old.version);
    expect(runtime.current(old.id)).toBe(old.version);
    expect(runtime.status()).toEqual([]);
  } finally { await runtime.close(); }
}, 15000);

it("keeps native catalog metadata, resolves the selected package, and respects disable and restore", async () => {
  const driver = installedDrivers(root).find(d => d.driverKind === "codex")!;
  for (const field of ["models", "metadata", "install"] as const) expect(driver[field]).toEqual(CodexDriver[field]);
  expect(driver.defaultConfig()).toEqual(CodexDriver.defaultConfig());
  expect(() => driver.decodeConfig({ authMode: "other" })).toThrow();
  catalog.uninstall(old);
  expect(codexDriver(root)).toBeUndefined();
  catalog.restore(old);
  expect(codexDriver(root)).toBeUndefined();
  await catalog.rollback(old);
  expect(codexDriver(root)?.driverKind).toBe("codex");
});

it("finishes parent cards on their original CLI and resumes the same cursor across upgrade and rollback", async () => {
  const marker = join(home("account"), "marker");
  const first = await start("helper-events");
  writeFileSync(marker, "kept");
  const finish = await card(first);
  await expect(catalog.activate(broken)).rejects.toThrow();
  expect(catalog.current("executor", "codex")).toBe(old.version);
  await catalog.activate(next);
  await expect(first.prepareRevision(upgrade)).resolves.toBe("busy");
  const parallel = await start("happy", "another", b);
  const events = recordEvents(parallel.adapter);
  await parallel.adapter.sendTurn({ threadId: "independent", text: "hello", cwd: dir });
  expect(await events.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  expect(events.events.some(e => e.type === "item.started" && e.itemType === "tool")).toBe(true);
  expect(read("another").env).toMatchObject({ CODEX_HOME: home("another"), FAKE_PACKAGE: next.version });
  await finish(a);
  await expect(first.prepareRevision({ ...upgrade, cliVersion: a })).rejects.toThrow(/Expected Codex CLI/);
  await expect(first.prepareRevision({ ...upgrade, version: broken.version })).rejects.toThrow();
  const second = await revise(first, upgrade);
  const finishNew = await card(second, "codex-thread-1");
  await expect(second.prepareRevision(originalTarget)).resolves.toBe("busy");
  await finishNew(b, next.version);
  const restored = await revise(second, originalTarget);
  expect(catalog.current("executor", "codex")).toBe(next.version);
  await (await card(restored, "codex-thread-1"))(a);
  expect(readFileSync(marker, "utf8")).toBe("kept");
}, 30000);

it("retains the original client for an incompatible cursor without replaying a tool", async () => {
  const original = await start("helper-events");
  await (await card(original))(a);
  await expect(original.prepareRevision({ ...upgrade, version: other.version })).resolves.toBe("incompatible");
  await (await card(original, "codex-thread-1"))(a);
}, 15000);

it("cancels the running card and releases only that app-server", async () => {
  const instance = await start("approval");
  const events = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId, text: "stop", cwd: dir });
  await events.until(e => e.type === "request.opened");
  const pid = instance.adapter.enginePid!(threadId)!;
  await instance.adapter.interruptTurn(threadId);
  expect(await events.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
  expect(instance.idle()).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
}, 15000);

it("reports subscription limits and reads reset cards from the package with a synthetic account", async () => {
  const instance = await start("usage-limit");
  const events = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId, text: "quota", cwd: dir });
  expect(await events.until(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  expect(events.events.find(e => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("5:23 PM") });
  const expiresAt = Date.now() + 3600000;
  const service = await createCodexResetCredits(root, {
    file: join(dir, "credits.json"), sync: () => true,
    accounts: () => planAccountsFromInstances({ account: { driver: "codex" } }),
    api: {
      login: () => ({ token: "fixture", accountId: "synthetic", expired: false }),
      cards: async () => [{ creditId: "RateLimitResetCredit_example", expiresAt }],
      usage: async () => parseCodexUsage({ rate_limit_reset_credits: { applicable_available_count: 1 } }),
      renew: async () => {}, redeem: async () => { throw new Error("unexpected redemption"); },
    },
  });
  service!.start();
  try {
    expect(await service!.act("account", { type: "view" })).toMatchObject({ held: 1, applicable: 1 });
    expect(service!.nearest("account")).toBe(expiresAt);
  } finally { service!.stop(); }
}, 15000);

it("keeps lightweight text and its usage callback inside the selected package", async () => {
  const instance = await start("happy", "endpoint", a, true);
  let respond!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const onUsage = vi.fn();
  const call = instance.generateText!("example", { onUsage });
  await expect(instance.prepareRevision(upgrade)).resolves.toBe("busy");
  respond(Response.json({ output_text: "hello", usage: { input_tokens: 8, output_tokens: 3 } }));
  expect(await call).toBe("hello");
  expect(instance.idle()).toBe(true);
  expect(fetch).toHaveBeenCalledWith("https://fixture.invalid/v1/responses", expect.anything());
  expect(onUsage).toHaveBeenCalledWith({ model: "example", input: 8, output: 3 });
});
