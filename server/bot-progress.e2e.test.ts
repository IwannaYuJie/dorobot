// End-to-end verification of read-only live bot progress inspection:
// 1. Live running tool call & completed steps readable without interrupting the target run.
// 2. Chief of Staff can inspect managed bots; non-Chief peers are refused (403) on foreign threads.
// 3. Requesters can inspect their own handed-off assignment progress via id, list, or thread_id.
// 4. Secrets/cookies/tokens are redacted and oversized outputs are truncated.
// 5. After release, the interrupted-free run finishes cleanly and final status/reply are readable.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const TEST_CAPABILITY_KEY = "bot-progress-e2e-capability";

let child: ChildProcess;
let home = "";
let releaseFile = "";
let base = "";
let stderr = "";

const api = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

const mintedToken = async (botId: string, threadId: string): Promise<Record<string, string>> => {
  const minted = await api(
    "POST",
    "/api/testing/internal-capability",
    { botId, threadId, kind: "agents", depth: 0 },
    { "x-openmausbot-test-capability": TEST_CAPABILITY_KEY },
  );
  expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  return { authorization: `Bearer ${minted.body.token}` };
};

const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
const botState = async (botId: string) => (await bots()).find((b) => b.id === botId);

const createBot = async (name: string, opts: { chiefOfStaff?: boolean; section?: string } = {}) => {
  const created = (await api("POST", "/api/bots", {})).body.bot;
  const patched = await api("PATCH", `/api/bots/${created.id}`, {
    name,
    notifications: true,
    ...(opts.chiefOfStaff ? { chiefOfStaff: true } : {}),
    ...(opts.section ? { section: opts.section } : {}),
    modelSelection: { instanceId: "held", model: "claude-sonnet-5" },
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return patched.body.bot;
};

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-bot-progress-"));
  releaseFile = join(home, "release.gate");
  const data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });

  const cliWrapper = join(home, "held-claude.mjs");
  writeFileSync(cliWrapper, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});\n`);
  chmodSync(cliWrapper, 0o755);

  const longPayload = "X".repeat(8_000);
  const toolCalls = JSON.stringify([
    {
      name: "Read",
      input: { path: "config.yaml", note: "Cookie: sid=secret_cookie_value_12345 sk-ant-abcdef1234567890123456" },
      ok: true,
      output: "config loaded",
    },
    {
      name: "Bash",
      input: { command: `curl -H "Authorization: Bearer super_secret_bearer_token_999" https://api.example.com --data ${longPayload}` },
      hold: true,
      output: "done",
    },
  ]);

  writeFileSync(join(data, "config.json"), JSON.stringify({
    features: { smartSetupChoices: false },
    threads: { maxConcurrentPerBot: 3 },
    instances: {
      held: {
        driver: "claudeAgent",
        displayName: "Held Progress Fixture",
        environment: {
          FAKE_CLAUDE_TOOL_CALLS: toolCalls,
          FAKE_CLAUDE_RELEASE: releaseFile,
          FAKE_CLAUDE_TOOL_PROGRESS_MS: "200",
          FAKE_CLAUDE_REPLIES: JSON.stringify([`Deployment finished cleanly. Cookie: session_id=must_be_redacted_8888 ${"Z".repeat(600)}`]),
        },
        config: { cli: cliWrapper },
      },
    },
  }));

  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 45_000);

afterAll(async () => {
  try { writeFileSync(releaseFile, "go"); } catch {}
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
}, 30_000);

