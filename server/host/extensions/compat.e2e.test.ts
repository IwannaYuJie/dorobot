import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { installedDrivers } from "../../drivers/builtIn.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import { recordEvents } from "../../testing/events.ts";
import { freePortBlock } from "../../testing/ports.ts";
import { createExtensionHost } from "../../boot/extensions.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import { providerWorkers, type ProviderMapping } from "./provider.ts";

const dir = mkdtempSync(join(tmpdir(), "compat-"));
const root = join(dir, "extensions");
const host = createExtensionHost(dir);
const catalog = createExtensionCatalog(root, probeEntry);
const first = { kind: "executor", id: "compat", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const source = join(dir, "compat", first.version);
const kinds = ["openai-compat", "grok", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta", "minimax"];
const registry = new ProviderRegistry(installedDrivers(root));
const tool = join(dir, "sample.mjs");
const fixture = `
import { createInterface } from "node:readline";
createInterface({input:process.stdin}).on("line",line=>{
  const {id,method} = JSON.parse(line);
  if (id == null) return;
  const result = method === "initialize" ? {protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"sample",version:"1.0.0"}}
    : method === "tools/list" ? {tools:[{name:"read",description:"Return sample",inputSchema:{type:"object",properties:{}}}]}
    : {content:[{type:"text",text:"sample-receipt"}]};
  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
});
`;
const held = new Map<string, ServerResponse>();
const receipts = new Map<string, string[]>();
let helperStarted!: () => void;
let revision = 1;
let base: string;
function chunk(response: ServerResponse, delta: object, finish: string | null = null) {
  const usage = finish ? { prompt_tokens: 7, completion_tokens: 3 } : undefined;
  response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], usage }) + "\n\n");
}
function finish(response: ServerResponse, reason = "stop") {
  chunk(response, {}, reason);
  response.end("data: [DONE]\n\n");
}
const upstream = createServer(async (request, response) => {
  const kind = request.url!.split("/")[1];
  if (request.url!.endsWith("/models")) {
    response.end(JSON.stringify({ data: [{ id: "sample-" + revision, output_modalities: ["text"] }] }));
    return;
  }
  if (!request.url!.endsWith("/chat/completions")) { response.writeHead(404).end(); return; }
  let bytes = "";
  for await (const part of request) bytes += part;
  const { model, messages, tools, reasoning_split } = JSON.parse(bytes);
  if (model === "slow-helper") { helperStarted(); return; }
  if (model === "failure" || (kind === "minimax" && !reasoning_split)) {
    response.writeHead(400).end("sample failure");
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const last = messages.at(-1);
  if (last.role === "tool") {
    receipts.get(kind)!.push(last.content);
    chunk(response, { content: "finished" });
    finish(response);
  } else if (model === "tool") {
    const name = tools?.find((t: { function: { name: string } }) => t.function.name === "sample_read")?.function.name;
    chunk(response, { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name, arguments: "{}" } }] });
    finish(response, "tool_calls");
  } else {
    chunk(response, { content: "first " + kind });
    if (model === "hold") {
      held.set(kind, response);
      response.once("close", () => { if (held.get(kind) === response) held.delete(kind); });
    } else finish(response);
  }
});

let rows: ProviderMapping[];
function config(driver: string) {
  return { driver, config: { url: base + "/" + driver + "/v1" },
    environment: { [rows.find(row => row.driverKind === driver)!.apiKeyEnv]: "fixture-only" } };
}
beforeAll(async () => {
  const [low, high] = (process.env.OMB_TEST_PORTS ?? "23960-23989").split("-").map(Number);
  const port = await freePortBlock([0], low, high - low);
  await new Promise<void>(done => upstream.listen(port, "127.0.0.1", done));
  base = "http://127.0.0.1:" + port;
  writeFileSync(tool, fixture);
  execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "compat", "--out", dir]);
  rows = JSON.parse(readFileSync(join(source, "providers.json"), "utf8"));
  expect(rows.map(row => row.driverKind)).toEqual(kinds);
  catalog.stage(source, first);
  await host.change("activate", first);
  expect(providerWorkers()).toEqual([]);
  await registry.load(Object.fromEntries(kinds.map(kind => [kind, config(kind)])));
  expect(registry.entries().flatMap(entry => entry.shadow ? [entry.shadow.reason] : [])).toEqual([]);
  expect(providerWorkers()).toMatchObject([{ refs: 9 }]);
}, 30000);

