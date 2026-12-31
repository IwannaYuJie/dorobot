import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { verificationServerEnvironment } from "../control-omb.ts";
import { request } from "../mcp-server.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";

const root = resolve(import.meta.dirname, "../..");
const input = "Measure one response";
const reply = "A short local response.";
const cadence = "4:40";
const idleMs = 10_000;
const intervalMs = 100;
const phases = ["cold", "warm", "switch", "resume"];
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const now = () => new Date().toISOString();

export function bundleStats(meta, dir = root) {
  const entries = Object.entries(meta.outputs).map(([file, output]) => ({
    file, entryPoint: output.entryPoint, inputs: Object.keys(output.inputs),
    esbuildBytes: output.bytes, bytes: statSync(join(dir, file)).size,
  }));
  const dist = join(dir, "dist-server");
  const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  return {
    entries, inputCount: Object.keys(meta.inputs).length,
    entryBytes: entries.reduce((n, entry) => n + entry.bytes, 0),
    distFiles: files.length, distBytes: files.reduce((n, f) => n + statSync(join(f.parentPath, f.name)).size, 0),
  };
}

export function sampleTree(pid) {
  const at = now();
  const processes = [];
  const pids = new Set([pid]);
  for (const child of pids) {
    const path = `/proc/${child}`;
    try {
      for (const tid of readdirSync(path + "/task")) {
        const children = readFileSync(`${path}/task/${tid}/children`, "utf8");
        for (const id of children.match(/\d+/g) ?? []) pids.add(Number(id));
      }
      const match = /^Pss:\s+(\d+) kB$/m.exec(readFileSync(path + "/smaps_rollup", "utf8"));
      if (!match) throw new Error("Pss absent");
      processes.push({ pid: child, pssKiB: Number(match[1]) });
    } catch (error) {
      processes.push({ pid: child, pssKiB: null, reason: error.code ?? error.message });
    }
  }
  const pssKiB = processes.some(p => p.pssKiB === null) ? null : processes.reduce((n, p) => n + p.pssKiB, 0);
  return { at, processes, pssKiB };
}

export function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

export function summarize(rounds) {
  const metric = fn => stats(rounds.map(fn));
  return {
    startupMs: metric(r => r.startupMs),
    phases: Object.fromEntries(phases.map(name => [name, {
      firstMs: metric(r => r[name].firstMs),
      phaseToFirstMs: metric(r => r[name].phaseToFirstMs),
      peakKiB: metric(r => r[name].peakKiB),
    }])),
    readyKiB: metric(r => r.ready.pssKiB),
    peakKiB: metric(r => r.peakKiB),
    idleKiB: metric(r => r.idle.after.pssKiB),
    beforeIdleKiB: metric(r => r.idle.before.pssKiB),
    reclaimed: rounds.filter(r => r.idle.reclaimed).length,
    exit: {
      subscriptions: metric(r => r.exit.subscriptions),
      openHandles: metric(r => r.exit.openHandles),
      extraResources: metric(r => r.exit.extraResources.length),
      remainingPids: metric(r => r.exit.remainingPids.length),
    },
  };
}

async function ready(child, url) {
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(30_000) });
  for await (const line of lines) {
    if (line.includes("server on " + url)) {
      assert.equal((await request("/api/health", {}, url)).pid, child.pid);
      return;
    }
  }
  throw new Error("Fixture did not start");
}

async function* events(response) {
  for await (const line of createInterface({ input: response })) {
    if (line.startsWith("data: ")) yield JSON.parse(line.slice(6));
  }
}

async function send(url, bot, stream, started) {
  const sent = performance.now();
  const post = request(`/api/bots/${bot.id}/messages`, {
    method: "POST", body: JSON.stringify({ threadId: bot.threadId, text: input }),
  }, url);
  const receive = async () => {
    let first, text = "";
    while (true) {
      const { value: frame, done } = await stream.next();
      assert(!done, "Fixture stream ended");
      const e = frame.event;
      if (frame.kind !== "runtime" || e.threadId !== bot.threadId) continue;
      if (e.type === "content.delta" && e.streamKind === "assistant_text" && e.delta) {
        const time = performance.now();
        first ??= { at: now(), firstMs: time - sent, phaseToFirstMs: time - started, seq: frame.seq, turn: e.turnId };
        text += e.delta;
      }
      if (e.type === "turn.completed") {
        assert(e.ok && first && first.turn === e.turnId && first.seq < frame.seq, "Missing first segment or failed turn");
        assert.equal(text, reply);
        return { ...first, endSeq: frame.seq };
      }
    }
  };
  const [, result] = await Promise.all([post, receive()]);
  return result;
}

function extraResources(before, after) {
  const remaining = [...after];
  for (const name of before) {
    const i = remaining.indexOf(name);
    if (i >= 0) remaining.splice(i, 1);
  }
  return remaining;
}

