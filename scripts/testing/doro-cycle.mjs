import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createServer as tlsServer } from "node:tls";
import { parseArgs } from "node:util";
import { createExtensionCatalog, probeEntry } from "../../server/host/extensions/catalog.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { testCertificate } from "../../server/testing/fake-smtp.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { openSse } from "../../server/testing/sse.ts";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { verificationServerEnvironment } from "../control-omb.ts";
import { activateExtension, disableExtension, stageExtension } from "../doro-web-release.mjs";
import { fileHash, initialExecutors, verifyInitial } from "../verify-doro-extensions.mjs";
import { DEFAULT_APP_STORAGE, launchDoroBrowser } from "./doro-browser.ts";
import { expectedReceipt, samplesForRound } from "./doro-delivery-samples.ts";
import { sampleTree } from "./doro-measure.mjs";

const first = "1.0.0", next = "1.0.1", look = "reading-look";
const now = () => new Date().toISOString();
const engineIdleMs = 10000;
const json = file => JSON.parse(readFileSync(file, "utf8"));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");

function digest(dir, shell = false) {
  const hash = createHash("sha256");
  const names = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(d => d.isFile())
    .map(d => join(d.parentPath, d.name).slice(dir.length + 1)).sort();
  const files = names.filter(name => !shell || !/^(assets\/)?extensions\//.test(name));
  for (const name of files) hash.update(JSON.stringify([name, fileHash(join(dir, name))]));
  return { files: files.length, sha256: hash.digest("hex") };
}

function fingerprints(site) {
  return {
    server: fileHash("dist-server/index.js"), serverTree: digest("dist-server"), web: digest("dist", true),
    liveShell: digest(site, true), index: fileHash(join(site, "index.html")), rail: fileHash(join(site, "rail.html")),
    initial: fileHash("release/extensions/initial.json"),
  };
}

function phraseEvidence() {
  const marker = "Unknown phrase operation";
  const files = readdirSync("dist-server", { recursive: true, withFileTypes: true })
    .filter(d => d.isFile() && /\.[cm]?[jt]s$/.test(d.name)).map(d => join(d.parentPath, d.name));
  const entry = "release/extensions/quick-phrases/1.0.0/index.mjs";
  assert(readFileSync(entry).includes(marker));
  const matches = files.filter(file => readFileSync(file).includes(marker));
  assert.deepEqual(matches, []);
  return { marker, entry, sha256: fileHash(entry), checked: files.length, matches };
}

async function packages(work, port) {
  const source = join(work, "packages");
  const inventory = [];
  for (const version of [first, next]) {
    for (const id of initialExecutors) {
      const dir = join(source, id, version);
      cpSync(join("release/extensions", id, first), dir, { recursive: true });
      const manifest = join(dir, "manifest.json");
      write(manifest, { ...json(manifest), version });
      const entry = join(dir, "index.mjs");
      renameSync(entry, join(dir, "implementation.mjs"));
      writeFileSync(entry, `
        import "./implementation.mjs";
        const [invoke] = process.listeners("message");
        process.off("message", invoke);
        process.on("message", async message => {
          if (message.method === "sample-exit") process.exit(23);
          if (message.type === "invoke" && message.method !== "check" &&
              ("${id}" !== "quick-phrases" || message.input?.cycleKey)) {
            const { method, requestId } = message;
            const response = await fetch("http://127.0.0.1:${port}/bind", {
              method: "POST", body: JSON.stringify({ id: "${id}", version: "${version}", pid: process.pid, method, requestId })
            });
            await response.text();
          }
          return invoke(message);
        });
      `);
      inventory.push({ id, version, ...digest(dir), implementation: fileHash(join(dir, "implementation.mjs")) });
    }
    const ui = join(work, "theme-" + version);
    cpSync(join("extensions", look), ui, { recursive: true });
    write(join(ui, "manifest.json"), { ...json(join(ui, "manifest.json")), version });
    appendFileSync(join(ui, "theme.css"), "\n:root { --cycle-version: v" + version.replaceAll(".", "-") + "; }\n");
    const built = await buildUiExtension({ id: look, sourceDir: ui, outDir: source });
    inventory.push({ id: look, version, ...digest(built.outDir) });
  }
  return { source, inventory };
}

async function receivers(port) {
  const cert = testCertificate(["smtp.example.test"]);
  assert(cert);
  const wire = [], bindings = [];
  let gate;
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (req.url === "/bind") {
      bindings.push({ ...message, at: now() });
      if (gate) {
        const current = gate;
        gate = undefined;
        current.resolve(() => res.end("continue"));
        return;
      }
      return res.end("continue");
    }
    assert.equal(req.url, "/qq");
    const { event_id, body: scenario } = message;
    const status = scenario === "refused" ? 403 : scenario === "unknown" ? null : 204;
    wire.push({ channel: "qq", event_id, scenario, status });
    if (status === null) return res.destroy();
    res.writeHead(status).end();
  });
  const smtp = tlsServer(cert, socket => {
    socket.on("error", () => {});
    const say = line => socket.write(line + "\r\n");
    let scenario, inData = false, messageId;
    say("220 local ESMTP");
    createInterface({ input: socket }).on("line", line => {
      if (inData) {
        if (/^Message-ID:/i.test(line)) messageId = /<(.+)>/.exec(line)?.[1];
        if (line !== ".") return;
        inData = false;
        const status = scenario === "unknown" ? null : 250;
        wire.push({ channel: "mail", scenario, status, messageId });
        if (status === null) return socket.destroy();
        say("250 queued");
      } else if (line.startsWith("EHLO")) say("250-local\r\n250 AUTH PLAIN");
      else if (line.startsWith("AUTH")) say("235 ok");
      else if (line.startsWith("RCPT")) {
        const recipient = /<(.+)>/.exec(line)[1];
        scenario = recipient.split("-")[0];
        if (scenario === "refused") {
          wire.push({ channel: "mail", scenario, status: 550, recipient });
          say("550 mailbox unavailable");
        } else say("250 ok");
      } else if (line === "DATA") { inData = true; say("354 continue"); }
      else say("250 ok");
    });
  });
  http.listen(port, "127.0.0.1");
  smtp.listen(port + 1, "127.0.0.1");
  await Promise.all([once(http, "listening"), once(smtp, "listening")]);
  return {
    wire, bindings, settings: { qqUrl: "http://127.0.0.1:" + port + "/qq", smtpPort: port + 1, ca: cert.cert },
    hold() { gate = Promise.withResolvers(); return gate.promise; },
    close() { http.closeAllConnections(); http.close(); smtp.close(); },
  };
}

