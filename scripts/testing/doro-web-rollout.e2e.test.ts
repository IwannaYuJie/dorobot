import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { openSse, type SseRecorder } from "../../server/testing/sse.ts";
import { grantFixture } from "../../server/testing/turn-access-fixture.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { runControlOmb } from "../control-omb.ts";
import { request } from "../mcp-server.ts";
import { launchChrome, type Chrome, type Page } from "./bench-desktop-page.ts";
import { health, sourceHost } from "./doro-web-fixture.ts";
import { buildSample, prepareSamples, release, site, type Sample } from "./doro-web-samples.ts";

const storage = { "omb-email-gate": "skipped", "omb-simple-mode-prompt": "1", "grok-move-2026-11": "1", "modelgo-offer-2026-11": "1" };
const marker = "document.querySelector('#web-sample')?.textContent";

async function openPair(chrome: Chrome, url: string, sample: Sample, bypass = false) {
  const home = await chrome.newPage({ storage });
  if (bypass) {
    await home.send("Network.enable");
    await home.send("Network.setBypassServiceWorker", { bypass: true });
  }
  await home.send("Page.navigate", { url });
  expect(await home.waitFor("document.querySelector('[data-sidebar-bot-row]')", 45_000)).toBe(true);
  expect(await home.evaluate(marker)).toBe("index " + sample.label);
  const rail = await chrome.newPage({ storage, railBridge: true });
  try {
    await rail.send("Page.navigate", { url: url + "/rail" });
    expect(await rail.waitFor("document.readyState === 'complete' && location.pathname === '/rail' && document.querySelector('#web-sample')", 30_000)).toBe(true);
    expect(await rail.evaluate(marker)).toBe("rail " + sample.label);
  } finally {
    await rail.close();
  }
  return { home, timeOrigin: await home.evaluate<number>("performance.timeOrigin") };
}

async function firstPanel(url: string, { home, timeOrigin }: Awaited<ReturnType<typeof openPair>>, sample: Sample) {
  const address = url + "/" + sample.path;
  const entries = "performance.getEntriesByName(" + JSON.stringify(address) + ")";
  expect(await home.evaluate(entries + ".length")).toBe(0);
  expect(await home.evaluate("caches.match(" + JSON.stringify(address) + ").then(Boolean)")).toBe(false);
  await home.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'?', bubbles:true, cancelable:true}))");
  expect(await home.waitFor("document.querySelector('dialog[open] #shortcuts-dialog-title')", 20_000)).toBe(true);
  const title = await home.evaluate<string>("document.querySelector('#shortcuts-dialog-title').textContent");
  expect(title).toContain("Panel " + sample.label);
  expect(await home.evaluate("performance.timeOrigin")).toBe(timeOrigin);
  expect(await home.evaluate(marker)).toBe("index " + sample.label);
  const timing = await home.evaluate<{ status: number; worker: boolean }>(entries + ".map(r => ({status:r.responseStatus, worker:r.workerStart>0}))[0]");
  expect(timing.status).toBe(200);
  const response = await fetch(address);
  const mime = response.headers.get("content-type");
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(mime).toBe("text/javascript");
  expect(bytes.toString()).not.toMatch(/^\s*(<!doctype|<html)/i);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sample.sha256);
  return { ...sample, title, ...timing, http: response.status, mime, bytes: bytes.length, timeOrigin };
}

type Trace = { hello: string[]; errors: number; checkpoints: Record<string, string>; messages: { id: string; cursor: string; text: string }[] };

async function observe(page: Page, thread: string) {
  await page.evaluate(`(() => {
    const events = new EventSource('/api/events?screens=off');
    const trace = window.webTrace = { hello: [], errors: 0, checkpoints: {}, messages: [] };
    events.onerror = () => { trace.errors++; events.close(); };
    events.onmessage = ({data, lastEventId}) => {
      const frame = JSON.parse(data);
      if (frame.kind === 'hello') trace.hello.push(frame.cursor);
      if (frame.kind === 'bot') trace.checkpoints[frame.bot.name] = lastEventId;
      if (frame.kind === 'message' && frame.threadId === ${JSON.stringify(thread)} && frame.message.role === 'bot')
        trace.messages.push({ id: frame.message.id, cursor: lastEventId, text: frame.message.text });
    };
  })()`);
  expect(await page.waitFor("window.webTrace.hello.length", 15_000)).toBe(true);
  return () => page.evaluate<Trace>("window.webTrace");
}

