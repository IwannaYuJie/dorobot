import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { botBox } from "../../bot-box/box.ts";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { AnyProviderDriver } from "../../contracts.ts";
import { installedDrivers } from "../../drivers/builtIn.ts";
import { DRIVER_CATALOG } from "../../drivers/catalog.ts";
import { ClaudeDriver } from "../../drivers/claude.ts";
import { MuseCodeDriver } from "../../drivers/muse-code.ts";
import { PiDriver } from "../../drivers/pi.ts";
import { engineHomes } from "../../engine-homes/engine-homes.ts";
import { audienceHome } from "../../engine-homes/layout.ts";
import { engineMemory } from "../../engine-memory.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import { recordEvents } from "../../testing/events.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import * as executors from "./process.ts";
import { providerWorkers } from "./provider.ts";

const dir = mkdtempSync(join(tmpdir(), "providers-"));
const out = join(dir, "build");
const root = join(dir, "full");
const full = ["compat", "acp", "claude", "pi", "muse-code"];
const native = ["codex"];
const key = (id: string) => ({ kind: "executor" as const, id, version: "1.0.0" });
const catalog = createExtensionCatalog(root, probeEntry);
const kinds = DRIVER_CATALOG.map(row => row.driverKind);
const packageKinds = (id: string): string[] =>
  JSON.parse(readFileSync(join(out, id, key(id).version, "providers.json"), "utf8")).map((row: AnyProviderDriver) => row.driverKind);
const verify = (...args: string[]) => execFileSync(process.execPath, [
  "scripts/verify-doro-extensions.mjs", "--set", "providers", "--root", out, ...args,
], { encoding: "utf8", stdio: "pipe" });
const start = vi.spyOn(executors, "startExecutor");
const proprietary = [
  { id: "claude", original: ClaudeDriver, config: { cli: "custom", tools: [" read ", "read"], endpointModels: ["my-model"] }, invalid: { configDir: "." } },
  { id: "pi", original: PiDriver, config: { cli: " custom ", fullAuto: true }, invalid: { fullAuto: "true" } },
  { id: "muse-code", original: MuseCodeDriver, config: { cli: " custom ", model: " saved " }, invalid: { cli: "" } },
];

beforeAll(() => {
  ensureDirs();
  execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "--set", "providers", "--out", out]);
  const { sets } = JSON.parse(verify("--install", root));
  expect(Object.keys(sets.full)).toEqual(full);
  expect(Object.keys(sets.priority)).toEqual(["compat"]);
  expect(sets.none).toEqual({});
}, 30000);

afterEach(() => {
  for (const { value } of start.mock.results) expect(() => process.kill(value.pid, 0)).toThrow();
  start.mockClear();
});