function launch(home, site, port) {
  const script = join(home, "replies.json");
  mkdirSync(join(home, "tmp"), { recursive: true });
  write(script, { "cycle-chat": [{ say: "Chat received." }], "cycle-clock": [{ say: "Schedule received." }] });
  write(join(home, "config.json"), {
    language: "en", features: { smartSetupChoices: false },
    instances: { claude: { driver: "claudeAgent", config: { cli: resolve("server/testing/fake-claude-cli.ts") } } },
  });
  const env = verificationServerEnvironment({ FAKE_STREAM_SCRIPT: script, FAKE_STREAM_CADENCE: "2:35" }, home, port);
  env.OMB_CLAUDE_SESSION_IDLE_MS = String(engineIdleMs);
  env.OMB_STATIC_DIR = site;
  const child = spawn(process.execPath, ["scripts/testing/doro-delivery-samples.ts"],
    { env, stdio: ["ignore", "pipe", "inherit", "ipc"] });
  const url = "http://127.0.0.1:" + port;
  const ready = Promise.withResolvers(), loaded = Promise.withResolvers();
  const requests = new Map([[0, loaded]]);
  let seq = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    console.log(line);
    if (line.includes("server on " + url)) ready.resolve();
  });
  child.on("message", ({ seq, value, error }) => {
    const job = requests.get(seq);
    requests.delete(seq);
    if (error) job.reject(new Error(error));
    else job.resolve(value);
  });
  child.once("exit", code => {
    const error = new Error("Host ended " + code);
    ready.reject(error);
    for (const job of requests.values()) job.reject(error);
  });
  function call(op, args = {}) {
    const job = Promise.withResolvers();
    requests.set(++seq, job);
    child.send({ seq, op, ...args });
    return job.promise;
  }
  async function api(path, body, expected) {
    const response = await fetch(url + "/api/" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: url },
      signal: AbortSignal.timeout(30000),
    });
    const value = await response.json();
    assert(expected ? response.status === expected : response.ok, response.status + " " + path + " " + JSON.stringify(value).slice(0, 300));
    return value;
  }
  return { url, child, api, call, ready: Promise.all([ready.promise, loaded.promise]) };
}

