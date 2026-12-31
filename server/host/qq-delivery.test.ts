import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createExtensionHost } from "../boot/extensions.ts";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb, getMessageDb, readMessage } from "../message-db.ts";
import { Store } from "../store.ts";
import { resetTestDataDir } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createTurnSettlement } from "../turns/settle.ts";
import { deliveryLedger } from "./delivery.ts";
import { createExtensionCatalog, probeEntry } from "./extensions/catalog.ts";
import { createMessageCommands } from "./message-commands.ts";
import { saveQqBubble } from "./qq-delivery.ts";

const root = mkdtempSync(join(tmpdir(), "qq-packages-"));
const first = { id: "qq", kind: "executor", version: "1.0.0" } as const;
const next = { ...first, version: "1.0.1" };
const ledger = () => deliveryLedger(getMessageDb());
const sent: { auth?: string; body: { event_id: string; title: string; body: string; level: string } }[] = [];
let reply: (response: ServerResponse) => void;
let url: string;
let host: ReturnType<typeof createExtensionHost>;
const receiver = createServer(async (req, res) => {
  let data = "";
  for await (const part of req) data += part;
  sent.push({ auth: req.headers.authorization, body: JSON.parse(data) });
  reply(res);
});

beforeAll(async () => {
  const [start, end] = (process.env.OMB_TEST_PORTS ?? "23960-23989").split("-").map(Number);
  const port = await freePortBlock([0], start, end - start + 1);
  receiver.listen(port, "127.0.0.1");
  await once(receiver, "listening");
  url = `http://127.0.0.1:${port}/test`;
  console.info("QQ fixture", url);
  execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", "qq", "--out", root]);
  const candidate = join(root, next.id, next.version);
  cpSync(join(root, first.id, first.version), candidate, { recursive: true });
  const file = join(candidate, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...next }));
});
afterAll(async () => {
  receiver.closeAllConnections();
  await new Promise<void>(done => receiver.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  closeMessageDb();
  resetTestDataDir(DATA_DIR);
  sent.length = 0;
  reply = res => res.writeHead(204).end();
  host = createExtensionHost(DATA_DIR);
  const catalog = createExtensionCatalog(join(DATA_DIR, "extensions"), probeEntry);
  for (const key of [first, next]) catalog.stage(join(root, key.id, key.version), key);
  await host.change("activate", first);
});
afterEach(async () => { await host.close(); });

function setup() {
  const store = new Store(() => ({ instanceId: "offline", model: "sample" }));
  const commands = createMessageCommands(store.appendMessage.bind(store));
  const count = vi.fn(), audit = vi.fn();
  const sendQq = vi.fn((input: Parameters<typeof host.sendQq>[0]) => host.sendQq({ ...input, url, timeoutMs: 1000 }));
  const deps: Parameters<typeof saveQqBubble>[1] = {
    store, commands, count, audit, settle: createTurnSettlement().settleDelivery,
    extensions: { current: host.current, sendQq },
    allowed: () => true, live: () => false, credentials: () => ({ prefix: "fixture", token: "sample" }),
  };
  const save = (actionId = "wake", text = "甲".repeat(240)) => saveQqBubble({
    actionId, threadId: "thread", botId: "master", name: "Sample",
    draft: { role: "bot", kind: "text", proactive: true, text, turnTerminal: true, turnSucceeded: true },
  }, deps);
  return { save, deps, count, audit, sendQq };
}

it("commits the bubble and the pending row before handoff, then counts and audits a single success", async () => {
  const { save, audit, count, sendQq } = setup();
  const saved = save();
  expect(readMessage("thread", saved.id)?.text).toHaveLength(240);
  expect(ledger().get(saved.deliveryId!)).toMatchObject({ sourceKind: "message", sourceId: saved.id, status: "pending" });
  expect(sent).toHaveLength(0);
  await Promise.all([saved.deliver!(), saved.deliver!()]);
  expect(sendQq).toHaveBeenCalledTimes(1);
  expect(Object.keys(sendQq.mock.calls[0][0]).sort()).toEqual(["body", "eventId", "prefix", "title", "token"]);
  expect(sent).toEqual([{ auth: "Bearer sample", body: {
    event_id: `fixture:hb-${saved.id}`, title: "Sample 给你留了句话", level: "info", body: "甲".repeat(180),
  } }]);
  expect(ledger().get(saved.deliveryId!)).toMatchObject({ attempt: 1, status: "success" });
  expect(count).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "qq_sent", detail: "msg=" + saved.id }));
});

