import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { createExtensionHost } from "../../server/boot/extensions.ts";
import type { deliveryId, deliveryLedger } from "../../server/host/delivery.ts";
import type { createMailDelivery } from "../../server/host/mail-delivery.ts";
import type { createMessageCommands } from "../../server/host/message-commands.ts";
import type { saveQqBubble } from "../../server/host/qq-delivery.ts";
import type { getMessageDb } from "../../server/message-db.ts";
import type { Store } from "../../server/store.ts";
import type { createTurnSettlement } from "../../server/turns/settle.ts";

export const cases = ["success", "unsent", "refused", "unknown", "duplicate"] as const;
export type Sample = { channel: "qq" | "mail"; scenario: typeof cases[number]; number: number };

export function samplesForRound(round: number, rounds: number, total: number) {
  const start = Math.floor((round - 1) * total / rounds);
  const samples: Sample[] = [];
  for (let i = start; i < Math.floor(round * total / rounds); i++) {
    samples.push({ channel: i % 2 ? "mail" : "qq", scenario: cases[Math.floor(i / 2) % cases.length], number: i + 1 });
  }
  return samples;
}

export function expectedReceipt({ channel, scenario }: Sample) {
  if (scenario === "refused") return channel === "mail"
    ? { status: "pending", outcome: "unsent", result: "EENVELOPE" }
    : { status: "review", outcome: "unknown", result: "http_403" };
  if (scenario === "unsent") return { status: "pending", outcome: "unsent" };
  if (scenario === "unknown") return { status: "review", outcome: "unknown" };
  return { status: "success", outcome: "success" };
}

type Fixture = {
  extensions: ReturnType<typeof createExtensionHost>;
  store: Store;
  messageCommands: ReturnType<typeof createMessageCommands>;
  turnSettlement: ReturnType<typeof createTurnSettlement>;
  saveQqBubble: typeof saveQqBubble;
  createMailDelivery: typeof createMailDelivery;
  deliveryLedger: typeof deliveryLedger;
  deliveryId: typeof deliveryId;
  getMessageDb: typeof getMessageDb;
  sseClients: Set<unknown>;
  bus: { listeners: Set<unknown>; unsubscribes: Map<string, unknown>; pendingText: Map<string, unknown> };
};

async function loadFixture(): Promise<Fixture> {
  const file = pathToFileURL(resolve("dist-server/index.js")).href;
  // The packaged entry exposes no test API. Export its existing bindings only in this fixture's module loader.
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== file) return loaded;
    const source = loaded.source!.toString();
    const extensions = /([\w$]+)=createExtensionHost\(DATA_DIR,qqReferences\)/.exec(source)?.[1];
    const store = /messageCommands=createMessageCommands\(([\w$]+)\.appendMessage/.exec(source)?.[1];
    assert(extensions && store, "Expected the H2 host and its message commands");
    return { ...loaded, source: source + `
      export { ${extensions} as extensions, ${store} as store, messageCommands, turnSettlement, saveQqBubble,
        createMailDelivery, deliveryLedger, deliveryId, getMessageDb, sseClients, bus };` };
  } });
  try { return await import(file); }
  finally { hook.deregister(); }
}

