import { expect, it, vi } from "vitest";
import type { HandoffView } from "../coordinator.ts";
import { chiefResumeCheck, createChiefNotices } from "./chief-notices.ts";
import type { BotRecord, Message } from "../store.ts";

function fixture(child?: Partial<HandoffView>, parent: Partial<HandoffView> = {}) {
  const nodes = [
    { id: "parent", status: "waiting", botId: "chief", threadId: "main", reply: "resume", ...parent },
    ...(child ? [{ id: "child", botId: "bot", status: "running", parentId: "parent", threadId: "source", level: "full", reply: "resume", ...child }] : []),
  ] as HandoffView[];
  const worker = { id: "bot", name: "Builder", threadId: "source" } as BotRecord;
  const chief = { id: "chief", name: "Lead", chiefOfStaff: true, threadId: "other" } as BotRecord;
  const bots = [worker, chief];
  const lines: Message[] = [];
  const store = {
    bots, bot: (id: string) => bots.find(bot => bot.id === id),
    taskByThread: () => ({ title: "Build" }),
    messagesFor: () => lines,
    appendMessage: (thread: string, line: Message) => { expect(thread).toBe("main"); lines.push(line); },
  };
  const startTurn = vi.fn(async () => {});
  const notices = createChiefNotices({
    resumesChief: chiefResumeCheck({
      node: id => nodes.find(n => n.id === id),
      runningIn: id => nodes.filter(n => n.threadId === id && n.status === "running"),
    }, new Set(["completed", "failed", "cancelled"])),
    store: store as never, notify: vi.fn(), startTurn,
    confirmationThread: () => "main", personalTools: id => id !== "guest",
    privateThread: id => id === "private", confined: id => id === "confined",
    threadBusy: () => false, botAtThreadCapacity: () => false, groupTurnActive: () => false, assignerOf: () => undefined,
  });
  return { ...notices, worker, chief, lines, startTurn };
}

const decisions = [
  ["signin", { signIn: { site: "example.test", reason: "billing", url: "https://example.test/?private" } }, "example.test"],
  ["secret", { secret: { label: "Service key", description: "reports", placeholder: "private" } }, "Service key"],
  ["options", { card: { teamSetupRequest: { deletion: { name: "Old bot" } }, title: "Delete Old bot?" } }, "Delete Old bot?"],
  ["options", { card: { outsideWrite: {}, title: "Save note?" } }, "Save note?"],
  ["options", { card: { lendingLift: {}, title: "Use device?" } }, "Use device?"],
] as const;

it.each(decisions)("links a %s decision once without copying private fields", (kind, payload, label) => {
  const f = fixture();
  const row = { id: "request", kind, ...payload } as unknown as Message;
  f.confirmCard("source", row);
  f.confirmCard("source", row);
  expect(f.lines).toMatchObject([{ threadRef: { botId: "bot", threadId: "source", title: "Build" } }]);
  expect(f.startTurn).toHaveBeenCalledTimes(1);
  expect(f.startTurn).toHaveBeenCalledWith("chief", expect.stringContaining(label), expect.objectContaining({ threadId: "main" }));
  expect(JSON.stringify(f.startTurn.mock.calls)).not.toContain("private");
  expect(row).toEqual({ id: "request", kind, ...payload });
});

it("never forwards a permission, widget, Chief, private or confined conversation", () => {
  const f = fixture();
  f.confirmCard("source", { kind: "options", card: { requestId: "shell", requestType: "permission", tool: "Bash" } } as Message);
  f.confirmCard("source", { kind: "widget" } as Message);
  for (const id of ["main", "guest", "private", "confined"]) f.confirmWithChief(f.worker, id, "id", "Question");
  f.confirmWithChief(f.chief, "other", "id", "Question");
  expect(f.lines).toEqual([]);
  expect(f.startTurn).not.toHaveBeenCalled();
});

it.each(decisions)("keeps only the native notice for resumable cards: %s %j", (kind, payload) => {
  const f = fixture({});
  f.confirmCard("source", { id: "request", kind, ...payload } as unknown as Message);
  const count = "card" in payload && ("outsideWrite" in payload.card || "lendingLift" in payload.card) ? 1 : 0;
  expect(f.lines).toHaveLength(count);
  expect(f.startTurn).toHaveBeenCalledTimes(count);
});

it.each(["full", "ask"] as const)("uses the assignment id for a %s NEEDS INPUT even after the turn stops running", level => {
  const f = fixture({ level, status: "waiting" });
  expect(f.confirmWithChief(f.worker, "source", "id", "Which?", { answers: "child" })).toBeUndefined();
  expect(f.lines).toEqual([]);
  expect(f.startTurn).not.toHaveBeenCalled();
});

it.each([
  ["no assignment", undefined, {}],
  ["no parent", { parentId: undefined }, {}],
  ["missing parent", { parentId: "missing" }, {}],
  ["one way", { reply: "none" }, {}],
  ["non-Chief parent", {}, { botId: "lead", parentId: "root" }],
  ["different destination", {}, { threadId: "other" }],
  ["poll root", {}, { reply: "poll" }],
  ["room", {}, { groupId: "room" }],
  ["ended", {}, { status: "completed" }],
] as const)("still sends both kinds of confirmation for %s", (_, child, parent) => {
  const f = fixture(child, parent);
  f.confirmCard("source", { id: "request", kind: "secret", secret: { label: "Key" } } as Message);
  expect(f.confirmWithChief(f.worker, "source", "id", "Which?", { answers: "child" })?.threadId).toBe("main");
  expect(f.lines).toHaveLength(2);
  expect(f.startTurn).toHaveBeenCalledTimes(2);
});

it("keeps non-Full cards and ordinary questions", () => {
  const f = fixture({ level: "ask" });
  f.confirmCard("source", { id: "request", kind: "signin", signIn: { site: "example.test" } } as Message);
  expect(f.confirmWithChief(f.worker, "source", "id", "Which?")?.threadId).toBe("main");
  expect(f.lines).toHaveLength(2);
  expect(f.startTurn).toHaveBeenCalledTimes(2);
});

it.each([
  ["other bot", { botId: "other" }],
  ["goal step", { goalRunId: "goal" }],
] as const)("keeps the card confirmation for a running %s in the same thread", (_, child) => {
  const f = fixture(child);
  f.confirmCard("source", { id: "request", kind: "secret", secret: { label: "Key" } } as Message);
  expect(f.lines).toHaveLength(1);
  expect(f.startTurn).toHaveBeenCalledTimes(1);
});
