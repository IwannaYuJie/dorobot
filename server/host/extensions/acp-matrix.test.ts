import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createExtensionHost } from "../../boot/extensions.ts";
import { ensureDirs } from "../../config.ts";
import type { AnyProviderDriver } from "../../contracts.ts";
import { installedDrivers } from "../../drivers/builtIn.ts";
import { DRIVER_CATALOG } from "../../drivers/catalog.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { acpDrivers, type AcpMapping } from "./acp-provider.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";

const dir = mkdtempSync(join(tmpdir(), "acp-matrix-"));
const root = join(dir, "extensions");
const catalog = createExtensionCatalog(root, probeEntry);
const host = createExtensionHost(dir);
const first = { kind: "executor", id: "acp", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const source = join(dir, first.id, first.version);
const load = createRequire(import.meta.url);
const cli = join(dir, "peer.mjs");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const rows: AcpMapping[] = json("extensions/acp/providers.json");
const loaded = () => Object.keys(load.cache).filter(path => path.startsWith(root) && path.includes("/adapters/"));
const fixture = (driver: string, home: string) => ({
  driver, displayName: "Fixture " + driver,
  config: { cli, fullAuto: true, workspace: home, steer: true },
  environment: {
    HOME: home, USERPROFILE: home, HERMES_HOME: join(home, ".hermes"), KIMI_CODE_HOME: join(home, ".kimi"),
    CLINE_DATA_DIR: join(home, "cline"), CLINE_PROVIDER: "openai-compatible", CLINE_MODEL: "fixture-model",
    CLINE_API_KEY: "fixture-only", OPENCODE_API_KEY: "fixture-only", KIRO_API_KEY: "fixture-only",
    DEEPSEEK_API_KEY: "fixture-only", OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
    FAKE_ACP_DUMP: join(home, "launch.json"), FAKE_ACP_RPC_APPEND_FILE: join(home, "rpc.jsonl"),
    FAKE_ACP_HANG_ON: "hold-this", FAKE_ACP_AUTOPILOT: "1", FAKE_ACP_MODES: "default,accept-edits,bypass",
    FAKE_ACP_MODELS: "opencode/fixture-model,fixture-model", FAKE_ACP_SESSION_MODELS: "fixture-model",
  },
});
function calls(home: string): { pid: number; method: string; cwd: string; sessionId?: string }[] {
  const path = join(home, "rpc.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

beforeAll(async () => {
  ensureDirs();
  const peer = pathToFileURL(resolve("server/testing/fake-acp-cli.ts")).href;
  writeFileSync(cli, `#!/usr/bin/env node
process.env.FAKE_ACP_DUMP += "." + process.pid;
await import(${JSON.stringify(peer)});
`, { mode: 0o755 });
  execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "acp", "--out", dir]);
  catalog.stage(source, first);
  await host.change("activate", first);
}, 30000);

afterAll(async () => {
  await host.close();
  await removeTempDir(dir);
});

it("browses all ACP descriptions without loading an adapter and keeps disabled instances stopped", async () => {
  expect(rows).toHaveLength(17);
  expect(rows.map(r => r.driverKind)).toEqual(DRIVER_CATALOG.map(d => d.driverKind).filter(k =>
    (k.endsWith("Agent") && !["piAgent", "claudeAgent"].includes(k)) || ["opencodeGo", "customAcp"].includes(k)));
  const registry = new ProviderRegistry(installedDrivers(root));
  const disabled = Object.fromEntries(rows.map(({ driverKind }) => [driverKind, { ...fixture(driverKind, dir), enabled: false }]));
  await registry.load(disabled);
  expect(registry.instances()).toHaveLength(0);
  expect(registry.catalog().filter(row => row.instances.length)).toHaveLength(17);
  expect(loaded()).toEqual([]);
  expect(calls(dir)).toEqual([]);
  await registry.disposeAll();
});

async function exercise(driver: AnyProviderDriver) {
  const kind = driver.driverKind;
  const home = mkdtempSync(join(dir, kind));
  const { config, displayName, environment } = fixture(kind, home);
  if (kind === "qwenAgent") {
    mkdirSync(join(home, ".qwen"));
    writeFileSync(join(home, ".qwen/settings.json"), JSON.stringify({ modelProviders: { openai: [{ id: "fixture-model" }] } }));
    environment.FAKE_ACP_MODELS = "fixture-model(openai)";
  }
  const instance = await driver.create({
    instanceId: basename(home), enabled: true, displayName, environment, config: driver.decodeConfig(config),
  });
  const { adapter } = instance;
  const recorder = recordEvents(adapter);
  const threadId = "dialog";
  const done = (turn: string) => recorder.until(event => event.type === "turn.completed" && event.turnId === turn);
  const starts: string[] = [];
  const send = (text: string) => adapter.sendTurn({
    threadId, text, model: kind === "clineAgent" ? "cline-default" : "fixture-model",
    engineAdmission: async start => { starts.push(start); },
  });
  try {
    expect(instance.driverKind).toBe(kind);
    expect(adapter.provider).toBe(kind);
    await instance.startupModelRefresh;
    const { turnId } = await send("question");
    const answer = await done(turnId);
    expect(answer, JSON.stringify(recorder.events.filter(e => e.type === "runtime.error"))).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "content.delta", delta: "hello from fake acp" }));
    expect(starts).toEqual(["process"]);
    const { turnId: held } = await send("hold-this");
    await expect.poll(() => calls(home).filter(row => row.method === "session/prompt").length).toBe(2);
    expect(adapter.hasSession(threadId)).toBe(true);
    const pid = adapter.enginePid!(threadId)!;
    expect(calls(home).filter(row => row.method === "session/prompt").every(row => row.pid === pid && row.cwd === home)).toBe(true);
    await adapter.interruptTurn(threadId, held);
    expect(await done(held)).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(adapter.hasSession(threadId)).toBe(false);
    expect(recorder.events.every(event => event.provider === kind)).toBe(true);
    expect(recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(2);
    const methods = calls(home).filter(row => row.pid === pid).map(row => row.method);
    expect(methods).toEqual(expect.arrayContaining(["initialize", "session/new", "session/prompt", "session/cancel"]));
    const argv = json(environment.FAKE_ACP_DUMP + "." + pid).argv.map((arg: string) => arg.startsWith("@") ? "@config" : arg);
    return { pid, argv, methods, models: instance.models, caps: adapter.capabilities, steer: !!adapter.steer };
  } finally {
    recorder.stop();
    await instance.dispose();
    for (const pid of new Set(calls(home).map(row => row.pid))) expect(() => process.kill(pid, 0)).toThrow();
  }
}

