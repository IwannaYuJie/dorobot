import { describe, expect, it } from "vitest";
import {
  exchangeEnded,
  exchangeLines,
  exchangePhaseElapsedMs,
  exchangesOf,
  exchangeState,
  findJobLineMessage,
  formatCompactElapsed,
  hasJobProjection,
  type JobNodeRead,
  type JobRead,
} from "./bot-exchanges";

const node = (id: string, extra: Partial<JobNodeRead> = {}): JobNodeRead => ({
  id, botId: "maestro", botName: "Maestro", threadId: "chat", status: "running", reply: "required", createdAt: 1_000, ...extra,
});
const job = (nodes: JobNodeRead[], needsInput: string[] = []): JobRead =>
  ({ since: 0, version: "v1", nodes, needsInput: needsInput.map((id) => ({ id })) });

describe("an exchange's state", () => {
  it.each([
    [{ status: "queued" }, false, "asking"],
    [{ status: "running" }, false, "working"],
    [{ status: "waiting" }, false, "waiting"],
    [{ status: "resume" }, false, "working"],
    [{ status: "needs_input" }, false, "needs-you"],
    [{ status: "needs_input", waitReason: "person" }, false, "needs-you"],
    [{ status: "needs_input", waitReason: "requester" }, false, "waiting"],
    [{ status: "needs_input", waitReason: "requester" }, true, "waiting"],
    [{ status: "running" }, true, "needs-you"],
    [{ status: "completed", outcome: "done" }, false, "answered"],
    [{ status: "cancelled", outcome: "stopped" }, false, "stopped"],
    [{ status: "failed", outcome: "expired" }, false, "expired"],
    [{ status: "cancelled", outcome: "expired" }, false, "expired"],
    [{ status: "failed", outcome: "error" }, false, "failed"],
    [{ status: "cancelled" }, false, "failed"],
  ] as const)("%o (asking the person: %s) is %s", (record, needsYou, state) => {
    expect(exchangeState(record, needsYou)).toBe(state);
  });
});

describe("the exchanges in a job", () => {
  const root = node("root");
  it("keeps open and historical hand-offs in older jobs without roots or a thread ID, open ones first", () => {
    const done = node("a", { parentId: "root", botId: "pessoal", botName: "Pessoal", threadId: "work", status: "completed", createdAt: 1_100, finishedAt: 1_900 });
    const deeper = node("b", { parentId: "a", botId: "research", botName: "Research", threadId: "work-2", createdAt: 1_200 });
    expect(exchangesOf(job([root, done, deeper], ["b"]), "A teammate")).toEqual([
      { id: "b", asker: { botId: "pessoal", name: "Pessoal" }, helper: { botId: "research", name: "Research" }, threadId: "work-2",
        state: "needs-you", createdAt: 1_200 },
      { id: "a", asker: { botId: "maestro", name: "Maestro" }, helper: { botId: "pessoal", name: "Pessoal" }, threadId: "work",
        state: "answered", createdAt: 1_100, finishedAt: 1_900 },
    ]);
  });

  it("leave out a bot's thread on itself, room work and the conversation's own turn", () => {
    const own = node("self", { parentId: "root", threadId: "side" });
    const room = node("room", { parentId: "root", botId: "pessoal", groupId: "g1" });
    expect(exchangesOf(job([root, own, room]), "A teammate")).toEqual([]);
  });

  it("uses a scheduled wake-up as the asker even when its own parent is outside this job", () => {
    const wake = node("wake", { parentId: "scheduler", status: "waiting" });
    const task = node("task", { parentId: "wake", botId: "research", botName: "Research", threadId: "work" });
    const entries = exchangesOf({ ...job([task, wake]), roots: ["wake"], threadId: "chat" }, "A teammate");
    expect(entries).toMatchObject([{ id: "task", asker: { botId: "maestro", name: "Maestro" } }]);
  });

  it("excludes every root and same-thread descendant but keeps a hand-off whose parent was omitted", () => {
    const first = node("one", { parentId: "external", threadId: "other-1" });
    const second = node("two", { parentId: "external", threadId: "other-2" });
    const local = node("local", { parentId: "one", botId: "local" });
    const remote = node("remote", { parentId: "unseen", botId: "research", threadId: "work", status: "waiting" });
    const entries = exchangesOf({ ...job([first, second, local, remote]), roots: ["one", "two"], threadId: "chat" }, "A teammate");
    expect(entries).toMatchObject([{ id: "remote", asker: { name: "A teammate" }, state: "waiting" }]);
    expect(entries[0]!.asker.botId).toBeUndefined();
    expect(exchangeEnded(entries[0]!.state)).toBe(false);
  });
});