afterAll(() => {
  start.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

it("retains the original order and unique ownership across full, priority and empty selections", async () => {
  const compat = packageKinds("compat"), acp = packageKinds("acp");
  const owners = [...compat, ...acp, ...proprietary.map(p => p.original.driverKind), ...native];
  expect([compat.length, acp.length, proprietary.length, native.length]).toEqual([9, 17, 3, 1]);
  expect(owners.sort()).toEqual([...kinds].sort());
  expect(new Set(owners).size).toBe(30);
  for (const [name, selected, expected] of [
    ["full", full, kinds], ["priority", ["compat"], [...compat, ...native]], ["none", [], native],
  ] as const) {
    const target = join(dir, name);
    if (name !== "full") verify("--install", target, "--select", selected.join(","));
    const drivers = installedDrivers(target);
    const registry = new ProviderRegistry(drivers);
    expect(drivers.map(d => d.driverKind)).toEqual(kinds.filter(kind => expected.includes(kind)));
    await registry.load(Object.fromEntries(kinds.map(driver => [driver, { driver, enabled: false }])));
    expect(registry.catalog().map(row => row.driverKind)).toEqual(kinds);
    expect(registry.catalog().filter(row => row.installed)).toHaveLength(expected.length);
    expect(registry.instances()).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(providerWorkers()).toEqual([]);
    console.info(name, drivers.map(d => d.driverKind).join(","));
    await registry.disposeAll();
  }
}, 30000);

it.each(proprietary)("keeps $id metadata and synchronous decoding without opening an executor", ({ original, config, invalid }) => {
  const driver = installedDrivers(root).find(d => d.driverKind === original.driverKind)!;
  expect(driver.metadata).toEqual(original.metadata);
  expect(driver.models).toEqual(original.models);
  expect(driver.install).toEqual(original.install);
  expect(driver.defaultConfig()).toEqual(original.defaultConfig());
  expect(driver.decodeConfig(config)).toEqual(original.decodeConfig(config));
  expect(() => driver.decodeConfig(invalid)).toThrow();
  expect(() => original.decodeConfig(invalid)).toThrow();
  expect(start).not.toHaveBeenCalled();
});

it.each(proprietary)("withdraws $id on disable and archive, preserving the account and CLI through explicit restore", async ({ id, original }) => {
  const registry = new ProviderRegistry(installedDrivers(root));
  const driver = original.driverKind;
  const config = { cli: join(dir, "absent-" + id) };
  const saved = { account: { driver, config } };
  const read = () => registry.catalog().find(row => row.driverKind === driver);
  try {
    await registry.load(saved);
    expect(registry.get("account")?.adapter.capabilities.customMcp).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    catalog.disable("executor", id);
    await registry.load(saved);
    expect(() => process.kill(start.mock.results[0].value.pid, 0)).toThrow();
    catalog.uninstall(key(id));
    for (let i = 0; i < 2; i++) {
      await registry.load(saved);
      expect(registry.get("account")).toBeNull();
      expect(registry.driverForProbe(driver)).toBeUndefined();
      expect(registry.cliTarget("account")).toEqual({ driverKind: driver, cli: config.cli });
      expect(read()).toMatchObject({ installed: false, browsable: true, enabled: true, running: false });
    }
    expect(start).toHaveBeenCalledTimes(1);
    expect(catalog.current("executor", id)).toBeUndefined();
    expect(catalog.versions()).toContainEqual({ ...key(id), archived: true });
    catalog.restore(key(id));
    expect(read()?.installed).toBe(false);
    await catalog.rollback(key(id));
    await registry.load(saved);
    expect(registry.get("account")?.driverKind).toBe(driver);
    expect(registry.cliTarget("account")?.cli).toBe(config.cli);
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    await registry.disposeAll();
  }
}, 15000);

it("launches the selected Pi CLI in each conversation's home with the host box and engine tracking", async () => {
  const cli = join(dir, "pi.mjs"), log = join(dir, "pi.jsonl");
  writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
if (process.env.OMB_MCP_CONFIG) appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd:process.cwd(), home:process.env.HOME, pid:process.pid, extension:process.argv.at(-1)
}) + "\\n");
await import(${JSON.stringify(pathToFileURL(resolve("server/testing/fake-pi-cli.ts")).href)});
`, { mode: 0o755 });
  const registry = new ProviderRegistry(installedDrivers(root));
  const wrap = vi.spyOn(botBox, "wrap"), track = vi.spyOn(engineMemory, "track");
  engineHomes.start({ dataDir: DATA_DIR, audienceOf: thread => `member:${thread}`, threads: () => [] });
  try {
    await registry.load({ account: { driver: "piAgent", config: { cli } } });
    const instance = registry.get("account")!;
    await instance.startupModelRefresh;
    for (const threadId of ["one", "two"]) {
      const recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId, cwd: dir, text: "hello", model: "openai/gpt-4o" });
      expect(await recorder.until(e => e.turnId === turnId && e.type === "turn.completed")).toMatchObject({ ok: true });
      recorder.stop();
    }
    const rows = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(2);
    for (const [index, thread] of ["one", "two"].entries()) {
      const home = audienceHome(DATA_DIR, `member:${thread}`);
      expect(rows[index]).toMatchObject({ home, cwd: dir, extension: resolve("server/drivers/pi-mcp-extension.ts") });
      expect(wrap).toHaveBeenCalledWith(expect.objectContaining({ home, cwd: dir }));
      expect(track.mock.calls.map(([child]) => child.pid)).toContain(rows[index].pid);
    }
    expect(start).not.toHaveBeenCalled();
    console.info("host launches", rows);
  } finally {
    await registry.disposeAll();
    engineHomes.stop();
    wrap.mockRestore();
    track.mockRestore();
  }
}, 20000);

it("checks adapter files as well as package entries", () => {
  const file = join(out, "acp", key("acp").version, "adapters/kimi.mjs");
  const previous = readFileSync(file);
  try {
    appendFileSync(file, "\n");
    expect(() => verify()).toThrow("SHA-256 mismatch");
  } finally {
    writeFileSync(file, previous);
  }
});