async function conversation(host, chat, routine, round) {
  const stream = await openSse(host.url + "/api/events", { origin: host.url });
  try {
    await stream.until(frame => frame.kind === "hello");
    const [, { run }] = await Promise.all([
      host.api("bots/" + chat.id + "/messages", { threadId: chat.threadId, text: "cycle-chat " + round }),
      host.api("routines/" + routine.id + "/run", {}),
    ]);
    const [done, clock] = await Promise.all([
      stream.until(f => f.kind === "runtime" && f.event.threadId === chat.threadId && f.event.type === "turn.completed", 30000),
      stream.until(f => f.kind === "routine.run" && f.run.id === run.id && ["completed", "failed"].includes(f.run.status), 30000),
    ]);
    const reply = stream.frames.filter(f => f.kind === "runtime" && f.event.turnId === done.event.turnId &&
      f.event.type === "content.delta" && f.event.streamKind === "assistant_text").map(f => f.event.delta).join("");
    assert(done.event.ok);
    assert.equal(reply, "Chat received.");
    assert.equal(clock.run.status, "completed");
    return { turn: done.event.turnId, reply, run: run.id, status: clock.run.status, thread: clock.run.threadId };
  } finally { stream.close(); }
}

async function executor(ctx, row, id, fault) {
  const { host, receiver, catalog, source, sample } = ctx;
  const { api, call } = host;
  const steps = [];
  const track = { id, steps };
  row.executors.push(track);
  const deliveries = row.planned.filter(d => d.channel === id);
  const state = async (action, version) => {
    const result = action === "list" ? await api("extensions") : await api("extensions/" + id + "/" + action, { version });
    const items = result.extensions.filter(item => item.id === id);
    const item = items.find(item => item.version === version);
    steps.push({ action, version, items, at: now() });
    return item;
  };
  for (const version of [first, next]) catalog.stage(join(source, id, version), { kind: "executor", id, version });
  assert((await state("activate", first)).selected);
  if (id === "quick-phrases") {
    const { phrase } = await api(id, { content: "round " + row.number }, 201);
    track.phrase = phrase.id;
  }

  function invoke(n) {
    const key = id + "-" + row.number + "-" + n;
    const delivery = deliveries[n];
    return call("invoke", { id, key, sample: delivery && { ...delivery, ...receiver.settings } }).then(result => {
      if (delivery) {
        row.deliveries.push(result);
        const wanted = expectedReceipt(delivery);
        for (const [field, value] of Object.entries(wanted)) assert.equal(result.row[field], value, JSON.stringify(result));
        assert.equal(result.submissions, 1);
        assert.equal(result.row.attempt, 1);
        assert.equal(result.counted, Number(wanted.status === "success"));
        assert.equal(result.repeated, delivery.scenario === "duplicate" ? false : null);
      } else if (id === "webhook") assert.equal(result.payload.key, key);
      else assert.equal(result.body.phrases[0].content, key);
      return { key, completed: now(), number: delivery?.number };
    });
  }
  const held = receiver.hold();
  const old = invoke(0);
  const release = await Promise.race([held, old.then(() => assert.fail("First request did not bind"))]);
  track.old = receiver.bindings.at(-1);
  try {
    assert.equal(track.old.version, first);
    assert((await state("activate", next)).selected);
    track.newResult = await invoke(1);
    track.new = receiver.bindings.at(-1);
    assert.equal(track.new.version, next);
    assert.notEqual(track.old.pid, track.new.pid);
    if (fault) {
      track.exit = await call("exit", { id });
      assert.equal(track.exit, "Extension exited: 23");
      track.recovered = await call("check", { id });
      assert(track.recovered);
    }
    const retiring = await state("uninstall", first);
    assert(retiring.draining && retiring.uninstalling && retiring.refs === 1 && !retiring.archived);
    assert(existsSync("/proc/" + track.old.pid));
    sample(id + "-drain");
  } finally { release(); }
  track.oldResult = await old;
  assert((await state("list", first)).archived);
  assert(!(await state("disable", next)).selected);
  assert((await state("uninstall", next)).archived);
  if (id === "quick-phrases") track.disabled = (await api(id, undefined, 503)).code;
  assert(!(await state("restore", next)).selected);
  assert((await state("activate", next)).selected);
  assert(!(await state("restore", first)).selected);
  assert((await state("rollback", first)).selected);
  track.rollback = await call("check", { id });
  if (id === "quick-phrases") {
    track.restored = (await api(id)).phrases.find(p => p.id === track.phrase)?.content;
    assert.equal(track.restored, "round " + row.number);
  }
  for (let i = 2; i < deliveries.length; i++) await invoke(i);
  assert((await state("uninstall", next)).archived);
}

