import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  "per-kind": { type: "string", default: "25" }, seed: { type: "string", default: "105" }, out: { type: "string" },
} });
const seed = Number(values.seed), perKind = Number(values["per-kind"]);
assert(Number.isSafeInteger(seed) && Number.isSafeInteger(perKind) && perKind > 0 && values.out,
  "Expected --per-kind <positive integer> --seed <integer> --out <file>");

const home = mkdtempSync(join(tmpdir(), "doro-stream-"));
for (const key of ["AGENT_DATA_DIR", "OPENMAUSBOT_HOME", "OMB_DATA_DIR"]) delete process.env[key];
Object.assign(process.env, { HOME: home, USERPROFILE: home, OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1" });
try {
  const report = await run();
  writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ seed, perKind, ...report.summary }));
  assert(Object.values(report.summary.defects).every(n => n === 0), "Stream matrix failed");
} finally {
  rmSync(home, { recursive: true, force: true });
}

async function run() {
  const { createExtensionHost } = await import("../../server/boot/extensions.ts");
  const { EventBus } = await import("../../server/harness/bus.ts");
  const { ProviderRegistry } = await import("../../server/harness/registry.ts");
  const { createExtensionCatalog, probeEntry } = await import("../../server/host/extensions/catalog.ts");
  const { compatDrivers, providerWorkers } = await import("../../server/host/extensions/provider.ts");
  const { RoutineManager } = await import("../../server/routines.ts");
  const { RuntimeCoordinator } = await import("../../server/runtime-coordinator.ts");
  const { recordEvents } = await import("../../server/testing/events.ts");
  const { freePortBlock } = await import("../../server/testing/ports.ts");
  const { createTurnExecutions } = await import("../../server/turns/execution.ts");
  const { observeRoomTurn, observeTurnFold } = await import("../../server/turns/observe.ts");
  const { createTurnOwnership } = await import("../../server/turns/ownership.ts");
  const { prepareTurn } = await import("../../server/turns/prepare.ts");
  const { createTurnRelease } = await import("../../server/turns/release.ts");
  const { executionKey, withRevisionChange } = await import("../../server/turns/revision-proxy.ts");
  const { createTurnSettlement } = await import("../../server/turns/settle.ts");

  let state = seed, sequence = 0;
  function random(n) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  }
  const rows = new Map(), changes = [], exclusive = [], held = new Map();
  const root = join(home, "extensions");
  const host = createExtensionHost(home);
  const catalog = createExtensionCatalog(root, probeEntry);
  const key = version => ({ kind: "executor", id: "compat", version });
  const version = () => host.current("compat");
  const drivers = () => compatDrivers(root);
  const ownership = createTurnOwnership(() => {});
  const release = createTurnRelease(() => {}, () => {});
  const settlement = createTurnSettlement();
  const turns = createTurnExecutions(engine => registry.revision(engine), ownership, (threadId, turnId) => {
    rows.get(threadId).unbound++;
    settlement.clear(threadId, turnId);
  });
  const log = [];
  const bus = new EventBus((_, data) => log.push(data), event => {
    turns.publish(event, owned => bus.publish(owned), release.turnResourceOwners.get(event.threadId));
    return true;
  });
  const registry = new ProviderRegistry(Object.assign([], { current: drivers }), {
    compat: { drivers, current: version, turns: () => turns, written: () => bus.written() },
  });
  const events = recordEvents({ onEvent: listener => bus.subscribe(listener) });
  const until = (row, type, match = () => true) =>
    events.until(e => e.threadId === row.threadId && e.type === type && match(e));
  const running = id => registry.catalog().flatMap(d => d.instances).find(i => i.instanceId === id).running;
  const [low, high] = (process.env.OMB_TEST_PORTS ?? "24150-24189").split("-").map(Number);
  const port = await freePortBlock([0], low, high - low + 1);
  const config = revision => ({ driver: "openai-compat", config: { url: "http://127.0.0.1:" + port + "/" + revision + "/v1" },
    environment: { OPENAI_COMPAT_API_KEY: "fixture-only" } });
  const frame = content => "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + "\n\n";
  const upstream = createServer(async (req, res) => {
    if (req.url.endsWith("/models")) return res.end('{"data":[{"id":"local"}]}');
    if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    const row = rows.get(model);
    row.requests.push(req.url.split("/")[1]);
    held.set(model, res);
    res.on("close", () => held.delete(model));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame("first/" + model));
  });

  const ignore = ownership.ignoreProviderEvent;
  let routine, coordinator;
  observeTurnFold(bus, ignore, settlement, () => {}, event => {
    const row = rows.get(event.threadId);
    if (row.kind === "routine") routine.handleRuntimeEvent(event);
    if (event.type === "thread.token-usage.updated") settlement.record(event);
    if (event.type !== "turn.completed") return;
    row.settlements++;
    row.owner = turns.current(event.threadId, event.providerInstanceId);
    row.terminal = { at: ++sequence, ok: event.ok, reason: event.stopReason, turnId: event.turnId };
    settlement.takeUsage(event);
    ownership.revokeInternalCapabilityForProviderEvent(event);
    ownership.directTurnGenerationByThread.delete(event.threadId);
    release.releaseTurnResources(release.turnResourceOwners.get(event.threadId));
  });

  async function dispatch(row, ids = {}) {
    const { threadId, instanceId } = row;
    const generation = ownership.beginInternalCapabilityGeneration(threadId);
    const owner = release.beginResources(threadId, generation);
    assert(release.turnResources.claim(row.resource, owner));
    const task = { threadId, generation, ...ids };
    if (row.kind === "room") {
      task.model = threadId;
      observeRoomTurn(bus, { threadId, ignore, turnId: () => row.turnId, observe() {},
        text: text => row.roomText = text, complete: event => row.roomTurnId = event.turnId });
    } else ownership.startDirect(owner);
    const work = prepareTurn(task, () => registry.get(instanceId)).dispatch(turns, engine =>
      engine.adapter.sendTurn({ threadId, model: threadId, text: "Stream " + threadId }));
    const result = row.kind === "room" ? await work :
      (await ownership.guardDirectDispatch(owner, work, () => false, () => registry.get(instanceId).adapter.interruptTurn(threadId))).value;
    row.task = task;
    row.turnId = result.turnId;
    row.execution = result.execution;
  }

  async function start(row) {
    const { threadId, kind } = row;
    row.revision = version();
    if (kind === "routine") {
      let now = Date.now();
      routine = new RoutineManager({
        file: join(home, threadId + ".json"), now: () => now, emit() {}, botState: () => "ready",
        createTask: () => ({ threadId }), directTurn: id => ({ routineRunId: turns.current(id)?.runId }),
        startTurn: (_bot, _thread, _prompt, _place, _trigger, _fail, runId) => dispatch(row, { runId }),
      });
      now = routine.create({ name: threadId, prompt: threadId, botId: "reporter", runOn: "cloud",
        schedule: { type: "once", at: now + 60000 } }).nextRunAt;
      await routine.tick();
    } else if (kind === "handoff") {
      const parent = "parent-" + threadId, address = { botId: "chief", threadId: parent };
      coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host: {
        validate: () => undefined, busy: () => false, chiefOf: () => true, levelOf: () => ({ level: "ask" }),
        names: node => ({ assignee: node.botId, requester: "chief", person: "owner" }),
        park() {}, report() {}, changed() {},
        async run(node, resumed, _signal, composed) {
          if (resumed) {
            row.reports.push(composed.text);
            return { ok: true, text: "received" };
          }
          await dispatch(row, { assignmentId: node.id });
          const end = await until(row, "turn.completed");
          return { ok: end.ok, text: textFor(row) };
        },
      } });
      coordinator.beginTurn({ id: parent, address, brief: threadId, level: "ask", origin: { kind: "user", request: threadId } });
      const { node } = coordinator.enqueue(address, parent, undefined, { botId: "worker", threadId }, threadId);
      row.assignmentId = node.id;
      row.reports = [];
      coordinator.endTurn(parent, { ok: true, text: "" });
      coordinator.tick();
    } else await dispatch(row);
    const first = await until(row, "content.delta");
    row.first = { at: ++sequence, text: first.delta, executionId: executionKey(first) };
    assert.equal(first.delta, "first/" + threadId);
    assert.equal(row.execution.revision, row.revision);
    assert.equal(row.terminal, undefined);
  }

  function textFor(row) {
    return events.events.filter(e => e.threadId === row.threadId && e.type === "content.delta").map(e => e.delta).join("");
  }

  async function finish(row) {
    const { threadId, instanceId, cause } = row;
    const res = held.get(threadId);
    assert.equal(turns.current(threadId, instanceId), row.execution);
    assert(release.turnResources.owns(row.resource, row.execution));
    row.afterSwitch = registry.revision(registry.get(instanceId));
    const tail = Array.from({ length: row.chunks }, (_, n) => "/" + threadId + "-" + n);
    for (const part of tail) res.write(frame(part));
    await until(row, "content.delta", e => e.delta.endsWith(tail.at(-1)));
    row.continuedAt = ++sequence;
    row.text = textFor(row);
    assert.equal(row.text, row.first.text + tail.join(""));
    if (cause === "userStop") {
      await turns.replyAdapter(registry.get(instanceId)).interruptTurn(threadId, row.turnId);
    } else if (cause === "executorError") {
      res.end('data: {"error":{"message":"invalid request, matrix failure ' + threadId + '"}}\n\n');
    } else {
      res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    const end = await until(row, "turn.completed");
    await bus.flush();
    settlement.apply(end, () => row.settlements++);
    await setImmediate();
    row.status = end.ok ? "completed" : end.stopReason === "interrupted" ? "stopped" : "failed";
    row.release = { at: ++sequence, unbound: row.unbound, binding: !turns.has(threadId),
      session: !registry.get(instanceId).adapter.hasSession(threadId),
      resource: release.turnResources.free(row.resource) && !release.turnResourceOwners.has(threadId),
      capability: !ownership.activeInternalGenerationByThread.has(threadId), steps: bus.liveSteps(threadId).length };
    if (row.kind === "routine") {
      const [run] = routine.listRuns();
      row.run = { id: run.id, threadId: run.threadId, status: run.status, output: run.output };
      routine.close();
    } else if (row.kind === "handoff") {
      coordinator.tick();
      await setImmediate();
      const node = coordinator.node(row.assignmentId);
      row.assignment = { id: node.id, threadId: node.threadId, status: node.status, reported: node.reported, result: node.result };
      coordinator.close();
    }
  }

  const waves = Array.from({ length: perKind }, (_, i) => {
    const stop = random(5) === 0 ? ["direct", "room"][random(2)] : undefined;
    const fault = random(5) === 0 ? ["direct", "room", "routine", "handoff"][random(4)] : undefined;
    return ["room", "direct", "routine", "handoff"].map(kind => {
      const threadId = kind + "-" + (i + 1);
      const solo = kind === "direct" && i + 1 < perKind;
      const row = { wave: i + 1, kind, threadId, instanceId: solo ? "solo" : "shared", resource: solo ? "device" : threadId,
        cause: kind === stop ? "userStop" : kind === fault ? "executorError" : "plannedSwitch",
        chunks: 16 + random(17), requests: [], settlements: 0, unbound: 0 };
      rows.set(threadId, row);
      return row;
    });
  });
  const disposals = [];
  function track(instance) {
    const dispose = instance.dispose;
    instance.dispose = () => {
      const closed = dispose();
      disposals.push(closed);
      return closed;
    };
    return instance;
  }
  try {
    await new Promise((resolve, reject) => upstream.once("error", reject).listen(port, "127.0.0.1", resolve));
    execFileSync(process.execPath, ["scripts/build-doro-extension.mjs", "compat", "--out", home]);
    const old = "1.0.0", next = "1.0.1";
    const source = join(home, "compat", old), target = join(home, "compat", next);
    cpSync(source, target, { recursive: true });
    const manifest = join(target, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: next }));
    catalog.stage(source, key(old));
    catalog.stage(target, key(next));
    await host.change("activate", key(old));
    await registry.load({ shared: config(old), solo: config(old) }, track);
    const shared = registry.get("shared");
    bus.attach(registry.instances());
    async function switchSharedOnlyWhileBusy(revision, defer) {
      const configs = { shared: config(revision) };
      if (!defer) configs.solo = config(revision);
      assert.deepEqual(await registry.reloadRevision(revision, configs, track), []);
      assert.equal(registry.get("shared"), shared);
      assert.equal(registry.revision(shared), revision);
    }
    for (const [i, wave] of waves.entries()) {
      const [room, direct] = wave;
      const from = version(), to = from === old ? next : old;
      const peer = waves[i + 1]?.[0];
      await Promise.all(wave.filter(row => i === 0 || row !== room).map(start));
      const candidate = { threadId: "upgrade", generation: to };
      const busy = running("solo");
      const defer = busy && !release.turnResources.claim("device", candidate);
      const blocker = release.turnResources.blocker("device", candidate);
      assert.equal(defer, Boolean(peer));
      const requestedAt = ++sequence;
      const { change } = withRevisionChange(host, revision => switchSharedOnlyWhileBusy(revision, defer));
      await change(to === old ? "rollback" : "activate", key(to));
      const switchedAt = ++sequence;
      changes.push({ wave: i + 1, from, to: version(), requestedAt, switchedAt, pid: process.pid,
        workers: providerWorkers().map(({ pid, refs }) => ({ pid, refs })) });
      if (defer) {
        await start(peer);
        assert(running("solo") && turns.current(direct.threadId) === direct.execution);
        assert.equal(registry.revision(registry.get("solo")), from);
      }
      await finish(direct);
      if (defer) {
        const idle = !running("solo");
        assert(idle && release.turnResources.claim("device", candidate));
        bus.detach("solo");
        await registry.load({ solo: config(to) }, track);
        bus.attach([registry.get("solo")]);
        release.turnResources.release(candidate);
        assert.equal(registry.revision(registry.get("solo")), to);
        assert.equal(turns.current(peer.threadId), peer.execution);
        exclusive.push({ wave: i + 1, busy, idle, holder: blocker.threadId, generation: blocker.generation,
          peer: peer.threadId, peerExecutionId: peer.execution.executionId, appliedAt: ++sequence,
          revision: registry.revision(registry.get("solo")), peerStillRunning: running("shared") && turns.has(peer.threadId) });
      }
      await Promise.all(wave.filter(row => row !== direct).map(finish));
      await Promise.all(disposals);
      const workers = providerWorkers();
      assert.equal(workers.length, 1);
      assert.equal(workers[0].refs, 2);
      changes[i].drainedAt = ++sequence;
      changes[i].remainingRefs = workers[0].refs;
      changes[i].remainingPid = workers[0].pid;
      console.log(JSON.stringify({ change: changes[i], wave: wave.map(({ threadId, execution, first, terminal, release }) =>
        ({ threadId, execution, first, terminal, release })) }));
    }
  } catch (error) {
    console.error(JSON.stringify({ changes, exclusive, rows: [...rows.values()], events: events.events }));
    throw error;
  } finally {
    routine?.close();
    coordinator?.close();
    events.stop();
    bus.detachAll();
    await bus.flush();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await registry.disposeAll();
    await host.close();
  }

  const rounds = [...rows.values()];
  const written = log.join("").trim().split("\n").map(line => JSON.parse(line));
  const residual = { workers: providerWorkers().length, instances: registry.instances().length, streams: held.size,
    owners: release.turnResourceOwners.size, device: Number(!release.turnResources.free("device")),
    usage: settlement.turnUsage.size, context: settlement.turnContext.size,
    capabilities: ownership.activeInternalGenerationByThread.size, direct: ownership.directTurnGenerationByThread.size };
  const defects = { misattribution: 0, duplicateSettlement: 0,
    residualReferences: Object.values(residual).reduce((sum, n) => sum + n, 0), unexpectedInterruption: 0 };
  const outcomes = { plannedSwitch: 0, userStop: 0, executorError: 0 };
  for (const row of rounds) {
    const { threadId, execution, owner, task, terminal, release, run, assignment } = row;
    const seen = events.events.filter(e => e.threadId === threadId);
    const saved = written.filter(e => e.threadId === threadId);
    row.errors = seen.filter(e => e.type === "runtime.error").map(e => e.message);
    row.terminals = seen.filter(e => e.type === "turn.completed").length;
    row.savedTerminals = saved.filter(e => e.type === "turn.completed").length;
    row.savedText = saved.filter(e => e.type === "content.delta").map(e => e.delta).join("");
    row.misrouted = seen.filter(e => e.providerInstanceId !== row.instanceId || e.turnId !== row.turnId ||
      executionKey(e) !== execution.executionId).length;
    if (row.misrouted || owner !== execution || execution.instanceId !== row.instanceId ||
        row.first.executionId !== execution.executionId || terminal.turnId !== row.turnId ||
        execution.generation !== task.generation || execution.threadId !== threadId ||
        row.requests.length !== 1 || row.requests[0] !== row.revision || row.savedText !== row.text ||
        (row.kind === "room" && (row.roomTurnId !== row.turnId || (terminal.ok && row.roomText !== row.text))) ||
        (run && (run.id !== owner.runId || run.threadId !== threadId || (terminal.ok && run.output !== row.text))) ||
        (assignment && (assignment.id !== owner.assignmentId || assignment.threadId !== threadId || assignment.result !== row.text ||
          !assignment.reported || row.reports.length !== 1 || !row.reports[0].includes(assignment.id)))) defects.misattribution++;
    defects.duplicateSettlement += Math.max(0, row.terminals - 1, row.savedTerminals - 1, row.settlements - 1);
    if (!release.binding || !release.session || !release.resource || !release.capability || release.steps || release.unbound !== 1)
      defects.residualReferences++;
    const outcome = terminal.ok ? "plannedSwitch" : terminal.reason === "interrupted" ? "userStop" : "executorError";
    outcomes[outcome]++;
    if (row.cause !== outcome || !row.savedTerminals || !row.settlements ||
        (run && run.status !== row.status) || (assignment && assignment.status !== row.status) ||
        (outcome === "executorError" ? terminal.reason !== "error" || row.errors.length !== 1 ||
          !row.errors[0].includes("matrix failure " + threadId) : row.errors.length !== 0)) defects.unexpectedInterruption++;
  }
  return { seed, perKind, rounds, changes, exclusive, residual,
    summary: { total: rounds.length, switches: changes.length, outcomes, defects } };
}
