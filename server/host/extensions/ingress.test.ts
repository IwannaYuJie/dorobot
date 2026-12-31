import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createExtensionHost } from "../../boot/extensions.ts";
import { RoutineManager, type RoutineRun } from "../../routines.ts";
import * as ports from "../../testing/ports.ts";
import { launchRestartableServer } from "../../testing/restartable-server.ts";
import { openSse } from "../../testing/sse.ts";
import { listenWebhookIngress, MAX_WEBHOOK_BODY_BYTES, webhookCredential } from "../../webhook-ingress.ts";
import { WebhookManager, type WebhookAttempt } from "../../webhooks.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";

const dir = mkdtempSync(join(tmpdir(), "webhook-packages-"));
const first = { kind: "executor", id: "webhook", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const [start, end] = (process.env.OMB_TEST_PORTS ?? "23960-23989").split("-").map(Number);
beforeAll(() => {
  execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", first.id, "--out", dir]);
  const candidate = join(dir, next.id, next.version);
  cpSync(join(dir, first.id, first.version), candidate, { recursive: true });
  const file = join(candidate, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...next }));
  appendFileSync(join(candidate, "index.mjs"), `
    process.prependListener("message", ({ method, input }) => {
      if (method === "parse" && input.contentType === "text/plain") input.raw = "second: " + input.raw;
    });
  `);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function stage(dataDir: string) {
  const catalog = createExtensionCatalog(join(dataDir, "extensions"), probeEntry);
  for (const key of [first, next]) catalog.stage(join(dir, key.id, key.version), key);
}

async function post(url: string, body: string, id?: string, type = "text/plain", status = 202) {
  const response = await fetch(url, {
    method: "POST", body, headers: { "content-type": type, ...(id && { "idempotency-key": id }) },
  });
  const result = await response.json() as { accepted?: boolean; runId: string; deliveryId: string; duplicate: boolean; error?: string };
  expect(response.status, JSON.stringify(result)).toBe(status);
  if (status === 202) expect(result.accepted).toBe(true);
  else expect(result.accepted).toBeUndefined();
  return result;
}

it("keeps a single listener across a parser change with a request in flight, scoped IDs and unkeyed events", async () => {
  const dataDir = mkdtempSync(join(dir, "home-"));
  stage(dataDir);
  const extensions = createExtensionHost(dataDir);
  const routines = new RoutineManager({ file: join(dataDir, "routines.json"), botState: () => "busy",
    createTask: () => null, startTurn: async () => {} });
  const actions = vi.fn((event: Parameters<typeof routines.enqueueWebhook>[0]) => routines.enqueueWebhook(event));
  const manager = new WebhookManager({ file: join(dataDir, "webhooks.json"), botState: () => "busy",
    enqueue: actions, findRun: (hook, id) => routines.webhookRunReceipt(hook, id) });
  let signal!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const parsePayload = vi.fn(async (input: { raw: string; contentType: string }) => {
    const result = extensions.parseWebhook(input);
    if (input.raw === "first") { signal(); await paused; }
    return result;
  });
  const base = await ports.freePortBlock([0, 1], start, end - start);
  const ingress = await listenWebhookIngress(manager, { port: base + 1, parsePayload });
  const listener = ingress.server.listeners("request")[0];
  function create(name: string) {
    const { webhook, secret } = manager.create({ name, botId: "bot", prompt: "Read event" });
    return { ...webhookCredential(ingress.baseUrl, webhook.endpointId, secret), id: webhook.id };
  }
  const a = create("alpha"), b = create("beta");
  try {
    await extensions.change("activate", first);
    await post(a.endpointUrl + "/wrong", "{", "unauthorized", "application/json", 401);
    await post(a.url, "a".repeat(MAX_WEBHOOK_BODY_BYTES + 1), "large", "text/plain", 413);
    expect(parsePayload).not.toHaveBeenCalled();
    expect(await post(a.url, "{", "invalid", "application/json", 400)).toEqual({ error: "Invalid JSON webhook body" });
    expect(actions).not.toHaveBeenCalled();
    const pending = post(a.url, "first", "same");
    await started;
    await extensions.change("activate", next);
    const accepted = await post(a.url, "current", "same");
    resume();
    expect(await pending).toMatchObject({ duplicate: true, runId: accepted.runId, deliveryId: "same" });
    expect(accepted.duplicate).toBe(false);
    expect(actions).toHaveBeenCalledTimes(1);
    expect(actions.mock.calls[0][0].prompt).toContain("second: current");
    const other = await post(b.url, '\uFEFF{"code":7}', "same", "application/vnd.sample+json; charset=utf-8");
    expect(other.runId).not.toBe(accepted.runId);
    expect(actions.mock.calls[1][0].prompt).toContain('"code": 7');
    const one = await post(a.url, '{"id":1}', undefined, "application/json");
    const two = await post(a.url, '{"id":1}', undefined, "application/json");
    expect(one.runId).not.toBe(two.runId);
    expect(one.deliveryId).not.toBe(two.deliveryId);
    expect(parsePayload.mock.calls.at(-1)).toEqual([{ raw: '{"id":1}', contentType: "application/json" }]);
    await post(b.url, "k=a+b", "form", "application/x-www-form-urlencoded");
    expect(actions.mock.calls.at(-1)?.[0].prompt).toContain('"k": "a b"');
    await extensions.change("disable", next);
    await post(a.url, "later", "later", "text/plain", 503);
    expect((await fetch(ingress.baseUrl + "/health")).status).toBe(200);
    expect(actions).toHaveBeenCalledTimes(5);
    await extensions.change("rollback", first);
    await post(a.url, "later", "later");
    expect(actions.mock.calls.at(-1)?.[0].prompt).not.toContain("second: ");
    expect(ingress.server.listeners("request")).toEqual([listener]);
    expect(ingress.server.listening).toBe(true);
    const runs = routines.listRuns();
    const attempts = manager.listAttempts();
    expect(runs).toHaveLength(6);
    expect(actions).toHaveBeenCalledTimes(6);
    for (const run of runs) {
      const key = { webhookId: run.webhookId, deliveryId: run.deliveryId };
      expect(attempts.filter(attempt => attempt.runId === run.id && attempt.outcome === "accepted")).toMatchObject([key]);
      expect(actions.mock.calls.filter(([event]) => event.webhookId === key.webhookId && event.deliveryId === key.deliveryId)).toHaveLength(1);
    }
    console.info("Webhook loopback", ingress.port, { listeners: ingress.server.listenerCount("request"), runs: runs.length, actions: actions.mock.calls.length });
  } finally {
    resume();
    await new Promise<void>(done => ingress.server.close(() => done()));
    await extensions.close();
  }
});

it("preserves the address and completed run across activation, a sequential host restart and replay", async () => {
  const free = ports.freePortBlock;
  const range = vi.spyOn(ports, "freePortBlock").mockImplementation(offsets => free(offsets, start, end - start));
  const server = await launchRestartableServer().finally(() => range.mockRestore());
  async function api(path: string, body?: unknown) {
    const response = await fetch(server.url + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { origin: server.url, "content-type": "application/json" },
    });
    const value = await response.json() as any;
    expect(response.ok, path + " " + response.status).toBe(true);
    return value;
  }
  const change = (action: string, version: string) => api("/api/extensions/webhook/" + action, { version });
  try {
    stage(server.dataDir);
    await change("activate", first.version);
    const { bot } = await api("/api/bots", { name: "Local events" });
    const { webhook, credential } = await api("/api/webhooks", { name: "Once", botId: bot.id, prompt: "Read this event" });
    expect(new URL(credential.url).origin).toBe(server.hooksUrl);
    const stream = await openSse(server.url + "/api/events");
    let runId: string;
    try {
      const receipt = await post(credential.url, '{"count":1}', "event-7", "application/json");
      runId = receipt.runId;
      await change("activate", next.version);
      expect(await post(credential.url, "repeat", "event-7")).toMatchObject({ runId, duplicate: true });
      await stream.until(frame => frame.kind === "routine.run" && frame.run?.id === runId && frame.run.status === "completed", 30_000);
    } finally { stream.close(); }
    await server.stop();
    await server.start();
    expect((await api("/api/webhooks/" + webhook.id + "/address")).credential.url).toBe(credential.url);
    expect(await post(credential.url, "again", "event-7")).toMatchObject({ duplicate: true, runId });
    await change("disable", next.version);
    await post(credential.url, "new", "not-received", "text/plain", 503);
    const { webhooks, attempts } = await api("/api/webhooks");
    expect(webhooks).toMatchObject([{ id: webhook.id, deliveryCount: 1 }]);
    const history: WebhookAttempt[] = attempts.filter((a: WebhookAttempt) => a.webhookId === webhook.id && a.deliveryId === "event-7");
    expect(history.filter(a => a.outcome === "accepted")).toMatchObject([{ runId }]);
    expect(history.filter(a => a.outcome === "duplicate")).toMatchObject([{ runId }, { runId }]);
    const runs: RoutineRun[] = (await api("/api/routines")).runs.filter((run: RoutineRun) => run.webhookId === webhook.id);
    expect(runs).toMatchObject([{ id: runId, deliveryId: "event-7", status: "completed" }]);
    console.info("Restarted fixture", server.port, server.port + 1, { webhookId: webhook.id, runId, deliveryId: "event-7", actions: webhooks[0].deliveryCount });
  } finally { await server.close(); }
}, 90_000);
