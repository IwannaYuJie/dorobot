import { describe, expect, it } from "vitest";
import { startupBackups } from "../automatic-recovery.ts";
import { DATA_DIR, ensureDirs, instanceConfigs, loadConfig, persistableInstanceConfigs, saveConfig, type AppConfig } from "../config.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { selectDefaultModelSelection, withInstanceConfig } from "../default-model-selection.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { callRoute } from "../routes/call-route.ts";
import { createInstanceRoutes, type InstanceRouteDeps } from "../routes/instances.ts";
import { Store } from "../store.ts";
import { resetTestDataDir } from "../testing/cleanup.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { DRIVER_CATALOG } from "./catalog.ts";

describe("provider catalog", () => {
  it("matches the original order, kinds and labels without starting providers to browse", () => {
    expect(DRIVER_CATALOG.map((item) => item.driverKind)).toEqual([
      "grok", "grokAgent", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "opencodeGo", "qwenAgent",
      "hermesAgent", "clineAgent", "copilotAgent", "commandCodeAgent", "kiroAgent", "devinAgent", "ompAgent",
      "mistralVibeAgent", "customAcp", "piAgent", "openai-compat", "claudeAgent", "codex",
      "minimax", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta", "museCode", "deepseekAgent",
    ]);
    expect(BUILT_IN_DRIVERS.map(({ driverKind, metadata }) => ({ driverKind, displayName: metadata.displayName }))).toEqual(DRIVER_CATALOG);
    const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
    expect(registry.catalog().every((row) => row.browsable && row.installed && !row.enabled && !row.running)).toBe(true);
    expect(registry.entries()).toHaveLength(0);
  });

  it.each(DRIVER_CATALOG)("keeps the package, preference and active turns separate for $driverKind", async ({ driverKind }) => {
    const fake = makeFakeDriver({ kind: driverKind });
    const registry = new ProviderRegistry([fake.driver]);
    const id = "legacy-account";
    const config = { driver: driverKind, config: { model: "local-only" }, environment: { TOKEN: "fixture-private" } };
    const row = () => registry.catalog().find((entry) => entry.driverKind === driverKind)!;
    await registry.load({ [id]: { ...config, enabled: false } });
    expect(fake.created.size).toBe(0);
    expect(row()).toMatchObject({ browsable: true, installed: true, enabled: false, running: false });
    await registry.load({ [id]: config });
    expect(row()).toMatchObject({ installed: true, enabled: true, running: false });
    expect(JSON.stringify(row())).not.toContain("fixture-private");
    expect(fake.probes).toEqual([]);
    const { emit } = fake.created.get(id)!;
    const threadId = "saved-thread";
    const { turnId } = await registry.get(id)!.adapter.sendTurn({ threadId, text: "fixture" });
    const event = { threadId, turnId, provider: driverKind, createdAt: new Date().toISOString() };
    emit({ ...event, eventId: "start", type: "turn.started" });
    expect(row()).toMatchObject({ running: true, instances: [{ instanceId: id, running: true }] });
    emit({ ...event, eventId: "done", type: "turn.completed", ok: true });
    expect(row().running).toBe(false);
    await registry.load({ [id]: { ...config, enabled: false } });
    expect(fake.disposed).toEqual([id]);
    expect(registry.get(id)).toBeNull();
    await registry.disposeAll();
    const missing = new ProviderRegistry([]);
    await missing.load({ [id]: config });
    expect(missing.catalog().find((entry) => entry.driverKind === driverKind)).toMatchObject({
      browsable: true, installed: false, enabled: true, running: false, instances: [{ instanceId: id }],
    });
    expect(missing.get(id)).toBeNull();
  });

  it("persists an explicit stop through product additions, disk reads and a fresh registry, without changing the shared CLI", async () => {
    resetTestDataDir(DATA_DIR);
    ensureDirs();
    const cfg: AppConfig = { instances: { codex: { driver: "codex", config: { cli: "/fixture/bin/codex" } } } };
    const fake = makeFakeDriver({ kind: "codex" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load(instanceConfigs(cfg));
    expect(registry.cliTarget("chatgpt")?.cli).toBe("/fixture/bin/codex");
    const routes = createInstanceRoutes({
      cfg, registry, store: { bots: [], tasks: () => [] },
      providerConfigBusy: { get: () => false, set: () => {} }, providerInstancesChanging: new Set<string>(),
      describeInstances: () => registry.describe(),
      persistProviderInstance: async (id: string, instances: InstanceConfigMap) => {
        saveConfig({ instances }, { replaceInstances: true });
        cfg.instances = instances;
        await registry.load({ [id]: instanceConfigs(cfg)[id] });
      },
    } as unknown as InstanceRouteDeps);
    const auth = { kind: "loopback", scopes: ["admin"] } as const;
    const browse = await callRoute(routes, { method: "GET", path: "/api/instances/catalog", auth });
    expect(browse.body.providers).toHaveLength(30);
    expect(fake.probes).toEqual([]);
    const toggle = (enabled: boolean) => callRoute(routes, { method: "PATCH", path: "/api/instances/chatgpt", body: { enabled }, auth });
    expect((await toggle(false)).status).toBe(200);
    expect(registry.get("chatgpt")).toBeNull();
    expect(registry.get("codex")).not.toBeNull();
    await registry.disposeAll();
    const restarted = new ProviderRegistry([fake.driver]);
    const reread = loadConfig();
    expect(persistableInstanceConfigs(reread).chatgpt).toMatchObject({ driver: "codex", enabled: false });
    await restarted.load(instanceConfigs(loadConfig()));
    expect(restarted.get("chatgpt")).toBeNull();
    expect(restarted.cliTarget("chatgpt")?.cli).toBe("/fixture/bin/codex");
    expect(restarted.catalog().find((row) => row.driverKind === "codex")).toMatchObject({
      enabled: true, instances: [{ instanceId: "codex", enabled: true }, { instanceId: "chatgpt", enabled: false }],
    });
    await restarted.disposeAll();
    expect((await toggle(true)).status).toBe(200);
    expect(registry.get("chatgpt")?.enabled).toBe(true);
    await registry.disposeAll();
  });

  it("reads existing history with a missing package and keeps the configured backup usable", async () => {
    resetTestDataDir(DATA_DIR);
    const selection = { instanceId: "old-endpoint", model: "saved-model" };
    const backup = { instanceId: "second", model: "codex-1" };
    const store = new Store(() => selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { fallback: [backup] });
    const message = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Saved offline" });
    const configs = instanceConfigs({ instances: {
      "old-endpoint": { driver: "openai-compat", displayName: "Old endpoint" }, second: { driver: "codex" },
    } });
    const registry = new ProviderRegistry([makeFakeDriver({ kind: "codex" }).driver]);
    await registry.load(configs);
    const described = withInstanceConfig(await registry.describe(), configs);
    expect(described[0]).toMatchObject({ instanceId: selection.instanceId, displayName: "Old endpoint", snapshot: { state: "unavailable" } });
    const restored = new Store(() => backup);
    expect(restored.bot(bot.id)).toMatchObject({ threadId: bot.threadId, modelSelection: selection });
    expect(restored.messagesFor(bot.threadId)).toContainEqual(message);
    expect(startupBackups(restored.bot(bot.id)!)).toEqual([backup]);
    expect(selectDefaultModelSelection(described, backup)).toEqual(backup);
    await registry.disposeAll();
  });
});
