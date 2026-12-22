import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store, type Message } from "./store.ts";
import { fallbackSurvivingAncestor, isMessageCoveredByCompaction } from "./message-mutations.ts";
import type { TurnDigest } from "../shared/digest.ts";
import { patchHistoryMessage, deleteHistoryMessage, updateDigestReply } from "./message-mutations.ts";
import { renderDigest } from "./digest.ts";
import { createMessageMutationRoutes } from "./routes/message-mutations.ts";
import { PASS, type RouteContext } from "./routes/table.ts";
import { ensureSearchIndex, cjkSearchText, ftsPhrase } from "./cjk-search.ts";

const TEST_DIR = join(tmpdir(), `omb-mutations-test-${Date.now()}`);

function createTestDb(): DatabaseSync {
  mkdirSync(TEST_DIR, { recursive: true });
  const db = new DatabaseSync(join(TEST_DIR, "messages.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      search_text TEXT,
      PRIMARY KEY (thread_id, id)
    );
    CREATE TABLE IF NOT EXISTS thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
  `);
  ensureSearchIndex(db, {
    table: "messages",
    fts: "messages_fts",
    view: "messages_search",
    triggerPrefix: "messages_fts",
  });
  return db;
}

function insertDbMessage(db: DatabaseSync, threadId: string, m: Message) {
  const searchText = cjkSearchText(m.text);
  db.prepare(`
    INSERT INTO messages (thread_id, id, role, kind, at, text, json, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    threadId,
    m.id,
    m.role,
    m.kind,
    m.at,
    m.text ?? null,
    JSON.stringify(m),
    searchText,
  );
}

describe("message-mutations core", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("updates digest reply excerpt when user message is edited", () => {
    const digest: TurnDigest = {
      turnId: "turn-1",
      botId: "bot-1",
      threadId: "thread-1",
      at: 1000,
      durationMs: 500,
      tools: [],
      memory: [],
      hookCoverage: "none",
      reply: "Hello world this is the old excerpt",
    };
    const updated = updateDigestReply(digest, "old excerpt", "new excerpt");
    expect(updated.reply).toBe("new excerpt");

    const cleared = updateDigestReply(digest, "old excerpt", "");
    expect(cleared.reply).toBe("");
  });

  it("patches history message in-place and preserves message tree topology", () => {
    const threadId = "thread-1";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Original user text", at: 1000, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "Bot reply 1", at: 2000, parentId: "m1" };
    insertDbMessage(db, threadId, m1);
    insertDbMessage(db, threadId, m2);

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          messages: [m1, m2],
          tasks: [
            {
              botId: "bot-1",
              threadId,
              title: "Test Task",
              createdAt: 1000,
              resumeCursors: { step: 1 },
            },
          ],
        } as any,
      ],
      groups: [],
    } as any;

    const result = patchHistoryMessage(store, db, threadId, "m1", "Updated user text");
    expect(result).not.toBeNull();
    expect(result?.message.text).toBe("Updated user text");
    expect(result?.message.editedAt).toBeDefined();

    // Check in-memory store
    const threadMessages = (store.bots[0] as any).messages;
    expect(threadMessages[0].text).toBe("Updated user text");
    expect(threadMessages[0].editedAt).toBeDefined();

    // Check task marked rewound and cursors cleared
    const task = (store.bots[0] as any).tasks[0];
    expect(task.rewound).toBe(true);
    expect(task.resumeCursors).toEqual({});
    expect(task.lastInstanceId).toBeUndefined();
    expect(task.handedMessages).toBeUndefined();

    // Check SQLite row updated
    const row = db.prepare("SELECT text, json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, "m1") as any;
    expect(row.text).toBe("Updated user text");
    const jsonParsed = JSON.parse(row.json);
    expect(jsonParsed.text).toBe("Updated user text");
    expect(jsonParsed.editedAt).toBeDefined();
  });

  it("syncs bot reply edit to associated digest reply, digest text, and CJK FTS index", () => {
    const threadId = "thread-bot-digest";
    const userPrompt: Message = { id: "p1", role: "user", kind: "text", text: "请问运维系统怎么部署？", at: 1000, parentId: null };
    const botMsg: Message = {
      id: "bot-msg-1",
      role: "bot",
      kind: "text",
      text: "原先的回答是先安装依赖包。然后再启动集群监控服务。secret=supersecrettoken123",
      at: 2000,
      parentId: "p1",
      turnId: "turn-bot-1",
    };
    const initialDigest: TurnDigest = {
      turnId: "turn-bot-1",
      botId: "bot-1",
      threadId,
      at: 2001,
      durationMs: 400,
      tools: [],
      memory: [],
      hookCoverage: "none",
      reply: "原先的回答是先安装依赖包。",
    };
    const digestMsg: Message = {
      id: "d1",
      role: "bot",
      kind: "digest",
      text: renderDigest(initialDigest),
      at: 2002,
      parentId: "bot-msg-1",
      turnId: "turn-bot-1",
      digest: initialDigest,
    };

    insertDbMessage(db, threadId, userPrompt);
    insertDbMessage(db, threadId, botMsg);
    insertDbMessage(db, threadId, digestMsg);

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          messages: [userPrompt, botMsg, digestMsg],
          tasks: [{ botId: "bot-1", threadId, createdAt: 1000, handedMessages: { test: "val" } }],
        } as any,
      ],
      groups: [],
    } as any;

    // Verify initial CJK search on digest
    const initialHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("依赖包"), threadId) as any[];
    expect(initialHits.some((h) => h.id === "d1")).toBe(true);

    // Edit bot message
    const patchResult = patchHistoryMessage(
      store,
      db,
      threadId,
      "bot-msg-1",
      "修改后的部署流程是先执行容器编排脚本。之后进行自动化回滚测试。secret=topsecretkey456",
    );
    expect(patchResult).not.toBeNull();
    expect(patchResult?.updatedDigests).toHaveLength(1);

    const updatedDigest = patchResult!.updatedDigests[0];
    expect(updatedDigest.id).toBe("d1");
    // Verify first sentence scrubbed (secrets redacted)
    expect(updatedDigest.digest?.reply).toBe("修改后的部署流程是先执行容器编排脚本。");
    expect(updatedDigest.text).toContain("reply: 修改后的部署流程是先执行容器编排脚本。");

    // Verify store in-memory messages
    const inMemDigest = (store.bots[0] as any).messages.find((m: Message) => m.id === "d1");
    expect(inMemDigest.digest?.reply).toBe("修改后的部署流程是先执行容器编排脚本。");
    expect(inMemDigest.text).toContain("reply: 修改后的部署流程是先执行容器编排脚本。");

    // Verify task handedMessages cleared
    const task = (store.bots[0] as any).tasks[0];
    expect(task.handedMessages).toBeUndefined();

    // Verify SQLite row updated
    const dRow = db.prepare("SELECT text, json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, "d1") as any;
    expect(dRow.text).toContain("reply: 修改后的部署流程是先执行容器编排脚本。");
    const parsedJson = JSON.parse(dRow.json);
    expect(parsedJson.digest.reply).toBe("修改后的部署流程是先执行容器编排脚本。");

    // Verify CJK FTS5 index on digest updated
    const oldHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("依赖包"), threadId) as any[];
    expect(oldHits.some((h) => h.id === "d1")).toBe(false);

    const newHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("容器编排"), threadId) as any[];
    expect(newHits.some((h) => h.id === "d1")).toBe(true);
  });

  it("updates Chinese CJK FTS5 full-text index when message is edited", () => {
    const threadId = "thread-cjk";
    const m1: Message = {
      id: "m1",
      role: "user",
      kind: "text",
      text: "今天天气真好，去公园散步感受春天的气息",
      at: 1000,
      parentId: null,
    };
    insertDbMessage(db, threadId, m1);

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          messages: [m1],
          tasks: [{ botId: "bot-1", threadId, createdAt: 1000 }],
        } as any,
      ],
      groups: [],
    } as any;

    // Search for original Chinese word "公园" -> hit
    const initialHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("公园"), threadId) as any[];
    expect(initialHits.length).toBe(1);
    expect(initialHits[0].id).toBe("m1");

    // Edit message with new Chinese content
    const patchResult = patchHistoryMessage(store, db, threadId, "m1", "明天准备出差去北京开会研讨运维系统架构");
    expect(patchResult).not.toBeNull();

    // Search for old word "公园" -> NOT hit
    const oldHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("公园"), threadId) as any[];
    expect(oldHits.length).toBe(0);

    // Search for new word "北京" -> HIT
    const newHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("北京"), threadId) as any[];
    expect(newHits.length).toBe(1);
    expect(newHits[0].id).toBe("m1");

    // Search for new word "架构" -> HIT
    const archHits = db.prepare(
      "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.thread_id = ?",
    ).all(ftsPhrase("架构"), threadId) as any[];
    expect(archHits.length).toBe(1);
    expect(archHits[0].id).toBe("m1");
  });

  it("deletes single message, relinks children C.parentId = P, and recalculates leaf", () => {
    const threadId = "thread-del";
    const p: Message = { id: "p", role: "user", kind: "text", text: "Root prompt", at: 1000, parentId: null };
    const target: Message = { id: "target", role: "bot", kind: "text", text: "Bot answer to be deleted", at: 2000, parentId: "p", turnId: "turn-del" };
    const c1: Message = { id: "c1", role: "user", kind: "text", text: "Child 1", at: 3000, parentId: "target" };
    const c2: Message = { id: "c2", role: "user", kind: "text", text: "Child 2", at: 3500, parentId: "target" };
    const digest: Message = { id: "digest-1", role: "bot", kind: "digest", text: "Digest note", at: 2001, turnId: "turn-del", digest: { turnId: "turn-del" } as any };

    insertDbMessage(db, threadId, p);
    insertDbMessage(db, threadId, target);
    insertDbMessage(db, threadId, c1);
    insertDbMessage(db, threadId, c2);
    insertDbMessage(db, threadId, digest);

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          name: "TestBot",
          threadId,
          activeLeafId: "c2",
          pinnedMessageId: "target",
          messages: [p, target, digest, c1, c2],
          tasks: [
            {
              botId: "bot-1",
              threadId,
              title: "Delete Test",
              createdAt: 1000,
              pinnedMessageId: "target",
              lastReadMessageId: "target",
              resumeCursors: { cur: "abc" },
            },
          ],
        } as any,
      ],
      groups: [],
    } as any;

    const delResult = deleteHistoryMessage(store, db, threadId, "target");
    expect(delResult).not.toBeNull();
    expect(delResult?.deletedMessageId).toBe("target");
    expect(delResult?.relinkedChildren).toEqual([
      { id: "c1", parentId: "p" },
      { id: "c2", parentId: "p" },
    ]);
    expect(delResult?.deletedDigestIds).toEqual(["digest-1"]);
    expect(delResult?.pinnedMessageIdCleared).toBe(true);

    // Verify in store
    const bot = store.bots.find((b: any) => b.threadId === threadId)!;
    expect(((bot as any).messages as any[]).map((m: any) => m.id)).toEqual(["p", "c1", "c2"]);
    expect(((bot as any).messages as any[]).find((m: any) => m.id === "c1")?.parentId).toBe("p");
    expect(((bot as any).messages as any[]).find((m: any) => m.id === "c2")?.parentId).toBe("p");
    expect(bot.pinnedMessageId).toBeUndefined();
    expect(bot.tasks?.[0]?.pinnedMessageId).toBeUndefined();
    expect(bot.tasks?.[0]?.lastReadMessageId).toBe("p"); // Fallback to parent
    expect(bot.tasks?.[0]?.rewound).toBe(true);
    expect(bot.tasks?.[0]?.resumeCursors).toEqual({});
    expect(bot.tasks?.[0]?.lastInstanceId).toBeUndefined();
    expect(bot.tasks?.[0]?.handedMessages).toBeUndefined();

    // Verify in SQLite
    const remainingIds = (db.prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY at ASC").all(threadId) as any[]).map((r) => r.id);
    expect(remainingIds).toEqual(["p", "c1", "c2"]);
    const c1Row = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, "c1") as any;
    expect(JSON.parse(c1Row.json).parentId).toBe("p");
  });

  it("recalculates activeLeafId to parent when leaf message is deleted", () => {
    const threadId = "thread-leaf";
    const p: Message = { id: "p", role: "user", kind: "text", text: "Root", at: 1000, parentId: null };
    const leaf: Message = { id: "leaf", role: "bot", kind: "text", text: "Last reply", at: 2000, parentId: "p" };

    insertDbMessage(db, threadId, p);
    insertDbMessage(db, threadId, leaf);
    db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)").run(threadId, "leaf");

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          messages: [p, leaf],
          tasks: [{ botId: "bot-1", threadId, createdAt: 1000 }],
        } as any,
      ],
      groups: [],
    } as any;

    const delResult = deleteHistoryMessage(store, db, threadId, "leaf");
    expect(delResult?.newActiveLeafId).toBe("p");
    const stateRow = db.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get(threadId) as any;
    expect(stateRow?.active_leaf_id).toBe("p");
  });

  it("H1: deletion of bot message with empty or missing turnId does not infinite loop or touch unrelated digests", () => {
    const threadId = "thread-h1-turnid";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Hello", at: 1000, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "Answer without turnId", at: 2000, parentId: "m1" };
    const otherDigest: Message = {
      id: "d-other",
      role: "bot",
      kind: "digest",
      text: "Other digest",
      at: 3000,
      parentId: "m1",
      turnId: "turn-other",
      digest: { turnId: "turn-other" } as any,
    };
    insertDbMessage(db, threadId, m1);
    insertDbMessage(db, threadId, m2);
    insertDbMessage(db, threadId, otherDigest);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [m1, m2, otherDigest], tasks: [] } as any],
      groups: [],
    } as any;

    const res = deleteHistoryMessage(store, db, threadId, "m2");
    expect(res).not.toBeNull();
    expect(res?.deletedMessageId).toBe("m2");
    expect(res?.deletedDigestIds).toEqual([]);
    expect((store.bots[0] as any).messages.map((m: any) => m.id)).toEqual(["m1", "d-other"]);
  });

  it("H1: relinking children skips toDeleteSet chain and fallbackSurvivingAncestor handles cycles", () => {
    const threadId = "thread-h1-relink";
    const p: Message = { id: "p", role: "user", kind: "text", text: "Root", at: 1000, parentId: null };
    const t: Message = { id: "t", role: "bot", kind: "text", text: "Target to delete", at: 2000, parentId: "p", turnId: "turn-del" };
    const d: Message = { id: "d", role: "bot", kind: "digest", text: "Digest to delete", at: 2001, parentId: "t", turnId: "turn-del", digest: { turnId: "turn-del" } as any };
    const c: Message = { id: "c", role: "user", kind: "text", text: "Child pointing to digest", at: 3000, parentId: "d" };

    insertDbMessage(db, threadId, p);
    insertDbMessage(db, threadId, t);
    insertDbMessage(db, threadId, d);
    insertDbMessage(db, threadId, c);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [p, t, d, c], tasks: [] } as any],
      groups: [],
    } as any;

    const res = deleteHistoryMessage(store, db, threadId, "t");
    expect(res).not.toBeNull();
    expect(res?.relinkedChildren).toEqual([{ id: "c", parentId: "p" }]);
    expect((store.bots[0] as any).messages.find((m: any) => m.id === "c")?.parentId).toBe("p");

    const cyclicMap = new Map<string, Message>([
      ["a", { id: "a", parentId: "b" } as any],
      ["b", { id: "b", parentId: "a" } as any],
    ]);
    const ancestor = fallbackSurvivingAncestor("a", new Set(["a", "b"]), cyclicMap);
    expect(ancestor).toBeNull();
  });

  it("H2: multi-bot-text turn deletion preserves subsequent bot text/tools and updates digest reply", () => {
    const threadId = "thread-h2-multi";
    const u: Message = { id: "u", role: "user", kind: "text", text: "User prompt", at: 1000, parentId: null };
    const b1: Message = { id: "b1", role: "bot", kind: "text", text: "Thinking step 1.", at: 2000, parentId: "u", turnId: "t-1" };
    const a1: Message = { id: "a1", role: "bot", kind: "activity", text: "Tool exec", at: 2100, parentId: "b1", turnId: "t-1" };
    const b2: Message = { id: "b2", role: "bot", kind: "text", text: "Final answer is here.", at: 2200, parentId: "a1", turnId: "t-1" };
    const digest: TurnDigest = {
      turnId: "t-1",
      botId: "b1",
      threadId,
      at: 2201,
      durationMs: 200,
      tools: [],
      memory: [],
      hookCoverage: "none",
      reply: "Final answer is here.",
    };
    const d: Message = { id: "d", role: "bot", kind: "digest", text: renderDigest(digest), at: 2201, parentId: "b2", turnId: "t-1", digest };

    insertDbMessage(db, threadId, u);
    insertDbMessage(db, threadId, b1);
    insertDbMessage(db, threadId, a1);
    insertDbMessage(db, threadId, b2);
    insertDbMessage(db, threadId, d);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [u, b1, a1, b2, d], tasks: [] } as any],
      groups: [],
    } as any;

    const res1 = deleteHistoryMessage(store, db, threadId, "b1");
    expect(res1?.deletedMessageId).toBe("b1");
    expect(res1?.deletedDigestIds).toEqual([]);
    const botMsgs = (store.bots[0] as any).messages;
    expect(botMsgs.map((m: any) => m.id)).toEqual(["u", "a1", "b2", "d"]);
    expect(botMsgs.find((m: any) => m.id === "d")?.digest?.reply).toBe("Final answer is here.");

    const res2 = deleteHistoryMessage(store, db, threadId, "b2");
    expect(res2?.deletedMessageId).toBe("b2");
    expect(res2?.deletedDigestIds).toEqual(["d"]);
    expect((store.bots[0] as any).messages.map((m: any) => m.id)).toEqual(["u", "a1"]);
  });

  it("H2: deleting last bot text when earlier bot text remains updates digest reply to earlier bot text", () => {
    const threadId = "thread-h2-update-reply";
    const u: Message = { id: "u", role: "user", kind: "text", text: "User prompt", at: 1000, parentId: null };
    const b1: Message = { id: "b1", role: "bot", kind: "text", text: "First thought answer.", at: 2000, parentId: "u", turnId: "t-2" };
    const b2: Message = { id: "b2", role: "bot", kind: "text", text: "Second conclusion answer.", at: 2200, parentId: "b1", turnId: "t-2" };
    const digest: TurnDigest = {
      turnId: "t-2",
      botId: "b1",
      threadId,
      at: 2201,
      durationMs: 200,
      tools: [],
      memory: [],
      hookCoverage: "none",
      reply: "Second conclusion answer.",
    };
    const d: Message = { id: "d", role: "bot", kind: "digest", text: renderDigest(digest), at: 2201, parentId: "b2", turnId: "t-2", digest };

    insertDbMessage(db, threadId, u);
    insertDbMessage(db, threadId, b1);
    insertDbMessage(db, threadId, b2);
    insertDbMessage(db, threadId, d);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [u, b1, b2, d], tasks: [] } as any],
      groups: [],
    } as any;

    const res = deleteHistoryMessage(store, db, threadId, "b2");
    expect(res?.deletedMessageId).toBe("b2");
    expect(res?.deletedDigestIds).toEqual([]);
    expect(res?.updatedDigests).toHaveLength(1);
    expect(res?.updatedDigests?.[0]?.digest?.reply).toBe("First thought answer.");
    expect((store.bots[0] as any).messages.find((m: any) => m.id === "d")?.digest?.reply).toBe("First thought answer.");
  });

  it("H3: bot text edit only updates digest of matching turn and only when target is last bot text", () => {
    const threadId = "thread-h3";
    const b1: Message = { id: "b1", role: "bot", kind: "text", text: "System is ready. Step 1.", at: 1000, parentId: null, turnId: "turn-1" };
    const d1Digest: TurnDigest = { turnId: "turn-1", botId: "b1", threadId, at: 1001, durationMs: 100, tools: [], memory: [], hookCoverage: "none", reply: "System is ready." };
    const d1: Message = { id: "d1", role: "bot", kind: "digest", text: renderDigest(d1Digest), at: 1001, parentId: "b1", turnId: "turn-1", digest: d1Digest };

    const b2_1: Message = { id: "b2_1", role: "bot", kind: "text", text: "System is ready. Substep.", at: 2000, parentId: "d1", turnId: "turn-2" };
    const b2_2: Message = { id: "b2_2", role: "bot", kind: "text", text: "All checks passed successfully.", at: 2100, parentId: "b2_1", turnId: "turn-2" };
    const d2Digest: TurnDigest = { turnId: "turn-2", botId: "b1", threadId, at: 2101, durationMs: 100, tools: [], memory: [], hookCoverage: "none", reply: "All checks passed successfully." };
    const d2: Message = { id: "d2", role: "bot", kind: "digest", text: renderDigest(d2Digest), at: 2101, parentId: "b2_2", turnId: "turn-2", digest: d2Digest };

    for (const m of [b1, d1, b2_1, b2_2, d2]) insertDbMessage(db, threadId, m);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [b1, d1, b2_1, b2_2, d2], tasks: [] } as any],
      groups: [],
    } as any;

    const patchRes1 = patchHistoryMessage(store, db, threadId, "b2_1", "Updated substep text.");
    expect(patchRes1?.updatedDigests).toHaveLength(0);
    expect((store.bots[0] as any).messages.find((m: any) => m.id === "d1")?.digest?.reply).toBe("System is ready.");

    const patchRes2 = patchHistoryMessage(store, db, threadId, "b2_2", "New conclusion reached.");
    expect(patchRes2?.updatedDigests).toHaveLength(1);
    expect(patchRes2?.updatedDigests[0].id).toBe("d2");
    expect(patchRes2?.updatedDigests[0].digest?.reply).toBe("New conclusion reached.");
    expect((store.bots[0] as any).messages.find((m: any) => m.id === "d1")?.digest?.reply).toBe("System is ready.");
  });

  it("M3: editing or deleting message covered by non-fresh compaction deletes compaction node and clears task compaction state", () => {
    const threadId = "thread-m3-compaction";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Prompt 1", at: 1000, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "Answer 1", at: 2000, parentId: "m1" };
    const comp: Message = {
      id: "comp-1",
      role: "bot",
      kind: "compaction",
      text: "Compaction summary",
      at: 3000,
      parentId: "m2",
      compaction: { fresh: false } as any,
    };
    const m3: Message = { id: "m3", role: "user", kind: "text", text: "Prompt after compaction", at: 4000, parentId: "comp-1" };
    const m4: Message = { id: "m4", role: "bot", kind: "text", text: "Answer 2", at: 5000, parentId: "m3" };

    for (const m of [m1, m2, comp, m3, m4]) insertDbMessage(db, threadId, m);

    const taskObj: any = {
      botId: "b1",
      threadId,
      createdAt: 1000,
      appliedCompactionId: "comp-1",
      contextFloor: 12345,
      lastContextModel: "gpt-4",
    };

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [m1, m2, comp, m3, m4], tasks: [taskObj] } as any],
      groups: [],
    } as any;

    const byId = new Map([m1, m2, comp, m3, m4].map((m) => [m.id, m]));
    expect(isMessageCoveredByCompaction(m2.id, comp, byId)).toBe(true);

    const patchRes = patchHistoryMessage(store, db, threadId, "m2", "Answer 1 edited");
    expect(patchRes?.deletedCompactionIds).toEqual(["comp-1"]);
    expect(patchRes?.relinkedChildren).toEqual([{ id: "m3", parentId: "m2" }]);

    const msgs = (store.bots[0] as any).messages;
    expect(msgs.find((m: any) => m.id === "comp-1")).toBeUndefined();
    expect(msgs.find((m: any) => m.id === "m3")?.parentId).toBe("m2");

    expect(taskObj.appliedCompactionId).toBeUndefined();
    expect(taskObj.contextFloor).toBeUndefined();
    expect(taskObj.lastContextModel).toBeUndefined();
    expect(taskObj.rewound).toBe(true);

    const compRow = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND id = ?").get(threadId, "comp-1");
    expect(compRow).toBeUndefined();
  });

  it("M3: fresh compaction is NOT deleted when message is edited", () => {
    const threadId = "thread-m3-fresh";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Prompt 1", at: 1000, parentId: null };
    const freshComp: Message = {
      id: "fresh-1",
      role: "bot",
      kind: "compaction",
      text: "Fresh start",
      at: 2000,
      parentId: "m1",
      compaction: { fresh: true } as any,
    };
    const m2: Message = { id: "m2", role: "user", kind: "text", text: "Prompt 2", at: 3000, parentId: "fresh-1" };

    for (const m of [m1, freshComp, m2]) insertDbMessage(db, threadId, m);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [m1, freshComp, m2], tasks: [] } as any],
      groups: [],
    } as any;

    const freshById = new Map([m1, freshComp, m2].map((m) => [m.id, m]));
    expect(isMessageCoveredByCompaction(m1.id, freshComp, freshById)).toBe(false);

    const patchRes = patchHistoryMessage(store, db, threadId, "m1", "Prompt 1 edited");
    expect(patchRes?.deletedCompactionIds).toEqual([]);
    expect((store.bots[0] as any).messages.find((m: any) => m.id === "fresh-1")).toBeDefined();
  });

  it("M4: patchHistoryMessage and deleteHistoryMessage reject non-text messages", () => {
    const threadId = "thread-m4";
    const act: Message = { id: "act-1", role: "bot", kind: "activity", text: "Tool call", at: 1000, parentId: null };
    const comp: Message = { id: "comp-1", role: "bot", kind: "compaction", text: "Compacted", at: 2000, parentId: "act-1" };
    const dig: Message = { id: "dig-1", role: "bot", kind: "digest", text: "Digest note", at: 3000, parentId: "comp-1" };

    for (const m of [act, comp, dig]) insertDbMessage(db, threadId, m);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [act, comp, dig], tasks: [] } as any],
      groups: [],
    } as any;

    expect(patchHistoryMessage(store, db, threadId, "act-1", "New text")).toBeNull();
    expect(patchHistoryMessage(store, db, threadId, "comp-1", "New text")).toBeNull();
    expect(patchHistoryMessage(store, db, threadId, "dig-1", "New text")).toBeNull();

    expect(deleteHistoryMessage(store, db, threadId, "act-1")).toBeNull();
    expect(deleteHistoryMessage(store, db, threadId, "comp-1")).toBeNull();
    expect(deleteHistoryMessage(store, db, threadId, "dig-1")).toBeNull();
  });

  it("M6: task and group lastReadMessageId falls back to surviving ancestor", () => {
    const threadId = "thread-m6";
    const p: Message = { id: "p", role: "user", kind: "text", text: "Parent", at: 1000, parentId: null };
    const t: Message = { id: "t", role: "bot", kind: "text", text: "Target", at: 2000, parentId: "p", turnId: "turn-m6" };
    const d: Message = { id: "d", role: "bot", kind: "digest", text: "Digest", at: 2001, parentId: "t", turnId: "turn-m6", digest: { turnId: "turn-m6" } as any };

    for (const m of [p, t, d]) insertDbMessage(db, threadId, m);

    const taskObj: any = { botId: "b1", threadId, createdAt: 1000, lastReadMessageId: "d" };
    const groupObj: any = { id: "g1", threadId, memberIds: [], messages: [p, t, d], tasks: [], lastReadMessageId: "t" };

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [p, t, d], tasks: [taskObj] } as any],
      groups: [groupObj],
      groupByThread: (tid: string) => (tid === threadId ? groupObj : undefined),
    } as any;

    const res = deleteHistoryMessage(store, db, threadId, "t");
    expect(res?.deletedMessageId).toBe("t");
    expect(res?.deletedDigestIds).toEqual(["d"]);

    expect(taskObj.lastReadMessageId).toBe("p");
    expect(groupObj.lastReadMessageId).toBe("p");
  });

  it("Store.threadState(threadId) returns thread state with activeLeafId", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "m" }));
    const ts = store.threadState("non-existent-thread");
    expect(ts).toBeDefined();
    expect(Array.isArray(ts.messages)).toBe(true);
    expect(ts.activeLeafId).toBeNull();
  });
});