it.each(rows)("matches $driverKind through launch, capabilities, reply, cancel and exit", async row => {
  const original: AnyProviderDriver = load("../../drivers/acp/" + row.adapter + ".ts")[row.factory];
  const driver = acpDrivers(root).find(d => d.driverKind === row.driverKind)!;
  const before = new Set(loaded());
  expect(driver.driverKind).toBe(original.driverKind);
  expect(driver.metadata).toEqual(original.metadata);
  expect(driver.install).toEqual(original.install);
  expect(driver.models).toEqual(original.models);
  expect(driver.defaultConfig()).toEqual(original.defaultConfig());
  const cfg = fixture(row.driverKind, dir).config;
  expect(driver.decodeConfig(cfg)).toEqual(original.decodeConfig(cfg));
  const { pid: reference, ...expected } = await exercise(original);
  const { pid, ...actual } = await exercise(driver);
  expect(actual).toEqual(expected);
  expect(loaded().filter(file => !before.has(file))).toEqual([expect.stringContaining("/adapters/" + row.adapter + ".mjs")]);
  console.info("acp-matrix", JSON.stringify({ kind: row.driverKind, reference, pid, ...actual, models: actual.models.options.length }));
}, 30000);

it.each(["hermesAgent", "customAcp"])("delivers a steer to an active %s session", async kind => {
  const registry = new ProviderRegistry(installedDrivers(root));
  const home = mkdtempSync(join(dir, "steer-"));
  const gate = join(home, "finish");
  const input = fixture(kind, home);
  await registry.load({ sample: { ...input, environment: { ...input.environment, FAKE_ACP_MODE: "hermes-steer", FAKE_ACP_GATE_FILE: gate } } });
  const adapter = registry.get("sample")!.adapter;
  const recorder = recordEvents(adapter);
  try {
    await adapter.sendTurn({ threadId: "held", text: "start" });
    await recorder.until(e => e.type === "content.delta" && e.delta.includes("working"));
    expect(await adapter.steer!("held", "follow-up")).toBe("steered");
    writeFileSync(gate, "finish");
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.some(e => e.type === "content.delta" && e.delta.includes("follow-up"))).toBe(true);
    expect(calls(home).map(row => row.method)).toContain("session/prompt.steer");
  } finally {
    recorder.stop();
    await registry.disposeAll();
  }
});