describe("bot live progress e2e", () => {
  it("inspects a live running bot read-only without interrupting it, enforces permissions, redacts secrets, and observes completion", async () => {
    const chief = await createBot("ChiefLead", { chiefOfStaff: true, section: "Engineering" });
    const worker = await createBot("DeployWorker", { section: "Engineering" });
    const peer = await createBot("UnrelatedPeer", { section: "Engineering" });

    rmSync(releaseFile, { force: true });

    // Start a real running turn on DeployWorker (held open mid-tool by FAKE_CLAUDE_RELEASE).
    const sent = await api("POST", `/api/bots/${worker.id}/messages`, {
      text: "Run the deployment verification script.",
      threadId: worker.threadId,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);

    const chiefHeaders = await mintedToken(chief.id, chief.threadId);
    const peerHeaders = await mintedToken(peer.id, peer.threadId);

    // Wait until the running Bash tool is active on DeployWorker.
    let liveSnap: any = null;
    await expect.poll(async () => {
      const r = await api("GET", `/api/internal/assignment-status?bot_id=${encodeURIComponent("DeployWorker")}&steps=5`, undefined, chiefHeaders);
      if (r.status !== 200) return null;
      liveSnap = r.body.progress;
      return liveSnap?.currentAction?.name ?? null;
    }, { timeout: 20_000, interval: 150 }).toBe("Bash");

    // 1. Chief sees accurate live progress (running state, current tool, prior completed Read step).
    expect(liveSnap.botId).toBe(worker.id);
    expect(liveSnap.botName).toBe("DeployWorker");
    expect(liveSnap.threadId).toBe(worker.threadId);
    expect(liveSnap.state).toBe("running");
    expect(liveSnap.stepCount).toBeGreaterThanOrEqual(2);
    expect(liveSnap.currentAction.status).toBe("running");
    expect(liveSnap.currentAction.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(liveSnap.recentSteps.some((s: any) => s.name === "Read" && s.status === "ok")).toBe(true);

    // 2. Redaction and truncation checks on live snapshot.
    const serializedLive = JSON.stringify(liveSnap);
    expect(serializedLive).not.toContain("secret_cookie_value_12345");
    expect(serializedLive).not.toContain("sk-ant-abcdef1234567890123456");
    expect(serializedLive).not.toContain("super_secret_bearer_token_999");
    expect(liveSnap.currentAction.summary.length).toBeLessThanOrEqual(140);

    // 3. Also works by thread_id for Chief.
    const byThread = await api("GET", `/api/internal/assignment-status?thread_id=${encodeURIComponent(worker.threadId)}`, undefined, chiefHeaders);
    expect(byThread.status).toBe(200);
    expect(byThread.body.progress.state).toBe("running");
    expect(byThread.body.progress.currentAction.name).toBe("Bash");

    // 4. Non-Chief unrelated peer is strictly refused (403) for both thread_id and bot_id.
    const peerByThread = await api("GET", `/api/internal/assignment-status?thread_id=${encodeURIComponent(worker.threadId)}`, undefined, peerHeaders);
    expect(peerByThread.status).toBe(403);
    expect(JSON.stringify(peerByThread.body)).not.toContain("DeployWorker");

    const peerByBot = await api("GET", `/api/internal/assignment-status?bot_id=${encodeURIComponent(worker.id)}`, undefined, peerHeaders);
    expect(peerByBot.status).toBe(403);

    // 5. Conflicting selectors and wait_ms with thread_id are refused (400).
    const conflict = await api("GET", `/api/internal/assignment-status?thread_id=${worker.threadId}&bot_id=${worker.id}`, undefined, chiefHeaders);
    expect(conflict.status).toBe(400);
    const badWait = await api("GET", `/api/internal/assignment-status?thread_id=${worker.threadId}&wait_ms=1000`, undefined, chiefHeaders);
    expect(badWait.status).toBe(400);

    // 6. Verify DeployWorker was NEVER interrupted by any of the read-only inspections.
    expect((await botState(worker.id))?.busy).toBe(true);

    // 7. Release the gate and confirm the worker completes cleanly with redacted/truncated final reply.
    writeFileSync(releaseFile, "go");
    await expect.poll(async () => Boolean((await botState(worker.id))?.busy), { timeout: 20_000 }).toBe(false);

    const settled = await api("GET", `/api/internal/assignment-status?thread_id=${encodeURIComponent(worker.threadId)}`, undefined, chiefHeaders);
    expect(settled.status).toBe(200);
    expect(settled.body.progress.state).toBe("idle");
    expect(settled.body.progress.currentAction).toBeUndefined();
    expect(settled.body.progress.latestReply).toContain("Deployment finished cleanly.");
    expect(settled.body.progress.latestReply).not.toContain("must_be_redacted_8888");
    expect(settled.body.progress.latestReply.length).toBeLessThanOrEqual(300);
  }, 45_000);

  it("lets a non-Chief requester inspect its own handed-off assignment progress while blocking unrelated peers", async () => {
    const requester = await createBot("TaskRequester", { section: "Engineering" });
    const assignee = await createBot("TaskAssignee", { section: "Engineering" });
    const bystander = await createBot("BystanderBot", { section: "Engineering" });

    rmSync(releaseFile, { force: true });

    // Requester delegates work in a new thread on assignee.
    const dispatchHeaders = await mintedToken(requester.id, requester.threadId);
    const handed = await api("POST", "/api/internal/coordinate-bots", {
      botIds: [assignee.id],
      message: "Run the live progress check.",
      thread: "new",
      title: "Live handoff check",
    }, dispatchHeaders);
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const requestId = handed.body.receipts[0].requestId as string;
    const childThreadId = handed.body.receipts[0].threadId as string;

    // A later turn on requester gets a fresh capability token (not in delegatedThisTurn).
    const laterRequesterHeaders = await mintedToken(requester.id, requester.threadId);
    const bystanderHeaders = await mintedToken(bystander.id, bystander.threadId);

    // Wait for assignee's Bash tool to become active.
    let statusBody: any = null;
    await expect.poll(async () => {
      const r = await api("GET", `/api/internal/assignment-status?id=${encodeURIComponent(requestId)}`, undefined, laterRequesterHeaders);
      if (r.status !== 200) return null;
      statusBody = r.body;
      return statusBody?.progress?.currentAction?.name ?? null;
    }, { timeout: 20_000, interval: 150 }).toBe("Bash");

    expect(statusBody.assignment.status).toBe("running");
    expect(statusBody.progress.threadId).toBe(childThreadId);
    expect(statusBody.progress.currentAction.status).toBe("running");
    expect(statusBody.progress.recentSteps.some((s: any) => s.name === "Read" && s.status === "ok")).toBe(true);

    // Requester's outstanding list includes compact progressBrief.
    const listRes = await api("GET", "/api/internal/assignment-status", undefined, laterRequesterHeaders);
    expect(listRes.status).toBe(200);
    const row = listRes.body.outstanding.find((o: any) => o.id === requestId);
    expect(row?.progressBrief).toContain("Bash");

    // Requester can also query directly by the child thread_id it opened.
    const byChildThread = await api("GET", `/api/internal/assignment-status?thread_id=${encodeURIComponent(childThreadId)}`, undefined, laterRequesterHeaders);
    expect(byChildThread.status).toBe(200);
    expect(byChildThread.body.progress.currentAction.name).toBe("Bash");

    // Unrelated non-Chief bystander is refused on both assignment id and thread_id.
    expect((await api("GET", `/api/internal/assignment-status?id=${encodeURIComponent(requestId)}`, undefined, bystanderHeaders)).status).toBe(403);
    expect((await api("GET", `/api/internal/assignment-status?thread_id=${encodeURIComponent(childThreadId)}`, undefined, bystanderHeaders)).status).toBe(403);

    // Release and confirm completion.
    writeFileSync(releaseFile, "go");
    await expect.poll(async () => {
      const r = await api("GET", `/api/internal/assignment-status?id=${encodeURIComponent(requestId)}`, undefined, laterRequesterHeaders);
      return r.body?.assignment?.status;
    }, { timeout: 20_000 }).toBe("completed");
  }, 45_000);
});