type Delivery = Sample & { qqUrl: string; smtpPort: number; ca: string };
async function deliver(host: Fixture, sample: Delivery) {
  const { channel, scenario, number } = sample;
  const { extensions, turnSettlement } = host;
  const ledger = host.deliveryLedger(host.getMessageDb());
  const version = extensions.current(channel);
  let submissions = 0, counted = 0;
  let sourceId: string;
  let send: () => Promise<unknown>;
  let reply: unknown;
  if (channel === "qq") {
    const saved = host.saveQqBubble({
      botId: "local", threadId: "cycle-receipts", actionId: "bubble-" + number, name: "Local",
      draft: { role: "bot", kind: "text", text: scenario === "unsent" ? " " : scenario, proactive: true,
        turnTerminal: true, turnSucceeded: true },
    }, {
      store: host.store, commands: host.messageCommands, allowed: () => true, live: () => false,
      credentials: () => ({ token: "fixture", prefix: "local" }), audit() {}, count: () => { counted++; },
      settle: turnSettlement.settleDelivery,
      extensions: { current: extensions.current, async sendQq(input) {
        submissions++;
        const receipt = await extensions.sendQq({ ...input, url: sample.qqUrl });
        reply = receipt;
        return receipt;
      } },
    });
    assert(saved.deliver);
    sourceId = saved.id;
    send = saved.deliver;
  } else {
    sourceId = "sample-" + number + "@example.test";
    const submission = {
      options: { host: "127.0.0.1", port: sample.smtpPort, secure: true, requireTLS: false,
        connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 5000,
        tls: { minVersion: "TLSv1.2" as const, ca: sample.ca, servername: "smtp.example.test" }, auth: { user: "local", pass: "sample" } },
      messageId: sourceId, envelope: { from: "sender@example.test", to: scenario === "unsent" ? [] : [scenario + "-" + sourceId] },
      raw: Buffer.from("Message-ID: <" + sourceId + ">\r\nSubject: Local\r\n\r\n" + scenario + "\r\n").toString("base64"),
    };
    const mail = host.createMailDelivery({ current: extensions.current, async sendMail(input) {
      submissions++;
      const receipt = await extensions.sendMail(input);
      reply = receipt;
      return receipt;
    } });
    send = () => mail(submission);
  }
  await send();
  const qq = channel === "qq";
  const id = host.deliveryId({ channel, target: qq ? "local" : "sender@example.test" }, qq ? "message" : "call", sourceId);
  const row = ledger.get(id);
  assert(row);
  if (!qq && row.status === "success") counted++;
  const repeated = scenario === "duplicate" ? turnSettlement.settleDelivery(
    { deliveryId: id, attempt: row.attempt, outcome: "success", result: row.result ?? undefined },
    () => { counted++; }) : null;
  const replay = row.status !== "pending";
  if (replay) await send();
  return { channel, number, scenario, version, reply, row, repeated, replay, submissions, counted };
}

type Command = { seq: number; op: string; id: string; key: string; sample?: Delivery };
async function runHost() {
  assert(process.send && process.env.OMB_DATA_DIR && process.env.OMB_TEST_SEALED_PATH === "1");
  const timers = new Map<number, { ms: number; site: string; repeat: boolean }>();
  createHook({
    init(id, type, _parent, resource) {
      if (type !== "Timeout") return;
      const site = new Error().stack?.split("\n").find(line => line.includes("dist-server/index.js"))?.trim() ?? "node";
      const timer = resource as { _idleTimeout: number; _repeat: number | null };
      timers.set(id, { ms: timer._idleTimeout, site, repeat: !!timer._repeat });
    },
    destroy(id) { timers.delete(id); },
  }).enable();
  const active = new Set<Promise<void>>();
  const exits: { pid?: number; code: number | null; signal: NodeJS.Signals | null }[] = [];
  const root = resolve(process.env.OMB_DATA_DIR, "extensions/versions/executor");
  subscribe("tracing:child_process.spawn:end", event => {
    const { process: child } = event as { process: ChildProcess };
    if (!child.spawnargs[1]?.startsWith(root + "/")) return;
    const closed = new Promise<void>(done => child.once("close", (code, signal) => {
      exits.push({ pid: child.pid, code, signal });
      active.delete(closed);
      done();
    }));
    active.add(closed);
  });
  const host = await loadFixture();
  const { extensions, bus } = host;
  async function handle({ id, op, key, sample }: Command) {
    switch (op) {
      case "exits":
        await Promise.all(active);
        return exits;
      case "resources": {
        await Promise.all(active);
        const list = extensions.list();
        return {
          pid: process.pid, workers: active.size, closed: exits.length, subscriptions: { sse: host.sseClients.size, bus: bus.listeners.size, providers: bus.unsubscribes.size },
          pendingText: bus.pendingText.size, timers: [...timers.values()],
          referencedTimers: process.getActiveResourcesInfo().filter(t => t === "Timeout").length,
          refs: list.reduce((n, item) => n + item.refs, 0), retiring: list.filter(item => item.uninstalling).length,
        };
      }
      case "invoke":
        if (sample) return deliver(host, sample);
        if (id === "webhook") return extensions.parseWebhook({ raw: JSON.stringify({ key }), contentType: "application/json" });
        return extensions.invoke(id, "GET", { cycleKey: key, document: [{ id: key, content: key }] });
      case "exit":
        return extensions.invoke(id, "sample-exit", null).then(() => assert.fail("Expected an exit"), (e: Error) => e.message);
      case "check": return extensions.invoke(id, "check", null);
      case "ledger": return host.getMessageDb().prepare("SELECT * FROM deliveries ORDER BY rowid").all();
      default: throw new Error("Unknown fixture operation " + op);
    }
  }
  process.on("message", (command: Command) => {
    const { seq } = command;
    void handle(command).then(value => process.send!({ seq, value }), error => process.send!({ seq, error: String(error.stack) }));
  });
  process.send!({ seq: 0, value: process.pid });
}

if (import.meta.main) await runHost();