it("preserves configuration errors and a CLI's own failure", async () => {
  const driver = acpDrivers(root).find(row => row.driverKind === "customAcp")!;
  expect(() => driver.decodeConfig({})).toThrow("a custom ACP engine needs its command");
  const home = mkdtempSync(join(dir, "failure-"));
  const failure = join(home, "error.json");
  writeFileSync(failure, JSON.stringify({ code: -32603, message: "sample CLI failure" }));
  const sample = fixture(driver.driverKind, home);
  const registry = new ProviderRegistry(installedDrivers(root));
  await registry.load({ sample: { ...sample, environment: { ...sample.environment, FAKE_ACP_RPC_FAILURE_FILE: failure } } });
  const adapter = registry.get("sample")!.adapter;
  const recorder = recordEvents(adapter);
  try {
    await adapter.sendTurn({ threadId: "sample", text: "question" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(recorder.events.find(e => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("sample CLI failure") });
  } finally {
    recorder.stop();
    await registry.disposeAll();
  }
});

it("adds a mapping with data only, restores the previous factory and keeps the session and instance settings", async () => {
  const registry = new ProviderRegistry(installedDrivers(root));
  const home = mkdtempSync(join(dir, "restore-"));
  const saved = fixture("geminiAgent", home);
  const settings = JSON.stringify(saved);
  const marker = join(home, "saved-session");
  writeFileSync(marker, "retained");
  const later = join(dir, next.id, next.version);
  cpSync(source, later, { recursive: true });
  writeFileSync(join(later, "manifest.json"), JSON.stringify({ ...json(join(source, "manifest.json")), version: next.version }));
  const existing: AcpMapping[] = json(join(source, "providers.json"));
  const extra = { ...existing.find(r => r.driverKind === "customAcp")!, driverKind: "sample18", displayName: "Extra", cli };
  writeFileSync(join(later, "providers.json"), JSON.stringify([...existing, extra]));
  catalog.stage(later, next);
  const chat = async (instance: string, resumeCursor?: string) => {
    const live = registry.get(instance)!;
    const recorder = recordEvents(live.adapter);
    try {
      await live.adapter.sendTurn({ threadId: "existing", text: "question", resumeCursor });
      const answer = await recorder.until(e => e.type === "turn.completed");
      expect(answer).toMatchObject({ ok: true, provider: live.driverKind });
      expect(recorder.events.every(e => e.provider === live.driverKind)).toBe(true);
      expect(recorder.events.find(e => e.type === "session.started")).toMatchObject({ sessionId: "fake-acp-session" });
      expect(recorder.events.some(e => e.type === "content.delta" && e.delta.includes("hello from fake acp"))).toBe(true);
    } finally { recorder.stop(); }
  };
  try {
    await host.change("activate", next);
    expect(acpDrivers(root)).toHaveLength(18);
    expect(registry.catalog().at(-1)).toMatchObject({ driverKind: "sample18", installed: true });
    const mapped = fixture(extra.driverKind, mkdtempSync(join(dir, "extra-")));
    await registry.load({ logical: saved, extra: { ...mapped, config: { workspace: mapped.config.workspace, steer: true } } });
    expect(registry.get("extra")!.driverKind).toBe(extra.driverKind);
    await chat("extra");
    await chat("logical");
    const pid = calls(home).find(row => row.method === "session/prompt")!.pid;
    await registry.disposeAll();
    expect(() => process.kill(pid, 0)).toThrow();
    await host.change("rollback", first);
    expect(acpDrivers(root)).toHaveLength(17);
    expect(registry.catalog().some(row => row.driverKind === extra.driverKind)).toBe(false);
    await registry.load({ logical: saved });
    await chat("logical", "fake-acp-session");
    const resumed = calls(home).find(row => row.method === "session/load")!;
    expect(resumed).toMatchObject({ sessionId: "fake-acp-session", cwd: home });
    expect(resumed.pid).not.toBe(pid);
    expect(json(saved.environment.FAKE_ACP_DUMP + "." + resumed.pid).argv).toEqual(["--acp", "--yolo"]);
    expect(readFileSync(marker, "utf8")).toBe("retained");
    expect(JSON.stringify(saved)).toBe(settings);
    console.info("acp-rollback", JSON.stringify({ from: next.version, to: first.version, pid, resumed, extra: extra.driverKind }));
  } finally { await registry.disposeAll(); }
}, 20000);

it("keeps all 17 unavailable across disable, removal and a new registry", async () => {
  await host.change("disable", first);
  expect(acpDrivers(root)).toEqual([]);
  for (const version of [first, next]) await host.change("uninstall", version);
  const registry = new ProviderRegistry(installedDrivers(root));
  await registry.load(Object.fromEntries(rows.map(row => [row.driverKind, fixture(row.driverKind, dir)])));
  expect(registry.instances()).toHaveLength(0);
  expect(registry.catalog().filter(row => !row.installed && row.enabled)).toHaveLength(17);
  expect(registry.catalog().find(row => row.driverKind === "codex")?.installed).toBe(true);
  expect(calls(dir)).toEqual([]);
  await registry.disposeAll();
});