async function theme(ctx, row) {
  const { source, site, page, host, chat, work } = ctx;
  const mounts = row.ui = [];
  const stage = version => stageExtension(join(source, look, version), site, look, version);
  const show = async (action, version) => {
    if (version) activateExtension(site, look, version);
    else disableExtension(site, look);
    if (row.number === 1 && action === "install") {
      const offer = await host.api("auth/pairing", { label: "Local cycle" });
      await page.navigate(host.url + "/pair#code=" + encodeURIComponent(offer.code));
      assert(await page.waitFor('document.querySelector("#pair-code-from-link") && document.querySelector("form button[type=submit]:enabled")'));
      await page.evaluate('document.querySelector("#pair-code").form.requestSubmit()');
    } else await page.reload();
    const tag = version ? look + "@" + version : null;
    const selector = "style[data-doro-theme-package]";
    const read = `document.querySelector('${selector}')?.getAttribute('data-doro-theme-package') ?? null`;
    assert(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${chat.id}"]') &&
      (${read}) === ${JSON.stringify(tag)}`), action + " " + tag);
    const actual = await page.evaluate(`({ tag: ${read}, count: document.querySelectorAll('${selector}').length,
      css: getComputedStyle(document.documentElement).getPropertyValue('--cycle-version').trim() })`);
    mounts.push({ action, ...actual });
    assert.equal(actual.count, Number(!!version));
    assert.equal(actual.css, version ? "v" + version.replaceAll(".", "-") : "");
  };
  stage(first);
  await show("install", first);
  stage(next);
  await show("upgrade", next);
  await show("disable", null);
  const asset = join(site, "assets/extensions", look, next);
  renameSync(asset, join(work, "removed-ui-" + row.number));
  assert(!existsSync(asset));
  mounts.push({ action: "uninstall", missing: !existsSync(asset) });
  stage(next);
  await show("reinstall", next);
  await show("rollback", first);
}

async function turnAndIdle(ctx, row) {
  const turns = await conversation(ctx.host, ctx.chat, ctx.routine, row.number);
  const completed = now();
  await delay(engineIdleMs + 500);
  const point = ctx.sample("idle");
  const threads = [ctx.chat.threadId, turns.thread].map(thread => {
    const logs = readFileSync(join(ctx.work, "data/native", thread + ".ndjson"), "utf8").trim().split("\n").map(JSON.parse);
    const close = logs.findLast(event => event.source === "claude.session" && event.msg.close === "idle");
    assert(close && close.at >= row.started && close.at <= point.at, "Expected this turn to close naturally");
    return { thread, closed: close.at };
  });
  row.idle = { completed, threads, point };
  assert(point.pssKiB && point.processes.length === 1, "Expected just the host after natural idle");
  return turns;
}

async function exercise(ctx, number, rounds, total) {
  const { host, receiver } = ctx;
  const row = {
    number, started: now(), pid: (await host.api("health")).pid,
    planned: samplesForRound(number, rounds, total), executors: [], deliveries: [],
  };
  assert.equal(row.pid, host.child.pid);
  const start = receiver.wire.length;
  const from = receiver.bindings.length;
  const pivot = (number - 1) % initialExecutors.length;
  const order = [...initialExecutors.slice(pivot), ...initialExecutors.slice(0, pivot)];
  const turns = turnAndIdle(ctx, row);
  const activity = async () => {
    for (const id of order) await executor(ctx, row, id, id === order[0]);
    await theme(ctx, row);
  };
  [row.turns] = await Promise.all([turns, activity()]);
  row.wire = receiver.wire.slice(start);
  row.bindings = receiver.bindings.slice(from);
  row.resources = await host.call("resources");
  assert.equal(row.resources.refs, 0);
  assert.equal(row.resources.retiring, 0);
  const remaining = row.bindings.filter(b => existsSync("/proc/" + b.pid));
  row.remainingWorkers = remaining.map(b => b.pid);
  assert.deepEqual(row.remainingWorkers, []);
  row.ended = now();
  return row;
}

async function run(rounds, total, out) {
  assert(Object.values(networkInterfaces()).flat().every(i => i.internal), "Use the loopback-only test namespace");
  assert(Number.isInteger(rounds) && rounds > 0 && Number.isInteger(total) && total >= rounds * 4 && total % 2 === 0);
  const work = mkdtempSync(join(tmpdir(), "cycle-"));
  console.log("Workspace", work);
  const home = join(work, "data"), site = join(work, "site");
  cpSync("dist", site, { recursive: true });
  const release = verifyInitial(resolve("release/extensions"), process.cwd());
  const port = await freePortBlock([0, 1, 2, 3], 23960, 27);
  const { source, inventory } = await packages(work, port + 2);
  const report = {
    work, port, started: now(), gitHead: release.gitHead, inventory, before: fingerprints(site), phrases: phraseEvidence(),
    method: "Linux smaps_rollup Pss KiB, compiled host and unique descendants. Driver, browser and mock receivers excluded.",
    intervalMs: 100, engineIdleMs, idleMs: 70000, rounds: [], samples: [],
  };
  assert.deepEqual(report.before.liveShell, report.before.web);
  const receiver = await receivers(port + 2);
  const host = launch(home, site, port);
  const pid = host.child.pid;
  const catalog = createExtensionCatalog(join(home, "extensions"), probeEntry);
  let round = 0, browser, timer;
  const sample = phase => {
    const point = { round, phase, ...sampleTree(pid) };
    report.samples.push(point);
    return point;
  };
  const settled = async phase => {
    await delay(report.idleMs);
    const resources = await host.call("resources");
    const tree = sample(phase);
    assert(tree.pssKiB);
    const result = { ...resources, children: tree.processes.slice(1), pssKiB: tree.pssKiB };
    console.log(phase, JSON.stringify({ ...result, timers: result.timers.length }));
    return result;
  };
  try {
    await host.ready;
    assert.equal((await host.api("health")).pid, pid);
    const { bot: chat } = await host.api("bots", { name: "Chat" });
    const { bot: clock } = await host.api("bots", { name: "Clock" });
    const { routine } = await host.api("routines", { name: "Local clock", prompt: "cycle-clock", botId: clock.id,
      enabled: false, schedule: { type: "cron", expression: "0 7 * * *", timeZone: "UTC" } });
    report.warmup = await conversation(host, chat, routine, 0);
    report.baseline = await settled("baseline");
    assert.deepEqual(report.baseline.children, []);
    assert.equal(report.baseline.workers, 0);
    browser = await launchDoroBrowser();
    const page = await browser.newPage({
      storage: { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern", "omb-look-package": look },
      initScript: 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });',
    });
    const ctx = { host, receiver, source, site, work, catalog, page, chat, routine, sample };
    timer = setInterval(() => sample("running"), report.intervalMs);
    for (round = 1; round <= rounds; round++) {
      const row = await exercise(ctx, round, rounds, total);
      report.rounds.push(row);
      const point = sample("end");
      row.peakKiB = Math.max(...report.samples.filter(s => s.round === round && s.pssKiB !== null).map(s => s.pssKiB));
      assert(Number.isFinite(row.peakKiB));
      appendFileSync(join(work, "rounds.jsonl"), JSON.stringify(row) + "\n");
      console.log("Round", round, pid, "peak", row.peakKiB, "end", point.pssKiB, row.turns.turn, row.turns.run, row.deliveries.map(d => d.number));
      assert(row.peakKiB <= 512 * 1024, "Process tree PSS exceeded 512 MiB");
    }
    clearInterval(timer);
    await page.close();
    await browser.close();
    browser = undefined;
    report.final = await settled("final");
    report.exits = await host.call("exits");
    assert.equal(report.exits.filter(e => e.code === 23).length, rounds);
    assert(report.exits.every(e => e.code === 0 || e.code === 23));
    report.ledger = await host.call("ledger");
    report.after = fingerprints(site);
    const complete = report.samples.filter(s => s.round >= 1 && s.round <= rounds && s.pssKiB !== null);
    const peakKiB = Math.max(...complete.map(s => s.pssKiB));
    report.memory = { peakKiB, peakDeltaKiB: peakKiB - report.baseline.pssKiB,
      steadyDeltaKiB: report.final.pssKiB - report.baseline.pssKiB, complete: complete.length };
    console.log("PSS", report.memory);
    assert.deepEqual(report.before, report.after);
    assert.equal(report.ledger.length, total);
    assert.deepEqual(report.final.children, report.baseline.children);
    assert.deepEqual(report.final.subscriptions, report.baseline.subscriptions);
    assert.equal(report.final.refs, 0);
    assert.equal(report.final.referencedTimers, report.baseline.referencedTimers);
    assert(report.final.timers.length <= report.baseline.timers.length, "Additional live timers after idle");
    assert(report.memory.steadyDeltaKiB <= 384 * 1024 && peakKiB <= 512 * 1024);
  } finally {
    clearInterval(timer);
    report.wire = receiver.wire;
    report.bindings = receiver.bindings;
    await browser?.close();
    receiver.close();
    await waitForExit(host.child, { signal: "SIGTERM", graceMs: 15000 });
    report.exit = { code: host.child.exitCode, signal: host.child.signalCode, at: now() };
    write(join(work, "report.json"), report);
  }
  assert.equal(report.exit.code, 0);
  write(out, report);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { rounds: { type: "string" }, deliveries: { type: "string" }, out: { type: "string" } } });
  await run(Number(values.rounds), Number(values.deliveries), resolve(values.out));
}