afterAll(async () => {
  await registry.disposeAll();
  await host.close();
  upstream.closeAllConnections();
  await new Promise<void>(done => upstream.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
  expect(providerWorkers()).toEqual([]);
});

it.each(kinds)("streams, calls a tool, meters, cancels and reports errors for %s", async kind => {
  const live = registry.get(kind)!;
  const { adapter } = live;
  await live.startupModelRefresh;
  expect(await live.snapshot()).toMatchObject({ state: "available", authenticated: true });
  revision++;
  await registry.refreshModels(kind);
  if (kind === "minimax" || kind === "grok") expect(live.models.options.length).toBeGreaterThan(1);
  else expect(live.models.options.map(item => item.id)).toContain("sample-" + revision);
  const events = recordEvents(adapter);
  const threadId = "chat-" + kind;
  const completed = (id: string) => events.until(event => event.type === "turn.completed" && event.turnId === id);
  const start = async (model: string) => (await adapter.sendTurn({ threadId, text: "sample", model })).turnId;
  const stream = await start("hold");
  expect(await events.until(event => event.type === "content.delta")).toMatchObject({ delta: "first " + kind });
  expect(events.events.some(event => event.type === "turn.completed")).toBe(false);
  expect(adapter.hasSession(threadId)).toBe(true);
  finish(held.get(kind)!);
  expect(await completed(stream)).toMatchObject({ ok: true });

  receipts.set(kind, []);
  let reads = 0;
  const { turnId } = await adapter.sendTurn({ threadId, text: "sample", model: "tool", approvalMode: "full",
    approvalModeNow: () => { reads++; return "ask"; }, engineAdmission: async () => {}, hasTurnDelivery: () => false,
    integrations: { custom: { sample: { command: process.execPath, args: [tool], env: {} } } } });
  const card = await events.until(event => event.type === "request.opened" || event.type === "runtime.error");
  expect(card).toMatchObject({ type: "request.opened", tool: "sample_read" });
  expect(reads).toBe(1);
  expect(await adapter.respondToRequest(threadId, card.requestId!, { behavior: "allow" })).toBe("allowed-once");
  expect(await completed(turnId)).toMatchObject({ ok: true, usage: { input: 14, output: 6 } });
  expect(receipts.get(kind)).toEqual([expect.stringContaining("sample-receipt")]);
  const cancel = await start("hold");
  await events.until(event => event.type === "content.delta" && event.turnId === cancel);
  await adapter.interruptTurn(threadId, cancel);
  expect(await completed(cancel)).toMatchObject({ ok: false, stopReason: "interrupted" });
  const failed = await start("failure");
  expect(await completed(failed)).toMatchObject({ ok: false, stopReason: "error" });
  expect(events.events.find(event => event.type === "runtime.error")).toMatchObject({ turnId: failed, terminal: true });
  expect(events.events.every(event => event.provider === kind)).toBe(true);
  expect(events.events.filter(event => event.type === "turn.started")).toHaveLength(4);
  expect(events.events.filter(event => event.type === "turn.completed")).toHaveLength(4);
  expect(adapter.hasSession(threadId)).toBe(false);
  events.stop();
  console.info("mapping", kind, first.version, { starts: 4, completions: 4, tools: receipts.get(kind)?.length, active: adapter.hasSession(threadId), pid: providerWorkers()[0].pid });
}, 20000);

it("cancels a helper by request ID while another instance completes", async () => {
  const controller = new AbortController();
  const started = new Promise<void>(done => { helperStarted = done; });
  const slow = registry.get("grok")!.generateText!("one", { model: "slow-helper", signal: controller.signal });
  const rejected = expect(slow).rejects.toThrow();
  await started;
  const other = registry.get("mistral")!.generateText!("two", { model: "quick" });
  controller.abort();
  await rejected;
  expect(await other).toBe("first mistral");
  expect(providerWorkers()).toMatchObject([{ refs: 9 }]);
});

it("switches the idle group using data only and drains the sample before reclaiming the new version", async () => {
  await registry.disposeAll();
  expect(providerWorkers()).toEqual([]);
  const later = join(dir, "compat", next.version);
  cpSync(source, later, { recursive: true });
  writeFileSync(join(later, "manifest.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")), version: next.version }));
  const added = { driverKind: "sample10", displayName: "Sample", adapter: "openai-compat", apiKeyEnv: "SAMPLE_KEY",
    defaults: { url: base + "/sample10/v1", managedModels: ["hold"] } };
  const updated = { ...rows[0], defaults: { managedModels: ["hold"] } };
  writeFileSync(join(later, "providers.json"), JSON.stringify([updated, ...rows.slice(1), added]));
  catalog.stage(later, next);
  await host.change("activate", next);
  expect(registry.catalog().at(-1)).toMatchObject({ driverKind: added.driverKind, installed: true });
  const logical = config("openai-compat");
  await registry.load({ logical, extra: { driver: added.driverKind, environment: { SAMPLE_KEY: "fixture-only" } } });
  const live = registry.get("logical")!;
  const extra = registry.get("extra")!;
  const tenth = recordEvents(extra.adapter);
  const events = recordEvents(live.adapter);
  expect(live.models.default).toBe("hold");
  await live.adapter.sendTurn({ threadId: "sample", text: "test" });
  await extra.adapter.sendTurn({ threadId: "sample", text: "test" });
  expect(await tenth.until(event => event.type === "content.delta")).toMatchObject({ provider: added.driverKind, delta: "first sample10" });
  expect(await events.until(event => event.type === "content.delta")).toMatchObject({ provider: logical.driver, delta: "first openai-compat" });
  expect(providerWorkers()).toMatchObject([{ refs: 2 }]);
  finish(held.get("sample10")!);
  expect(await tenth.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  tenth.stop();
  await registry.dispose("extra");
  const worker = providerWorkers()[0];
  expect(worker.entry).toContain(next.version);
  await host.change("rollback", first);
  expect(registry.catalog().some(row => row.driverKind === added.driverKind)).toBe(false);
  expect(providerWorkers()).toEqual([worker]);
  finish(held.get("openai-compat")!);
  expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  events.stop();
  await registry.load({ logical });
  await registry.get("logical")!.startupModelRefresh;
  expect(registry.get("logical")!.models.default).toBe("sample-" + revision);
  expect(() => process.kill(worker.pid!, 0)).toThrow();
  expect(providerWorkers()).toMatchObject([{ entry: expect.stringContaining(first.version), refs: 1 }]);
  const usage: unknown[] = [];
  expect(await registry.get("logical")!.generateText!("hello", { model: "quick", onUsage: row => usage.push(row) })).toBe("first openai-compat");
  expect(usage).toMatchObject([{ input: 7, output: 3 }]);
  console.info("rollback", worker.pid, providerWorkers());
  await registry.disposeAll();
  expect(providerWorkers()).toEqual([]);
}, 20000);

it("keeps the saved choice and another engine usable without a package", async () => {
  const drivers = installedDrivers(join(dir, "empty"));
  expect(drivers).toHaveLength(22);
  const cli = join(dir, "codex.ts");
  cpSync("server/testing/fake-codex-app-server.ts", cli);
  chmodSync(cli, 0o755);
  const missing = new ProviderRegistry(drivers);
  await missing.load({ saved: config("grok"), second: { driver: "codex", config: { cli }, environment: { FAKE_CODEX_MODE: "happy" } } });
  expect(missing.get("saved")).toBeNull();
  expect(missing.catalog().find(row => row.driverKind === "grok")).toMatchObject({ enabled: true, installed: false });
  const { adapter } = missing.get("second")!;
  const events = recordEvents(adapter);
  try {
    const { turnId } = await adapter.sendTurn({ threadId: "backup", text: "sample", cwd: dir });
    expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
    console.info("absent compat", { drivers: drivers.length, codex: "completed", workers: providerWorkers().length });
  } finally {
    events.stop();
    await missing.disposeAll();
  }
  expect(providerWorkers()).toEqual([]);
});