describe("message-mutations routes", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function mockRouteContext(options: {
    method: string;
    path: string;
    body?: any;
    auth?: any;
  }): { ctx: RouteContext; getResponse: () => { status: number; body: any } } {
    let responseStatus = 200;
    let responseBody: any = null;

    const req: any = {};
    const res: any = {};

    const json = (_res: any, status: number, data: any) => {
      responseStatus = status;
      responseBody = data;
    };
    const readBody = async (_req: any) => {
      return options.body !== undefined ? JSON.stringify(options.body) : "";
    };

    const ctx: RouteContext = {
      req,
      res,
      url: new URL(`http://localhost${options.path}`),
      path: options.path,
      method: options.method,
      auth: options.auth ?? ({ kind: "client" } as any),
      json: json as any,
      readBody: readBody as any,
    };

    return {
      ctx,
      getResponse: () => ({ status: responseStatus, body: responseBody }),
    };
  }

  it("handles PATCH and DELETE routes with 200 and broadcasts SSE kind events", async () => {
    const threadId = "t-routes";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Before edit", at: 1000, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "Reply", at: 2000, parentId: "m1" };
    insertDbMessage(db, threadId, m1);
    insertDbMessage(db, threadId, m2);

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          messages: [m1, m2],
          tasks: [{ botId: "bot-1", threadId, createdAt: 1000 }],
        } as any,
      ],
      groups: [],
    } as any;

    const broadcasts: any[] = [];
    let busyCheck = false;
    const forgottenThreads: string[] = [];

    const routes = createMessageMutationRoutes({
      store,
      db: () => db,
      threadBusy: () => busyCheck,
      phoneSecretSubmissions: { hasThread: () => false },
      cloudThreadRefusal: () => null,
      broadcast: (ev: any) => broadcasts.push(ev),
      forgetRoomSession: (tid: string) => forgottenThreads.push(tid),
    });

    // 1. PATCH
    const patchTest = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/m1`,
      body: { text: "After edit" },
    });
    const patchResult = await routes(patchTest.ctx);
    expect(patchResult).not.toBe(PASS);
    const patchRes = patchTest.getResponse();
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.ok).toBe(true);
    expect(patchRes.body.message.text).toBe("After edit");
    expect(forgottenThreads).toContain(threadId);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].kind).toBe("message.updated");

    // 2. 409 Busy when busyCheck is true
    busyCheck = true;
    const busyTest = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/m1`,
      body: { text: "Should fail" },
    });
    await routes(busyTest.ctx);
    expect(busyTest.getResponse().status).toBe(409);
    busyCheck = false;

    // 3. DELETE
    const deleteTest = mockRouteContext({
      method: "DELETE",
      path: `/api/threads/${threadId}/messages/m2`,
    });
    const deleteResult = await routes(deleteTest.ctx);
    expect(deleteResult).not.toBe(PASS);
    const delRes = deleteTest.getResponse();
    expect(delRes.status).toBe(200);
    expect(delRes.body.ok).toBe(true);
    expect(delRes.body.deletedMessageId).toBe("m2");
    expect(delRes.body.pinnedMessageIdCleared).toBe(false);
    expect(forgottenThreads.filter((t) => t === threadId).length).toBe(2);
    expect(broadcasts.some((b) => b.kind === "message.deleted")).toBe(true);
  });

  it("enforces 409 Conflict guard when group/room is working or busy", async () => {
    const threadId = "g-thread-1";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Group user msg", at: 1000, parentId: null };
    insertDbMessage(db, threadId, m1);

    const groupRecord: any = {
      id: "group-1",
      threadId,
      memberIds: ["bot-1", "bot-2"],
      messages: [m1],
      tasks: [{ threadId }],
    };

    const store: Store = {
      bots: [
        { id: "bot-1", threadId: "b-1", tasks: [] } as any,
        { id: "bot-2", threadId: "b-2", tasks: [] } as any,
      ],
      groups: [groupRecord],
      groupByThread: (tid: string) => (tid === threadId ? groupRecord : undefined),
    } as any;

    let groupWorking = false;
    let memberBusy = false;

    const routes = createMessageMutationRoutes({
      store,
      db: () => db,
      threadBusy: (_botId: string, tid: string) => tid === threadId && memberBusy,
      groupIsWorking: (_g: any) => groupWorking,
      phoneSecretSubmissions: { hasThread: () => false },
      cloudThreadRefusal: () => null,
      broadcast: () => {},
    });

    // 1. Idle -> success 200
    const editIdle = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/m1`,
      body: { text: "Group updated text" },
    });
    await routes(editIdle.ctx);
    expect(editIdle.getResponse().status).toBe(200);

    // 2. groupIsWorking is true -> 409
    groupWorking = true;
    const editGroupWorking = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/m1`,
      body: { text: "Will fail 409" },
    });
    await routes(editGroupWorking.ctx);
    expect(editGroupWorking.getResponse().status).toBe(409);
    expect(editGroupWorking.getResponse().body.error).toContain("running");

    // DELETE also 409
    const delGroupWorking = mockRouteContext({
      method: "DELETE",
      path: `/api/threads/${threadId}/messages/m1`,
    });
    await routes(delGroupWorking.ctx);
    expect(delGroupWorking.getResponse().status).toBe(409);

    groupWorking = false;

    // 3. Member bot busy on this thread -> 409
    memberBusy = true;
    const editMemberBusy = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/m1`,
      body: { text: "Will fail 409 member busy" },
    });
    await routes(editMemberBusy.ctx);
    expect(editMemberBusy.getResponse().status).toBe(409);
  });

  it("M4: routes return 400 Bad Request for non-text messages", async () => {
    const threadId = "thread-m4-route";
    const act: Message = { id: "act-1", role: "bot", kind: "activity", text: "Tool call", at: 1000, parentId: null };
    insertDbMessage(db, threadId, act);

    const store: Store = {
      bots: [{ id: "b1", threadId, messages: [act], tasks: [] } as any],
      groups: [],
    } as any;

    const routes = createMessageMutationRoutes({
      store,
      db: () => db,
      threadBusy: () => false,
      phoneSecretSubmissions: { hasThread: () => false },
      cloudThreadRefusal: () => null,
      broadcast: () => {},
    });

    const patchReq = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/act-1`,
      body: { text: "Should fail 400" },
    });
    await routes(patchReq.ctx);
    expect(patchReq.getResponse().status).toBe(400);
    expect(patchReq.getResponse().body.error).toContain("text");

    const delReq = mockRouteContext({
      method: "DELETE",
      path: `/api/threads/${threadId}/messages/act-1`,
    });
    await routes(delReq.ctx);
    expect(delReq.getResponse().status).toBe(400);
    expect(delReq.getResponse().body.error).toContain("text");
  });

  it("M3 routes: PATCH on U1 invalidating non-fresh C1 returns relinkedChildren in 200 response and broadcasts single aggregated message.deleted frame", async () => {
    const threadId = "t-patch-compaction";
    const u1: Message = { id: "U1", role: "user", kind: "text", text: "Prompt 1", at: 1000, parentId: null };
    const b1: Message = { id: "B1", role: "bot", kind: "text", text: "Reply 1", at: 2000, parentId: "U1" };
    const c1: Message = { id: "C1", role: "bot", kind: "compaction", text: "Compacted", at: 3000, parentId: "B1", compaction: { fresh: false } as any };
    const u2: Message = { id: "U2", role: "user", kind: "text", text: "Prompt 2", at: 4000, parentId: "C1" };
    const b2: Message = { id: "B2", role: "bot", kind: "text", text: "Reply 2", at: 5000, parentId: "U2" };

    for (const m of [u1, b1, c1, u2, b2]) insertDbMessage(db, threadId, m);
    db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)").run(threadId, "B2");

    const store: Store = {
      bots: [
        {
          id: "bot-1",
          threadId,
          activeLeafId: "B2",
          messages: [u1, b1, c1, u2, b2],
          tasks: [{ botId: "bot-1", threadId, createdAt: 1000, appliedCompactionId: "C1" }],
        } as any,
      ],
      groups: [],
    } as any;

    const broadcasts: any[] = [];
    const routes = createMessageMutationRoutes({
      store,
      db: () => db,
      threadBusy: () => false,
      phoneSecretSubmissions: { hasThread: () => false },
      cloudThreadRefusal: () => null,
      broadcast: (ev: any) => broadcasts.push(ev),
    });

    const patchTest = mockRouteContext({
      method: "PATCH",
      path: `/api/threads/${threadId}/messages/U1`,
      body: { text: "Prompt 1 updated" },
    });
    await routes(patchTest.ctx);

    const res = patchTest.getResponse();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.message.text).toBe("Prompt 1 updated");
    expect(res.body.deletedCompactionIds).toEqual(["C1"]);
    expect(res.body.relinkedChildren).toEqual([{ id: "U2", parentId: "B1" }]);
    expect(res.body.activeLeafId).toBe("B2");

    const updatedEv = broadcasts.find((b) => b.kind === "message.updated");
    expect(updatedEv).toBeDefined();
    expect(updatedEv.message.text).toBe("Prompt 1 updated");

    const deletedEv = broadcasts.find((b) => b.kind === "message.deleted");
    expect(deletedEv).toBeDefined();
    expect(deletedEv.messageId).toBe("C1");
    expect(deletedEv.relinkedChildren).toEqual([{ id: "U2", parentId: "B1" }]);
    expect(deletedEv.activeLeafId).toBe("B2");
  });
});