describe("an exchange's lines in the helper's thread", () => {
  const asked = (id: string, at: number, exchange: string) => ({ id, role: "bot", at, roomRequest: { id: exchange, phase: "request" as const } });
  const said = (id: string, at: number, extra = {}) => ({ id, role: "bot", at, ...extra });
  // A was asked and answered; B, asked 300 ms after A's answer, ran next in the same thread.
  const thread = [said("old", 1_000), asked("a-ask", 2_000, "A"), said("a-reply", 9_700), asked("b-ask", 10_200, "B"), said("b-reply", 15_000)];
  const ids = (lines: ReturnType<typeof exchangeLines>) => lines.kind === "lines" ? [...lines.ids] : lines.kind;

  it("run from the hand-off's own request line to the next turn's start, whatever the clocks say", () => {
    expect(ids(exchangeLines(thread, { id: "A", state: "answered", finishedAt: 9_800 }))).toEqual(["a-ask", "a-reply"]);
    expect(ids(exchangeLines(thread, { id: "B", state: "working" }))).toEqual(["b-ask", "b-reply"]);
  });

  it("are none while the hand-off waits its turn behind another in the same thread", () => {
    const running = thread.slice(0, 3);
    expect(ids(exchangeLines(running, { id: "B", state: "asking" }))).toBe("waiting");
    expect(ids(exchangeLines(running, { id: "B", state: "waiting" }))).toBe("unknown");
    expect(ids(exchangeLines(running, { id: "A", state: "working" }))).toEqual(["a-ask", "a-reply"]);
  });

  it("keep a message handed into the running turn, and stop at one that starts another", () => {
    const steered = { id: "aside", role: "user", at: 3_000, steered: true };
    const person = { id: "person", role: "user", at: 9_900 };
    expect(ids(exchangeLines([...thread.slice(0, 2), steered, said("a-reply", 9_700), person, said("p-reply", 9_950)], { id: "A", state: "working" })))
      .toEqual(["a-ask", "aside", "a-reply"]);
  });

  it("end when the hand-off ended", () => {
    expect(ids(exchangeLines([...thread.slice(0, 3), said("digest", 9_900)], { id: "A", state: "answered", finishedAt: 9_800 }))).toEqual(["a-ask", "a-reply"]);
  });

  it("are not guessed when the request line is not in the thread", () => {
    expect(ids(exchangeLines(thread, { id: "C", state: "answered", finishedAt: 20_000 }))).toBe("unknown");
  });
});

describe("1.0.5 job projection fields", () => {
  it("projects optional brief, timing, wait reason, refs and questionRefs while keeping legacy nodes lean", () => {
    const root = node("root");
    const projected = node("p1", {
      parentId: "root",
      botId: "engineer",
      botName: "Engineer",
      threadId: "work-1",
      status: "running",
      brief: "Audit the backup scripts",
      phaseStartedAt: 5_000,
      elapsedMs: 12_000,
      waitReason: "computer",
      waitDetail: "Waiting for desktop lock",
      requestRef: { threadId: "work-1", id: "p1", phase: "request" },
      resultRef: { threadId: "chat", id: "p1", phase: "result" },
      questionRefs: [{ requestId: "q-1", originThreadId: "work-1", messageId: "m-1" }],
      result: "Backup audit finished",
    });
    const [entry] = exchangesOf(job([root, projected]), "A teammate");
    expect(entry).toMatchObject({
      id: "p1",
      brief: "Audit the backup scripts",
      phaseStartedAt: 5_000,
      elapsedMs: 12_000,
      waitReason: "computer",
      waitDetail: "Waiting for desktop lock",
      requestRef: { threadId: "work-1", id: "p1", phase: "request" },
      resultRef: { threadId: "chat", id: "p1", phase: "result" },
      questionRefs: [{ requestId: "q-1", originThreadId: "work-1", messageId: "m-1" }],
      result: "Backup audit finished",
    });
    expect(hasJobProjection(entry!)).toBe(true);

    const legacy = node("p2", { parentId: "root", botId: "engineer", botName: "Engineer", threadId: "work-2" });
    const [legacyEntry] = exchangesOf(job([root, legacy]), "A teammate");
    expect(hasJobProjection(legacyEntry!)).toBe(false);
  });

  it("computes phase elapsed time for active tasks and total elapsedMs once ended, clamped at zero", () => {
    expect(exchangePhaseElapsedMs({ state: "working", phaseStartedAt: 10_000, elapsedMs: 30_000, createdAt: 1_000 }, 15_400)).toBe(5_400);
    expect(exchangePhaseElapsedMs({ state: "working", phaseStartedAt: 20_000, createdAt: 1_000 }, 15_000)).toBe(0);
    expect(exchangePhaseElapsedMs({ state: "answered", phaseStartedAt: 10_000, elapsedMs: 42_000, createdAt: 1_000, finishedAt: 43_000 }, 99_000)).toBe(42_000);
    expect(formatCompactElapsed(0)).toBe("0s");
    expect(formatCompactElapsed(45_000)).toBe("45s");
    expect(formatCompactElapsed(125_000)).toBe("2m");
    expect(formatCompactElapsed(3_900_000)).toBe("1h5m");
  });

  it("locates a message by roomRequest id and phase", () => {
    const messages = [
      { id: "m1", roomRequest: { id: "h1", phase: "request" as const } },
      { id: "m2", roomRequest: { id: "h1", phase: "result" as const } },
      { id: "m3", roomRequest: { id: "h2", phase: "result" as const } },
    ];
    expect(findJobLineMessage(messages, { threadId: "t1", id: "h1", phase: "request" })?.id).toBe("m1");
    expect(findJobLineMessage(messages, { threadId: "t1", id: "h1", phase: "result" })?.id).toBe("m2");
    expect(findJobLineMessage(messages, { threadId: "t1", id: "missing", phase: "result" })).toBeUndefined();
  });
});
