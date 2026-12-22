import { describe, expect, it } from "vitest";

import { buildBotProgressSnapshot, clampProgressSteps, sanitizeProgressText } from "./bot-progress.ts";
import { EventBus } from "./harness/bus.ts";
import { LiveSteps } from "./harness/live-steps.ts";
import { commandSummary, toolDetailPreview } from "./tool-summary.ts";
import type { Message } from "./store.ts";

function msg(over: Partial<Message> & { id: string; at: number }): Message {
  return {
    role: "bot",
    kind: "activity",
    ...over,
  };
}

describe("bot-progress", () => {
  it("extracts current running action, live tail, elapsed time, and recent steps for a running thread", () => {
    const t0 = 1_700_000_000_000;
    const snap = buildBotProgressSnapshot({
      botId: "bot-ops",
      botName: "Ops",
      threadId: "th-1",
      title: "Deploy check",
      state: "running",
      turnStartedAt: t0,
      liveTurnId: "turn-2",
      now: t0 + 18_000,
      messages: [
        msg({ id: "u1", role: "user", kind: "text", text: "Check deployment", at: t0 - 1_000 }),
        msg({ id: "m1", at: t0 + 1_000, turnId: "turn-2", tool: { name: "Read", ok: true, itemId: "i1", summary: "package.json" } }),
        msg({ id: "m2", at: t0 + 5_000, turnId: "turn-2", tool: { name: "Bash", itemId: "i2", input: JSON.stringify({ command: "pnpm test" }) } }),
        msg({ id: "m3", role: "bot", kind: "text", text: "Running the verification suite now.", at: t0 + 6_000, turnId: "turn-2" }),
      ],
      liveSteps: [
        {
          itemId: "i2",
          turnId: "turn-2",
          activity: "command",
          target: "pnpm test",
          detail: "pnpm test --run",
          startedAt: t0 + 5_000,
          quiet: { kind: "output", at: t0 + 16_000 },
          tail: ["✓ unit tests passed", "Running integration tests..."],
        },
      ],
    });

    expect(snap.state).toBe("running");
    expect(snap.turnCount).toBe(1);
    expect(snap.stepCount).toBe(2);
    expect(snap.elapsedMs).toBe(18_000);
    expect(snap.currentAction).toMatchObject({
      name: "Bash",
      status: "running",
      elapsedMs: 13_000,
      quiet: "output",
      tail: ["✓ unit tests passed", "Running integration tests..."],
    });
    expect(snap.recentSteps).toHaveLength(2);
    expect(snap.latestReply).toBe("Running the verification suite now.");
    expect(snap.briefLine).toContain("Bash");
  });

  it("does not leak previous turn steps when a fresh turn starts without a new user message", () => {
    const t0 = 1_700_000_000_000;
    const snap = buildBotProgressSnapshot({
      botId: "bot-ops",
      botName: "Ops",
      threadId: "th-2",
      title: "Retry job",
      state: "running",
      turnStartedAt: t0 + 60_000,
      liveTurnId: "turn-new",
      now: t0 + 63_000,
      messages: [
        msg({ id: "u1", role: "user", kind: "text", text: "Run job", at: t0 }),
        msg({ id: "old1", at: t0 + 5_000, turnId: "turn-old", tool: { name: "Bash", ok: true, itemId: "old-i1", summary: "old step" } }),
      ],
      liveSteps: [],
    });

    expect(snap.stepCount).toBe(0);
    expect(snap.recentSteps).toEqual([]);
    expect(snap.currentAction).toBeUndefined();
    expect(snap.elapsedMs).toBe(3_000);
  });

  it("includes live tool steps that arrived before an activity row was persisted", () => {
    const t0 = 1_700_000_000_000;
    const snap = buildBotProgressSnapshot({
      botId: "bot-dev",
      botName: "Dev",
      threadId: "th-3",
      title: "Build",
      state: "running",
      turnStartedAt: t0,
      now: t0 + 4_000,
      messages: [],
      liveSteps: [{ itemId: "live-only", activity: "write", tool: "Write", target: "app.ts", startedAt: t0 + 1_000 }],
    });

    expect(snap.stepCount).toBe(1);
    expect(snap.currentAction).toMatchObject({ name: "Write", summary: "app.ts", status: "running", elapsedMs: 3_000 });
  });

  it("clamps requested step counts between 1 and 20 with default 8", () => {
    expect(clampProgressSteps(undefined)).toBe(8);
    expect(clampProgressSteps("abc")).toBe(8);
    expect(clampProgressSteps(0)).toBe(1);
    expect(clampProgressSteps(50)).toBe(20);
    expect(clampProgressSteps(5)).toBe(5);

    const t0 = 1_700_000_000_000;
    const messages = Array.from({ length: 15 }, (_, idx) =>
      msg({ id: `m${idx}`, at: t0 + idx * 1000, tool: { name: `Tool${idx}`, ok: true, itemId: `i${idx}` } }),
    );
    const snap = buildBotProgressSnapshot({
      botId: "b",
      botName: "B",
      threadId: "t",
      title: "Many steps",
      state: "idle",
      messages,
      liveSteps: [],
      stepsLimit: 3,
      now: t0 + 20_000,
    });
    expect(snap.stepCount).toBe(15);
    expect(snap.recentSteps.map((s) => s.name)).toEqual(["Tool12", "Tool13", "Tool14"]);
  });

  it("reports settled and errored threads without falsely marking stale steps as running", () => {
    const t0 = 1_700_000_000_000;
    const snap = buildBotProgressSnapshot({
      botId: "bot-be",
      botName: "Backend",
      threadId: "th-err",
      title: "Migration",
      state: "idle",
      assignmentId: "asg-1",
      assignmentStatus: "failed",
      assignmentStartedAt: t0,
      assignmentFinishedAt: t0 + 9_000,
      now: t0 + 30_000,
      messages: [
        msg({ id: "u1", role: "user", kind: "text", text: "Run check", at: t0 }),
        msg({ id: "m1", at: t0 + 2_000, tool: { name: "Bash", itemId: "stale-1" } }),
        msg({ id: "m2", at: t0 + 8_000, tool: { name: "Bash", ok: false, terminal: true, output: "line1\nError: ECONNREFUSED 127.0.0.1:5432" } }),
      ],
      liveSteps: [],
    });

    expect(snap.state).toBe("errored");
    expect(snap.elapsedMs).toBe(9_000);
    expect(snap.currentAction).toBeUndefined();
    expect(snap.recentSteps[0]?.status).toBe("ok");
    expect(snap.latestError).toContain("ECONNREFUSED");
  });

  it("surfaces unanswered option cards as waiting reason", () => {
    const t0 = 1_700_000_000_000;
    const snap = buildBotProgressSnapshot({
      botId: "bot-a",
      botName: "Alpha",
      threadId: "th-wait",
      title: "Need approval",
      state: "waiting",
      now: t0 + 5_000,
      messages: [
        msg({
          id: "c1",
          kind: "options",
          at: t0 + 1_000,
          card: { title: "Approval needed", subtitle: "Allow deploying to staging?", options: ["Allow", "Deny"], requestType: "permission" },
        }),
      ],
      liveSteps: [],
    });

    expect(snap.state).toBe("waiting");
    expect(snap.waitingReason).toContain("Allow deploying to staging?");
    expect(snap.currentAction).toMatchObject({ type: "card", status: "waiting" });
  });

  it("redacts API keys, bearer/basic auth, cookies, session tokens, passwords, and env exports", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.sig1234567890",
      "Cookie: sid=super_secret_cookie_value; theme=dark",
      "Set-Cookie: session_id=abc987654321; HttpOnly",
      "password=MySecretPassword99 sk-ant-1234567890abcdef123456 ghp_1234567890abcdefghij123456",
      "https://alice:topsecret@example.com/api",
      "export DATABASE_PASSWORD=hunter2",
    ].join("\n");

    const cleaned = sanitizeProgressText(raw, 2000, { singleLine: false });
    expect(cleaned).not.toContain("eyJhbGciOi");
    expect(cleaned).not.toContain("super_secret_cookie_value");
    expect(cleaned).not.toContain("abc987654321");
    expect(cleaned).not.toContain("MySecretPassword99");
    expect(cleaned).not.toContain("sk-ant-1234567890");
    expect(cleaned).not.toContain("ghp_1234567890");
    expect(cleaned).not.toContain("topsecret");
    expect(cleaned).not.toContain("hunter2");
    expect(cleaned).toContain("«redacted");
  });

  it("strictly truncates oversized tool inputs, replies, errors, and tails", () => {
    const t0 = 1_700_000_000_000;
    const huge = "A".repeat(50_000);
    const snap = buildBotProgressSnapshot({
      botId: "b",
      botName: "B",
      threadId: "t-big",
      title: "Huge output",
      state: "running",
      now: t0 + 2_000,
      messages: [
        msg({ id: "m1", at: t0, tool: { name: "Bash", itemId: "i1", input: JSON.stringify({ command: huge }) } }),
        msg({ id: "m2", at: t0 + 500, tool: { name: "Fetch", ok: false, itemId: "i2", output: huge } }),
        msg({ id: "m3", role: "bot", kind: "text", at: t0 + 1_000, text: huge }),
      ],
      liveSteps: [{ itemId: "i1", activity: "command", target: huge, startedAt: t0, tail: [huge, huge, huge] }],
    });

    expect(snap.currentAction?.summary?.length).toBeLessThanOrEqual(140);
    expect(snap.currentAction?.tail?.length).toBeLessThanOrEqual(2);
    for (const line of snap.currentAction?.tail ?? []) expect(line.length).toBeLessThanOrEqual(140);
    expect(snap.latestError?.length).toBeLessThanOrEqual(240);
    expect(snap.latestReply?.length).toBeLessThanOrEqual(300);
  });

  it("LiveSteps.snapshot and EventBus.liveSteps are purely read-only and reflect real-time output", () => {
    let now = 1_700_000_000_000;
    const steps = new LiveSteps({ offer: () => {}, enginePid: () => undefined, now: () => now });
    steps.observe({
      eventId: "e1", provider: "claudeAgent", providerInstanceId: "claude-1", threadId: "th-live",
      createdAt: new Date(now).toISOString(), turnId: "turn-1", type: "item.started", itemType: "tool",
      itemId: "cmd-1", title: "Bash", summary: commandSummary({ command: "node build.js" }), input: toolDetailPreview({ command: "node build.js" }),
    }, false);
    now += 2_000;
    steps.output({
      eventId: "e2", provider: "claudeAgent", providerInstanceId: "claude-1", threadId: "th-live",
      createdAt: new Date(now).toISOString(), turnId: "turn-1", type: "item.output", itemType: "tool", itemId: "cmd-1",
      text: "step 1\nstep 2 Cookie: secret_tok_999\n",
    });

    const first = steps.snapshot("th-live");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ itemId: "cmd-1", activity: "command", target: "build.js" });
    expect(first[0]?.tail?.join(" ")).toContain("step 2");
    // Mutating the returned snapshot must not mutate internal LiveSteps state.
    first[0]!.tail = ["MUTATED"];
    const second = steps.snapshot("th-live");
    expect(second[0]?.tail).not.toEqual(["MUTATED"]);

    steps.observe({
      eventId: "e3", provider: "claudeAgent", providerInstanceId: "claude-1", threadId: "th-live",
      createdAt: new Date(now).toISOString(), turnId: "turn-1", type: "item.completed", itemType: "tool",
      itemId: "cmd-1", ok: true,
    }, false);
    expect(steps.snapshot("th-live")).toEqual([]);
    steps.stop();

    const bus = new EventBus(async () => {});
    bus.publish({
      eventId: "b1", provider: "claudeAgent", providerInstanceId: "claude-1", threadId: "th-bus",
      createdAt: new Date(now).toISOString(), turnId: "turn-9", type: "item.started", itemType: "tool",
      itemId: "cmd-9", title: "Bash", summary: commandSummary({ command: "pnpm build" }), input: toolDetailPreview({ command: "pnpm build" }),
    });
    expect(bus.liveSteps("th-bus")).toHaveLength(1);
    bus.publish({
      eventId: "b2", provider: "claudeAgent", providerInstanceId: "claude-1", threadId: "th-bus",
      createdAt: new Date(now).toISOString(), turnId: "turn-9", type: "turn.completed", ok: true,
    });
    expect(bus.liveSteps("th-bus")).toEqual([]);
  });
});
