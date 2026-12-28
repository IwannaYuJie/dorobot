import { resetTestDataDir } from "./testing/cleanup.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { appendMessage, closeMessageDb, deleteThreads, getMessageDb, importThread, insertMessage, setActiveLeaf, updateMessage } from "./message-db.ts";
import { deleteHistoryMessage, patchHistoryMessage } from "./message-mutations.ts";
import { Store } from "./store.ts";
import { THREAD_IDLE_MS } from "./thread-cache.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store message cache", () => {
  let now: number;

  beforeEach(() => {
    resetTestDataDir(DATA_DIR);
    now = Date.UTC(2026, 9, 1, 9);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    closeMessageDb();
    resetTestDataDir(DATA_DIR);
  });

  const later = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };

  const chain = (length: number) => Array.from({ length }, (_, i) => ({
    id: String(i), at: i, parentId: i ? String(i - 1) : null, text: String(i), role: "user" as const, kind: "text" as const,
  }));

  it("reads just the selected question cards in transcript order on a cold cache", () => {
    const store = new Store(selection);
    importThread("t", chain(320), "319");
    const prepare = vi.spyOn(getMessageDb(), "prepare");
    try {
      expect(store.messagesById("t", [])).toEqual([]);
      expect(prepare).not.toHaveBeenCalled();
      expect(store.messagesById("t", ["312", "9", "312", "missing"]).map(m => m.id)).toEqual(["9", "312"]);
      const sql = prepare.mock.calls.find(([query]) => query.includes("json_each"))![0];
      expect(getMessageDb().prepare("EXPLAIN QUERY PLAN " + sql).all('["9"]', "t").map(row => row.detail).join(" ")).toContain("thread_id=? AND id=?");
      expect(prepare.mock.calls.some(([query]) => query.includes("WHERE thread_id = ? ORDER BY rowid"))).toBe(false);
    } finally { prepare.mockRestore(); }
  });

  it("shares a paged dispatch read without truncating branches or changing the selected leaf", async () => {
    const store = new Store(selection), signal = new AbortController().signal;
    importThread("t", chain(512), "21");
    const first = store.prepareDispatch("t", signal);
    expect(first).toBeInstanceOf(Promise);
    await Promise.all([first, store.prepareDispatch("t", signal)]);
    expect(store.messagesFor("t")).toHaveLength(512);
    expect(store.activePath("t").at(-1)?.id).toBe("21");
    expect(store.prepareDispatch("t", signal)).toBeUndefined();
  });

  it("does not publish a partially read transcript on cancellation", async () => {
    const store = new Store(selection), controller = new AbortController();
    importThread("t", chain(300), "299");
    const pending = store.prepareDispatch("t", controller.signal);
    controller.abort();
    await pending;
    const retry = store.prepareDispatch("t", new AbortController().signal);
    expect(retry).toBeInstanceOf(Promise);
    await retry;
    expect(store.messagesFor("t")).toHaveLength(300);
  });

  it("keeps writes made during a cold dispatch read", async () => {
    const store = new Store(selection);
    importThread("t", chain(300), "299");
    const pending = store.prepareDispatch("t", new AbortController().signal);
    store.appendMessage("t", { role: "user", kind: "text", text: "during" });
    await pending;
    expect(store.messagesFor("t").at(-1)?.text).toBe("during");
  });

  it("reuses bounded cold tails for 90 seconds and forgets them after writes and database reopen", () => {
    const store = new Store(selection), rows = chain(8);
    importThread("t", rows.slice(0, 6), "5");
    const tail = () => store.activePathTail("t", 2);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const first = tail();
      expect(first.map(m => m.id)).toEqual(["4", "5"]);
      expect(Object.isFrozen(first[0])).toBe(true);
      first.pop();
      expect(tail()).toHaveLength(2);
      expect(tail()[0]).toBe(first[0]);
      clock.mockReturnValue(90_001);
      expect(tail()[0]).not.toBe(first[0]);
      expect(store.activePathTail("t", 3)).toHaveLength(3);
      updateMessage("t", { ...rows[5]!, text: "edited" });
      expect(tail().at(-1)?.text).toBe("edited");
      insertMessage("t", rows[6]!);
      setActiveLeaf("t", "6");
      expect(tail().at(-1)?.id).toBe("6");
      appendMessage("t", rows[7]!);
      expect(tail().at(-1)?.id).toBe("7");
      const last = tail()[0];
      closeMessageDb();
      expect(tail()[0]).not.toBe(last);
      deleteThreads(["t"]);
      expect(tail()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("invalidates cold tails after external commits and relinked imports", () => {
    const store = new Store(selection), rows = chain(6);
    importThread("t", rows, "5");
    const tail = () => store.activePathTail("t", 3);
    expect(tail().at(-1)?.text).toBe("5");
    const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      other.prepare("UPDATE messages SET json = ? WHERE thread_id = 't' AND id = '5'").run(JSON.stringify({ ...rows[5], text: "outside" }));
    } finally { other.close(); }
    expect(tail().at(-1)?.text).toBe("outside");
    importThread("t", [], "5", [{ id: "5", parentId: "3" }]);
    expect(tail().map(m => m.id)).toEqual(["3", "5"]);
  });

  it("maintains a 512-message path incrementally and rebuilds after edits, relinks, branch changes and deletion", () => {
    const store = new Store(selection);
    const id = store.createTask(store.createBot({ name: "Long" }).id, "Imported", false)!.threadId;
    store.importTranscript(id, chain(512), "511");
    const path = () => store.activePath(id);
    const thread = store.threadState(id);
    const first = path();
    first.length = 0;
    const map = vi.spyOn(thread.messages, "every");
    const added = store.appendMessage(id, { role: "user", kind: "text", text: "append" });
    expect(path()).toHaveLength(513);
    expect(path().at(-1)?.id).toBe(added.id);
    expect(map).not.toHaveBeenCalled();
    map.mockRestore();
    store.patchMessage(id, "5", { text: "patch" });
    expect(path()[5]?.text).toBe("patch");
    patchHistoryMessage(store, getMessageDb(), id, "5", "history");
    expect(path()[5]?.text).toBe("history");
    const inserted = store.insertMessageAfter(id, "5", { role: "bot", kind: "text", text: "insert" });
    expect(path()[6]?.id).toBe(inserted.id);
    const branch = store.branchMessage(id, "5", "sibling")!;
    expect(path().at(-1)?.id).toBe(branch.id);
    store.setActiveLeaf(id, added.id);
    expect(path()).toHaveLength(514);
    deleteHistoryMessage(store, getMessageDb(), id, inserted.id);
    expect(path()[6]?.id).toBe("6");
    expect(path()).toHaveLength(513);
  });

  it("lets an idle conversation go and reloads it unchanged", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Idle" });
    const other = store.createTask(bot.id, "Other", false)!;
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "reply" });
    store.patchMessage(bot.threadId, reply.id, { text: "edited reply" });
    store.branchMessage(bot.threadId, first.id, "second try");
    for (let i = 0; i < 5; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}`, mime: "image/png" });
    const before = store.messagesFor(bot.threadId);
    const snapshot = structuredClone({ messages: before, leaf: store.activeLeaf(bot.threadId), path: store.activePath(bot.threadId) });

    later(THREAD_IDLE_MS + 1);
    store.messagesFor(other.threadId);

    const after = store.messagesFor(bot.threadId);
    expect(after).not.toBe(before);
    expect({ messages: after, leaf: store.activeLeaf(bot.threadId), path: store.activePath(bot.threadId) }).toEqual(snapshot);
  });

  it("keeps a conversation someone used within the idle window", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Recent" });
    const other = store.createTask(bot.id, "Other", false)!;
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hello" });
    const before = store.messagesFor(bot.threadId);

    later(THREAD_IDLE_MS / 2);
    store.messagesFor(bot.threadId);
    later(THREAD_IDLE_MS / 2 + 1);
    store.messagesFor(other.threadId);

    expect(store.messagesFor(bot.threadId)).toBe(before);
  });

  it("keeps a conversation whose turn is still running, however long it is quiet", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Busy" });
    const other = store.createTask(bot.id, "Other", false)!;
    const room = store.createGroup("Room", [bot.id]);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "long job" });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "room job" });
    store.setTaskActivity(bot.id, bot.threadId, "working");
    store.patchGroup(room.id, { busyBotId: bot.id });
    const direct = store.messagesFor(bot.threadId);
    const roomLines = store.messagesFor(room.threadId);

    later(THREAD_IDLE_MS * 3);
    store.messagesFor(other.threadId);

    expect(store.messagesFor(bot.threadId)).toBe(direct);
    expect(store.messagesFor(room.threadId)).toBe(roomLines);
  });

  it("writes that land after a reload are kept", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Writer" });
    const other = store.createTask(bot.id, "Other", false)!;
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "before" });

    later(THREAD_IDLE_MS + 1);
    store.messagesFor(other.threadId);
    const added = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "after" });

    expect(store.messagesFor(bot.threadId).map((message) => message.text)).toEqual(
      new Store(selection).messagesFor(bot.threadId).map((message) => message.text),
    );
    expect(store.activeLeaf(bot.threadId)).toBe(added.id);
  });
});