it("publishes B and C and restores B on one host during one streamed turn", async () => {
  prepareSamples();
  const a = await buildSample("A");
  await release("stage", a);
  await release("activate", a);
  const host = await sourceHost(site, true);
  const { url, pid, dataDir } = host.info;
  let chrome: Chrome | undefined;
  let replay: SseRecorder | undefined;
  const post = (path: string, body: unknown, method = "POST") => request(path, { method, body: JSON.stringify(body) }, url);
  try {
    const { bots: [probe] } = await request("/api/bots", {}, url);
    const { bot } = await post("/api/bots", { name: "Web chat" });
    const thread = bot.threadId;
    const gateFile = join(dataDir, "finish-turn");
    grantFixture(dataDir, { botId: bot.id }, ["mcp:agents:list_room_targets"]);
    const progress = "First batch.";
    const reply = "Last batch.";
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [bot.id]: { script: [{ key: "rollout", match: ["Count samples"], progress, gateFile, reply }] },
    }));
    chrome = await launchChrome(process.env.OMB_UI_CHROMIUM!);
    const oldA = await openPair(chrome, url, a);
    expect(await oldA.home.waitFor("navigator.serviceWorker.controller", 20_000)).toBe(true);
    const trace = await observe(oldA.home, thread);
    const streamId = (await trace()).hello[0].split(":")[0];
    expect(streamId).toMatch(/^[a-f0-9]{8}$/);
    const steps: { action: string; label: string; webBuild: string; pid: number; cursor: string; home: string; rail: string }[] = [];
    const checkpoint = async (action: string, sample: Sample) => {
      const active = await request("/web-release.json", {}, url);
      expect(active.webBuild).toBe(sample.webBuild);
      const current = await health(url);
      expect(current.pid).toBe(pid);
      const name = "Release " + (steps.length + 1);
      await post("/api/bots/" + probe.id + "/profile", { name }, "PATCH");
      expect(await oldA.home.waitFor("window.webTrace.checkpoints['" + name + "']", 15_000)).toBe(true);
      const seen = await trace();
      const cursor = seen.checkpoints[name];
      expect(cursor.split(":")[0]).toBe(streamId);
      expect(seen.hello).toHaveLength(1);
      expect(seen.errors).toBe(0);
      expect(seen.messages.some(m => m.text === reply)).toBe(false);
      steps.push({ action, label: sample.label, webBuild: active.webBuild, pid: current.pid, cursor, home: "index " + sample.label, rail: "rail " + sample.label });
    };
    await checkpoint("activate", a);
    replay = await openSse(url + "/api/events");
    const disconnected = (await replay.until(f => f.kind === "hello")).cursor;
    expect(disconnected.split(":")[0]).toBe(streamId);
    replay.close();
    await post("/api/bots/" + bot.id + "/messages", { threadId: thread, text: "Count samples" });
    expect(await oldA.home.waitFor("window.webTrace.messages.some(m => m.text === 'First batch.')", 35_000)).toBe(true);
    const b = await buildSample("B");
    await release("stage", b);
    expect((await request("/web-release.json", {}, url)).webBuild).toBe(a.webBuild);
    await release("activate", b);
    const oldB = await openPair(chrome, url, b, true);
    await checkpoint("activate", b);
    const c = await buildSample("C");
    expect(new Set([a.path, b.path, c.path]).size).toBe(3);
    expect(new Set([a.sha256, b.sha256, c.sha256]).size).toBe(3);
    await release("stage", c);
    expect((await request("/web-release.json", {}, url)).webBuild).toBe(b.webBuild);
    await release("activate", c);
    const current = await openPair(chrome, url, c);
    await checkpoint("activate", c);
    const panels = [await firstPanel(url, oldA, a), await firstPanel(url, oldB, b)];
    expect(panels.map(p => p.worker)).toEqual([true, false]);
    await current.home.close();
    replay = await openSse(url + "/api/events", { "Last-Event-ID": disconnected });
    const resumed = await replay.until(f => f.kind === "hello");
    expect(resumed.resumed).toBe(true);
    expect(resumed.cursor.split(":")[0]).toBe(streamId);
    const received = (text: string) => replay!.until(f => f.kind === "message" && f.threadId === thread && f.message.text === text, 20_000);
    const first = await received(progress);
    expect(first.seq).toBeGreaterThan(Number(disconnected.split(":")[1]));
    expect(first.message.id).toBe((await trace()).messages.find(m => m.text === progress)?.id);
    await release("rollback", b);
    const restored = await openPair(chrome, url, b);
    await checkpoint("rollback", b);
    expect(steps.map(s => s.label)).toEqual(["A", "B", "C", "B"]);
    expect(await oldA.home.evaluate("performance.timeOrigin")).toBe(oldA.timeOrigin);
    expect(await oldB.home.evaluate("performance.timeOrigin")).toBe(oldB.timeOrigin);
    await restored.home.close();
    writeFileSync(gateFile, "go");
    const last = await received(reply);
    expect(last.seq).toBeGreaterThan(first.seq);
    expect(first.message.turnId).toBeTruthy();
    expect(last.message.turnId).toBe(first.message.turnId);
    expect(await runControlOmb(["wait", "--bot", bot.id, "--task", thread, "--timeout", "45", "--url", url])).toMatchObject({ status: "settled" });
    expect(await oldA.home.waitFor("window.webTrace.messages.some(m => m.text === 'Last batch.')", 15_000)).toBe(true);
    const seen = await trace();
    expect(seen.hello).toHaveLength(1);
    expect(seen.errors).toBe(0);
    expect(seen.messages.filter(m => m.text === reply)).toEqual([{ id: last.message.id, text: reply, cursor: streamId + ":" + last.seq }]);
    const { messages } = await request("/api/threads/" + thread + "/messages", {}, url) as { messages: WireMessage[] };
    const terminal = messages.filter(m => m.turnTerminal);
    expect(terminal).toMatchObject([{ id: last.message.id, turnId: first.message.turnId, turnSucceeded: true, text: reply }]);
    expect(messages.filter(m => m.text === reply)).toHaveLength(1);
    expect((await health(url)).pid).toBe(pid);
    const summary = {
      pid, streamId, steps, panels, samples: [a, b, c], seen, disconnected, resumed,
      replay: { first: first.seq, last: last.seq }, terminal: { count: terminal.length, id: last.message.id, turn: first.message.turnId, text: reply, settled: true },
    };
    console.info("Web rollout", JSON.stringify(summary));
    if (process.env.DORO_ROLLOUT_SUMMARY) writeFileSync(process.env.DORO_ROLLOUT_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
  } finally {
    replay?.close();
    await chrome?.close();
    await host.close();
  }
}, 1_200_000);
