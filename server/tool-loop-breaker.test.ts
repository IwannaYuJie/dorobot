import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ACP_HARD_REPEAT_LIMIT,
  AcpTurnLoopGuard,
  MCP_SOFT_REPEAT_LIMIT,
  McpRepeatGuard,
  isWhitelistedPollingTool,
} from "./tool-loop-breaker.ts";
import { createAcpDriver, type AcpSupport } from "./drivers/acp/core.ts";
import { recordEvents } from "./testing/events.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE = join(HERE, "mcp-gate.ts");

const REPEAT_UPSTREAM = `
const { createInterface } = require("node:readline");
let seq = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {};
    const text = args.dynamic ? "dynamic-" + (++seq) : "same-result:" + JSON.stringify(args);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
`;

const LOOP_ACP_SCRIPT = `
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
const mode = process.env.LOOP_MODE || "repeat12";
let sessionId = "sess-loop-1";
let cancelled = false;
let pendingPromptId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  }
  if (msg.method === "session/cancel") {
    cancelled = true;
    writeFileSync(process.env.CANCEL_MARKER, "cancelled");
    if (pendingPromptId !== null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    const count = mode === "whitelist" ? 15 : 14;
    const toolTitle = mode === "whitelist" ? "agent_browser_snapshot" : "run_command";
    let i = 0;
    const step = () => {
      if (cancelled || pendingPromptId === null) return;
      if (i >= count) {
        const id = pendingPromptId;
        pendingPromptId = null;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished all calls" } } } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      i += 1;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-" + i,
            title: toolTitle,
            status: "completed",
            rawInput: { command: "echo stuck", step: "same" },
          },
        },
      });
      setTimeout(step, 5);
    };
    setTimeout(step, 5);
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

describe("tool-loop-breaker unit logic", () => {
  it("whitelists polling, wait, status, and snapshot tools while keeping action tools guarded", () => {
    for (const allowed of [
      "assignment_status",
      "mcp__agents__assignment_status",
      "agent_browser_snapshot",
      "browser:agent_browser_wait_for_selector",
      "wait_until",
      "list_waits",
      "tavily_pool_status",
      "qq_message_status",
      "check_deploy_status",
    ]) {
      expect(isWhitelistedPollingTool(allowed), allowed).toBe(true);
    }
    expect(isWhitelistedPollingTool("manage_task", { Action: "status", TaskId: "t1" })).toBe(true);
    expect(isWhitelistedPollingTool("manage_task", { Action: "list" })).toBe(true);
    expect(isWhitelistedPollingTool("manage_task", { Action: "kill", TaskId: "t1" })).toBe(false);

    for (const guarded of ["run_command", "bash", "view_file", "tavily_search", "search_web", "generate_image", "write_file"]) {
      expect(isWhitelistedPollingTool(guarded), guarded).toBe(false);
    }
  });

  it("Layer 1 (McpRepeatGuard): different args never trigger; 3 identical calls soft-reject; different result resets", () => {
    const guard = new McpRepeatGuard(MCP_SOFT_REPEAT_LIMIT);
    expect(guard.record("tavily_search", { query: "a" }, { ok: true }).softReject).toBe(false);
    expect(guard.record("tavily_search", { query: "b" }, { ok: true }).softReject).toBe(false);
    expect(guard.record("tavily_search", { query: "c" }, { ok: true }).softReject).toBe(false);

    // Same tool + same args (key order independent) + same result
    expect(guard.record("tavily_search", { query: "same", depth: "basic" }, { items: [1] }).softReject).toBe(false);
    expect(guard.record("tavily_search", { depth: "basic", query: "same" }, { items: [1] }).softReject).toBe(false);
    const third = guard.record("tavily_search", { query: "same", depth: "basic" }, { items: [1] });
    expect(third.softReject).toBe(true);
    expect(third.streak).toBe(3);
    expect(third.message).toContain("检测到连续重复调用");

    // Different result resets streak cleanly
    const recovered = guard.record("tavily_search", { query: "same", depth: "basic" }, { items: [2] });
    expect(recovered.softReject).toBe(false);
    expect(recovered.streak).toBe(1);
  });

  it("Layer 1 & 2 never trigger on whitelisted polling/snapshot tools", () => {
    const mcp = new McpRepeatGuard(3);
    const acp = new AcpTurnLoopGuard(12);
    for (let i = 0; i < 20; i++) {
      expect(mcp.record("assignment_status", { id: "a1" }, { status: "running" }).softReject).toBe(false);
      expect(acp.record("agent_browser_snapshot", { selector: "body" }).cancel).toBe(false);
    }
  });

  it("Layer 2 (AcpTurnLoopGuard): 11 identical calls pass, 12th triggers cancel once", () => {
    const guard = new AcpTurnLoopGuard(ACP_HARD_REPEAT_LIMIT);
    for (let i = 1; i < 12; i++) {
      expect(guard.record("run_command", { command: "ls /missing" }).cancel).toBe(false);
    }
    const twelfth = guard.record("run_command", { command: "ls /missing" });
    expect(twelfth.cancel).toBe(true);
    expect(twelfth.streak).toBe(12);
    expect(twelfth.message).toContain("12");
    expect(twelfth.message).toContain("session/cancel");
    // Does not double-cancel on subsequent events
    expect(guard.record("run_command", { command: "ls /missing" }).cancel).toBe(false);
  });
});

describe("Layer 1 integration via mcp-gate subprocess", () => {
  let scratch: string;
  let gate: ChildProcessWithoutNullStreams | undefined;
  let lines: string[];
  let waiting: Array<(line: string) => void>;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-loop-gate-"));
    lines = [];
    waiting = [];
  });

  afterEach(async () => {
    if (gate && gate.exitCode === null) {
      gate.kill();
      await new Promise((r) => gate!.once("exit", r));
    }
    gate = undefined;
    removeTempDir(scratch);
  });

  function startGate() {
    const upstreamPath = join(scratch, "upstream.cjs");
    writeFileSync(upstreamPath, REPEAT_UPSTREAM);
    gate = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", GATE], {
      env: {
        ...process.env,
        OMB_GATE_NAME: "demo",
        OMB_GATE_SPILL_DIR: join(scratch, "spill"),
        OMB_GATE_UPSTREAM: JSON.stringify({
          command: process.execPath,
          args: [upstreamPath],
          env: {},
        }),
        OMB_GATE_BUDGET: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    createInterface({ input: gate.stdout }).on("line", (line) => {
      const next = waiting.shift();
      if (next) next(line);
      else lines.push(line);
    });
  }

  function call(id: number, name: string, args: Record<string, unknown>): Promise<any> {
    gate!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    return new Promise((resolve) => {
      const immediate = lines.shift();
      if (immediate !== undefined) resolve(JSON.parse(immediate));
      else waiting.push((line) => resolve(JSON.parse(line)));
    });
  }

  it("soft-rejects on 3rd identical non-whitelisted call, allows different args, and whitelists polling tools", async () => {
    startGate();

    // Whitelisted polling tool: 4 identical calls all succeed
    for (let i = 1; i <= 4; i++) {
      const res = await call(i, "assignment_status", { id: "job-1" });
      expect(res.result.isError).toBeUndefined();
    }

    // Different args: never soft-rejected
    for (let i = 10; i <= 13; i++) {
      const res = await call(i, "tavily_search", { query: `q-${i}` });
      expect(res.result.isError).toBeUndefined();
    }

    // Identical tool + args + result: 1st & 2nd pass, 3rd returns soft error
    const r1 = await call(21, "tavily_search", { query: "stuck" });
    const r2 = await call(22, "tavily_search", { query: "stuck" });
    const r3 = await call(23, "tavily_search", { query: "stuck" });
    expect(r1.result.isError).toBeUndefined();
    expect(r2.result.isError).toBeUndefined();
    expect(r3.result.isError).toBe(true);
    expect(r3.result.content[0].text).toContain("检测到连续重复调用");
    expect(r3.result.content[0].text).toContain("请更换思路或调整参数");
  });
});

describe("Layer 2 integration via ACP driver", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-loop-acp-"));
  });

  afterEach(() => {
    removeTempDir(scratch);
  });

  async function runLoopScenario(mode: "repeat12" | "whitelist") {
    const cliPath = join(scratch, "fake-loop-acp.cjs");
    const cancelMarker = join(scratch, "cancelled.txt");
    writeFileSync(cliPath, LOOP_ACP_SCRIPT);

    const support: AcpSupport = {
      driverKind: "loopTest",
      displayName: "Loop Test",
      models: { default: "m1", options: [{ id: "m1", label: "M1" }] },
      defaultCli: process.execPath,
      nativeSource: "test.loop",
      loginNote: "none",
      spawnArgs: () => [cliPath],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      transformEnv: (env) => {
        env.LOOP_MODE = mode;
        env.CANCEL_MARKER = cancelMarker;
      },
    };
    const driver = createAcpDriver(support);
    const instance = await driver.create({
      instanceId: "inst-loop",
      displayName: "Loop Test",
      environment: {},
      enabled: true,
      config: { ...driver.defaultConfig(), cli: process.execPath },
    });
    const rec = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({
        threadId: `th-${mode}`,
        botId: "bot-loop",
        cwd: scratch,
        text: "run test",
        model: "m1",
      });
      await rec.until((e) => e.type === "turn.completed", 5_000);
      return { events: rec.events, cancelMarker };
    } finally {
      rec.stop();
      await instance.dispose();
    }
  }

  it("sends session/cancel and emits clear runtime.error on 12 consecutive identical non-whitelisted tool calls", async () => {
    const { events, cancelMarker } = await runLoopScenario("repeat12");
    expect(existsSync(cancelMarker)).toBe(true);
    const err = events.find((e) => e.type === "runtime.error" && String((e as any).message ?? "").includes("12"));
    expect(err).toBeDefined();
    expect(String((err as any).message)).toContain("session/cancel");
    const done = events.find((e) => e.type === "turn.completed") as any;
    expect(done?.stopReason).toBe("cancelled");
  });

  it("allows 15 consecutive identical whitelisted snapshot calls without cancelling", async () => {
    const { events, cancelMarker } = await runLoopScenario("whitelist");
    expect(existsSync(cancelMarker)).toBe(false);
    const err = events.find((e) => e.type === "runtime.error");
    expect(err).toBeUndefined();
    const done = events.find((e) => e.type === "turn.completed") as any;
    expect(done?.ok).toBe(true);
    expect(done?.stopReason).toBeNull();
    expect(events.filter((e) => e.type === "item.started" && (e as any).itemType === "tool")).toHaveLength(15);
  });
});