it("has no handoff on save failure, live viewing, missing configuration, policy skip or disable", async () => {
  const { save, deps, count, audit, sendQq } = setup();
  vi.spyOn(deps.commands, "appendForDelivery").mockImplementationOnce(() => { throw new Error("save failed"); });
  expect(() => save()).toThrow("save failed");
  deps.live = () => true;
  expect(save("live").deliver).toBeUndefined();
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ kind: "skipped", reason: "qq_alert_skipped:live_thread_sync" }));
  deps.live = () => false;
  deps.allowed = () => false;
  expect(save("policy").deliver).toBeUndefined();
  deps.allowed = () => true;
  deps.credentials = () => null;
  expect(save("no-config").deliver).toBeUndefined();
  deps.credentials = () => ({ prefix: "fixture", token: "sample" });
  await host.change("disable", first);
  expect(save("disabled").deliver).toBeUndefined();
  expect(ledger().unresolved()).toEqual([]);
  expect(sent).toHaveLength(0);
  expect(sendQq).not.toHaveBeenCalled();
  expect(count).not.toHaveBeenCalled();
});

it("retains an explicitly unsent item without automatic retries", async () => {
  const { save, count, audit } = setup();
  const saved = save("empty", "  ");
  await saved.deliver!();
  await host.change("activate", next);
  expect(ledger().get(saved.deliveryId!)).toMatchObject({ status: "pending", attempt: 1, outcome: "unsent" });
  expect(sent).toHaveLength(0);
  expect(count).not.toHaveBeenCalled();
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ kind: "qq_failed", reason: "qq_notify_empty_body" }));
});

it.each(["timeout", "accepted", "lost", "http"])("keeps %s for review through rollback without resubmission", async mode => {
  const { save, count, audit } = setup();
  reply = res => {
    if (mode === "accepted") res.writeHead(202).end();
    if (mode === "lost") res.destroy();
    if (mode === "http") res.writeHead(503).end();
  };
  const saved = save();
  await saved.deliver!();
  await host.change("activate", next);
  await host.change("rollback", first);
  await saved.deliver!();
  expect(sent.map(call => call.body.event_id)).toEqual(["fixture:hb-" + saved.id]);
  expect(ledger().get(saved.deliveryId!)).toMatchObject({
    status: "review", attempt: 1, outcome: mode === "accepted" ? "accepted" : "unknown",
  });
  expect(count).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "qq_sent" }));
});

it("keeps the old receipt attached during a switch and drains it without resending", async () => {
  const { save, count } = setup();
  const received = new Promise<ServerResponse>(resolve => { reply = resolve; });
  const old = save();
  const delivery = old.deliver!();
  const response = await received;
  await host.change("activate", next);
  expect(host.list()[0]).toMatchObject({ version: first.version, draining: true, refs: 1 });
  reply = res => res.writeHead(200).end();
  const newer = save("another");
  await newer.deliver!();
  response.writeHead(204).end();
  await delivery;
  await old.deliver!();
  expect(sent.map(call => call.body.event_id)).toEqual([old, newer].map(m => "fixture:hb-" + m.id));
  expect(count).toHaveBeenCalledTimes(2);
  expect(ledger().unresolved()).toEqual([]);
  expect(host.list().every(row => row.refs === 0)).toBe(true);
});