export async function measureRound(number, dir = root) {
  const before = process.getActiveResourcesInfo();
  const port = await freePortBlock([0, 1], 23960, 29);
  const url = "http://127.0.0.1:" + port;
  const home = mkdtempSync(join(tmpdir(), "doro-measure-"));
  const script = join(home, "reply.json");
  mkdirSync(join(home, "tmp"));
  writeFileSync(script, JSON.stringify({ [input]: [{ say: reply }] }));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    language: "en", features: { smartSetupChoices: false },
    instances: { claude: { driver: "claudeAgent", config: { cli: join(root, "server/testing/fake-claude-cli.ts") } } },
  }));
  const env = verificationServerEnvironment({ OMB_DEV_TRUST_LOCAL_BROWSER: "0", FAKE_STREAM_SCRIPT: script, FAKE_STREAM_CADENCE: cadence }, home, port);
  env.OMB_CLAUDE_SESSION_IDLE_MS = String(idleMs);
  const samples = [];
  let phase = "cold", response, stream, socket;
  const started = performance.now();
  const child = spawn(process.execPath, [join(dir, "dist-server/index.js")], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
  const row = { number, at: now(), pid: child.pid, port, samples };
  const sample = () => {
    const point = { phase, ...sampleTree(child.pid) };
    samples.push(point);
    return point;
  };
  const timer = setInterval(sample, intervalMs);
  try {
    await ready(child, url);
    row.startupMs = performance.now() - started;
    row.ready = sample();
    const { bot } = await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Measure" }) }, url);
    const req = get(url + "/api/events", { agent: false, headers: { origin: url, accept: "text/event-stream" } });
    req.setTimeout(30_000, () => req.destroy());
    [response] = await once(req, "response");
    socket = response.socket;
    stream = events(response);
    assert.equal((await stream.next()).value.kind, "hello");
    for (const name of phases) {
      phase = name;
      const start = name === "cold" ? started : performance.now();
      if (name === "switch") {
        await request("/api/config", { method: "PATCH", body: JSON.stringify({ anthropic: { key: "fixture-only" } }) }, url);
      }
      const turn = await send(url, bot, stream, start);
      const enginePid = readJson(env.FAKE_CLAUDE_DUMP).pid;
      const end = sample();
      assert(end.processes.some(p => p.pid === enginePid), "Missing fixture engine");
      row[name] = { ...turn, enginePid, peakKiB: stats(samples.filter(s => s.phase === name).map(s => s.pssKiB)).max };
      if (name === "warm") assert.equal(enginePid, row.cold.enginePid);
      if (name === "switch") {
        assert.notEqual(enginePid, row.warm.enginePid);
        phase = "idle";
        await delay(idleMs + 500);
        const after = sample();
        const log = readFileSync(join(home, "native", bot.threadId + ".ndjson"), "utf8");
        const idleClose = log.trim().split("\n").map(JSON.parse).findLast(e => e.source === "claude.session" && e.msg.close === "idle");
        row.idle = { before: end, after, closedAt: idleClose?.at ?? null,
          reclaimed: Boolean(idleClose) && !existsSync("/proc/" + enginePid) };
      }
      if (name === "resume") assert.notEqual(enginePid, row.switch.enginePid);
    }
    row.peakKiB = stats(samples.map(s => s.pssKiB)).max;
  } finally {
    clearInterval(timer);
    response?.destroy();
    await stream?.return();
    await waitForExit(child, { signal: "SIGTERM", graceMs: 12_000 });
    await removeTempDir(home);
  }
  await setImmediate();
  const after = process.getActiveResourcesInfo();
  const seen = new Set(samples.flatMap(s => s.processes.map(p => p.pid)));
  row.exit = { at: now(), code: child.exitCode, signal: child.signalCode,
    subscriptions: Number(!response.closed), openHandles: [socket, child.stdout].filter(handle => !handle.closed).length,
    before, after, extraResources: extraResources(before, after),
    remainingPids: [...seen].filter(pid => existsSync("/proc/" + pid)) };
  return row;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { rounds: { type: "string", default: "20" }, out: { type: "string" } } });
  const count = Number(values.rounds);
  assert(Number.isSafeInteger(count) && count > 0 && values.out, "Use --rounds 20 --out <file.json>");
  const out = resolve(values.out);
  const meta = process.env.DORO_META || join(dirname(out), basename(out, ".json") + "-meta.json");
  const bundle = bundleStats(readJson(meta));
  const startedAt = now();
  console.log("Measuring", count, "rounds with", meta);
  const rounds = [];
  for (let i = 1; i <= count; i++) {
    const row = await measureRound(i);
    rounds.push(row);
    console.log(i, row.at, row.pid, row.peakKiB, row.idle.reclaimed, row.exit);
  }
  const summary = summarize(rounds);
  const method = {
    node: process.version, platform: process.platform, arch: process.arch,
    input, reply, cadence, concurrency: 1, idleMs, intervalMs,
    memory: "Linux smaps_rollup Pss (KiB), unique fixture server and descendant PIDs only. Incomplete samples have null totals.",
    peak: "Maximum complete tree sample at interval or phase boundaries. Phase summaries use one value per round.",
    cgroup: null, cgroupReason: "No exclusive cgroup established; tree PSS only.",
    time: "ISO UTC; performance.now() ms; nearest rank over observed values only.",
    firstMs: "POST to first nonempty assistant_text SSE delta, same thread and turn as completion.",
    phaseToFirstMs: "Includes host start and setup for cold, fixture provider reload for switch. Resume follows idle close.",
    exit: "Open measurement SSE responses, open SSE socket and child stdout handles, active Node resources above pre-spawn counts by type, sampled PIDs still present. Internal bus counts unavailable.",
    bytes: "Final file lengths in bytes, esbuildBytes before postprocessing. distBytes also includes tsc and copied files.",
  };
  writeFileSync(out, JSON.stringify({ startedAt, endedAt: now(), method, meta, bundle, summary, rounds }, null, 2) + "\n");
  console.log(JSON.stringify(summary));
}
