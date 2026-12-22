import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { failedTurnTool } from "../shared/failed-turn.ts";
import { buildTaskBoard, collectTaskBoardHandoffs, createTaskBoardRefreshFilter, readTaskBoard, taskBoardSignature, type TaskBoardBuildDeps } from "./task-board.ts";
import { requiredScope } from "./request-auth.ts";
import { createTaskBoardRoutes } from "./routes/task-board.ts";
import { PASS, type RouteContext } from "./routes/table.ts";
import {
  deleteTaskBoardRow, dismissedTaskProjectThreads, ensureTaskBoardTable, getTaskBoardRow, getTaskProjectRow,
  listTaskBoardRows, upsertTaskBoardRow, upsertTaskProjectRow,
} from "./task-board-db.ts";
import type { HandoffView } from "./coordinator.ts";
import type { BotRecord, GroupRecord, Message } from "./store.ts";

const dbs: DatabaseSync[] = [];
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

function memDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  ensureTaskBoardTable(db);
  dbs.push(db);
  return db;
}

const adminAuth = { kind: "loopback" as const, scopes: ["admin", "client"] as const };

function boardFixture(savedTitle?: string) {
  const db = memDb();
  const now = Date.now();
  const messages: Message[] = [];
  const handoffs: HandoffView[] = [];
  const paths = new Map<string, Message[]>([["main", messages]]);
  const makeBot = (id: string, name: string, threadId: string, title?: string): BotRecord => ({
    id, name, threadId, title: name, description: "", color: "blue", notifications: false, unread: false,
    modelSelection: { instanceId: "claude", model: "fixture" }, resumeCursors: {}, createdAt: now - 15_000,
    tasks: title ? [{ threadId, title, resumeCursors: {}, createdAt: now - 15_000 }] : [],
  });
  const chief = makeBot("chief", "示例助手", "main", savedTitle);
  const specialist = makeBot("ops", "校对员", "ops", "Catalog 401 授权错误");
  const bots = [chief, specialist];
  let busy = true;
  let waiting = false;
  let at = now - 10_000;
  let id = 0;
  const deps: TaskBoardBuildDeps = {
    store: {
      bots,
      groups: [],
      bot: (botId: string) => bots.find((bot) => bot.id === botId) ?? null,
      group: () => undefined,
      botByThread: (threadId: string) => bots.find((bot) => bot.threadId === threadId) ?? null,
      groupByThread: () => undefined,
      taskByThread: (botId: string, threadId: string) =>
        bots.find((bot) => bot.id === botId)?.tasks?.find((thread) => thread.threadId === threadId),
      tasks: (botId: string) => bots.find((bot) => bot.id === botId)?.tasks ?? [],
      activePath: (threadId: string) => paths.get(threadId) ?? [],
    },
    db: () => db,
    handoffs: () => handoffs,
    threadBusy: (_, threadId) => busy && threadId === "main",
    openPersonCard: (threadId) => waiting && threadId === "main",
    boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
    isThreadVisible: () => true,
  };
  const append = (role: Message["role"], text: string, fields: Partial<Message> = {}, threadId = "main") => {
    const row: Message = { role, text, id: String(++id), kind: "text", at: ++at, ...fields };
    const path = paths.get(threadId) ?? [];
    path.push(row);
    paths.set(threadId, path);
    return row;
  };
  const assign = (key: string, fields: Partial<HandoffView> = {}) => {
    const node: HandoffView = {
      id: key, rootId: key, key, threadId: "main", botId: chief.id, createdAt: ++at,
      status: "running", text: "", result: "", reported: false,
      executions: 1, restarts: 0, kind: "work", mode: "work", reply: "resume", ...fields,
    };
    handoffs.push(node);
    return node;
  };
  const read = (threadId = "main") => buildTaskBoard(deps, adminAuth as never, now).items.find((item) => item.id === threadId)!;
  return {
    deps, messages, append, assign, read,
    setBusy: (value: boolean) => { busy = value; },
    setWaiting: (value: boolean) => { waiting = value; },
  };
}

describe("server/task-board aggregation & CRUD", () => {
  it("aggregates multi-hop coordination trees by originThreadId and exposes assignee subthreads", () => {
    const db = memDb();
    const now = Date.now();
    const mkBot = (id: string, name: string, threadId: string, tasks: BotRecord["tasks"] = []): BotRecord => ({
      id,
      name,
      threadId,
      title: name,
      description: "",
      notifications: false,
      color: "blue" as BotRecord["color"],
      unread: false,
      modelSelection: { instanceId: "c", model: "m" },
      resumeCursors: {},
      tasks,
      createdAt: now - 20_000,
    });
    const bots: BotRecord[] = [
      mkBot("chief", "Chief", "t-main", [{ threadId: "t-main", title: "Release Pipeline", resumeCursors: {}, createdAt: now - 12_000 }]),
      mkBot("ops", "Ops", "t-ops"),
      mkBot("qa", "QA", "t-qa"),
    ];
    const groups: GroupRecord[] = [];
    const store = {
      bots,
      groups,
      bot: (id: string) => bots.find((b) => b.id === id),
      group: (id: string) => groups.find((g) => g.id === id),
      botByThread: (tid: string) => bots.find((b) => b.threadId === tid || b.tasks?.some((t) => t.threadId === tid)),
      groupByThread: () => undefined,
      taskByThread: (botId: string, tid: string) => bots.find((b) => b.id === botId)?.tasks?.find((t) => t.threadId === tid),
      tasks: (botId: string) => bots.find((b) => b.id === botId)?.tasks ?? [],
    };

    const handoffs: HandoffView[] = [
      {
        id: "h-root",
        rootId: "h-root",
        threadId: "t-main",
        botId: "chief",
        key: "k1",
        text: "Coordinate release",
        createdAt: now - 10_000,
        status: "waiting",
        result: "",
        reported: false,
        executions: 1,
        restarts: 0,
        kind: "work",
        mode: "work",
        reply: "resume",
        lastProgressAt: now - 5_000,
      },
      {
        id: "h-ops",
        rootId: "h-root",
        parentId: "h-root",
        threadId: "t-ops-work",
        botId: "ops",
        key: "k2",
        text: "Build tarball",
        createdAt: now - 9_000,
        status: "running",
        result: "",
        reported: false,
        executions: 1,
        restarts: 0,
        kind: "assignment",
        mode: "work",
        reply: "resume",
        lastProgressAt: now - 2_000,
      },
      {
        id: "h-qa",
        rootId: "h-root",
        parentId: "h-ops",
        threadId: "t-qa-work",
        botId: "qa",
        key: "k3",
        text: "Verify E2E",
        createdAt: now - 8_000,
        status: "waiting",
        question: "Approve the sample catalog?",
        result: "",
        reported: false,
        executions: 1,
        restarts: 0,
        kind: "assignment",
        mode: "work",
        reply: "resume",
        lastProgressAt: now - 1_000,
      },
    ];

    const board = buildTaskBoard(
      {
        store: store as never,
        db: () => db,
        handoffs: () => handoffs,
        threadBusy: () => false,
        openPersonCard: (tid) => tid === "t-qa-work",
        boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
        isThreadVisible: () => true,
      },
      adminAuth as never,
    );

    expect(board.items).toHaveLength(1);
    const item = board.items[0]!;
    expect(item.originThreadId).toBe("t-main");
    expect(item.publisherBotId).toBe("chief");
    expect(item.title).toBe("Release Pipeline");
    expect(item.status).toBe("needs_input");
    expect(item.phase).toBe("needs_input");
    expect(item.assignees.map((a) => ({ botId: a.botId, threadId: a.threadId, state: a.state }))).toEqual([
      { botId: "qa", threadId: "t-qa-work", state: "needs_input" },
      { botId: "ops", threadId: "t-ops-work", state: "running" },
    ]);
    expect(board.counts.needsInput).toBe(1);
  });

  it("persists manual todos with pin/rename/complete/archive/delete", () => {
    const db = memDb();
    const row = upsertTaskBoardRow(db, {
      kind: "manual",
      customTitle: "Check server disk space",
      manualNote: "Before deploy",
      pinned: true,
    });
    expect(row.kind).toBe("manual");
    expect(row.pinned).toBe(true);
    expect(listTaskBoardRows(db)).toHaveLength(1);

    const updated = upsertTaskBoardRow(db, {
      id: row.id,
      completedAt: Date.now(),
    });
    expect(updated.completedAt).toBeTypeOf("number");
    expect(updated.customTitle).toBe("Check server disk space");

    expect(deleteTaskBoardRow(db, row.id)).toBe(true);
    expect(listTaskBoardRows(db)).toHaveLength(0);
  });

  it("filters completed threads older than 24h unless pinned or custom-titled, preserving real lastActivityAt", () => {
    const db = memDb();
    const now = Date.now();
    const HOUR = 60 * 60_000;
    const oldTs = now - 48 * HOUR;
    const pinnedOldTs = now - 72 * HOUR;
    const titledOldTs = now - 36 * HOUR;
    const recentTs = now - 2 * HOUR;

    const mkBot = (id: string, threadId: string, tasks: BotRecord["tasks"]): BotRecord => ({
      id,
      name: id,
      threadId,
      title: id,
      description: "",
      notifications: false,
      color: "blue" as BotRecord["color"],
      unread: false,
      modelSelection: { instanceId: "c", model: "m" },
      resumeCursors: {},
      createdAt: now - 100 * HOUR,
      tasks,
    });
    const bots: BotRecord[] = [
      mkBot("chief", "t-recent", [
        { threadId: "t-stale", title: "Stale Done", resumeCursors: {}, createdAt: oldTs },
        { threadId: "t-pinned-old", title: "Pinned Old", resumeCursors: {}, createdAt: pinnedOldTs },
        { threadId: "t-titled-old", title: "Titled Old", resumeCursors: {}, createdAt: titledOldTs },
        { threadId: "t-recent", title: "Recent Done", resumeCursors: {}, createdAt: recentTs },
      ]),
    ];
    const groups: GroupRecord[] = [];
    const store = {
      bots,
      groups,
      bot: (id: string) => bots.find((b) => b.id === id),
      group: () => undefined,
      botByThread: (tid: string) => bots.find((b) => b.threadId === tid || b.tasks?.some((t) => t.threadId === tid)),
      groupByThread: () => undefined,
      taskByThread: (botId: string, tid: string) => bots.find((b) => b.id === botId)?.tasks?.find((t) => t.threadId === tid),
      tasks: (botId: string) => bots.find((b) => b.id === botId)?.tasks ?? [],
    };

    // Persist pinned & custom-titled rows with historical updated_at (>24h ago) to verify no 24h clamping.
    db.prepare(
      "INSERT INTO task_board_items (id, kind, publisher_bot_id, origin_thread_id, group_id, custom_title, manual_note, pinned, archived_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("t-pinned-old", "thread", "chief", "t-pinned-old", null, null, "", 1, null, null, pinnedOldTs, pinnedOldTs);
    db.prepare(
      "INSERT INTO task_board_items (id, kind, publisher_bot_id, origin_thread_id, group_id, custom_title, manual_note, pinned, archived_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("t-titled-old", "thread", "chief", "t-titled-old", null, "Custom Kept Title", "", 0, null, null, titledOldTs, titledOldTs);

    const mkDoneHandoff = (id: string, threadId: string, ts: number): HandoffView => ({
      id,
      rootId: id,
      threadId,
      botId: "chief",
      key: id,
      text: "Done work",
      createdAt: ts - 60_000,
      lastProgressAt: ts,
      status: "completed",
      result: "ok",
      reported: true,
      executions: 1,
      restarts: 0,
      kind: "work",
      mode: "work",
      reply: "resume",
    });

    const handoffs: HandoffView[] = [
      mkDoneHandoff("h-stale", "t-stale", oldTs),
      mkDoneHandoff("h-pinned", "t-pinned-old", pinnedOldTs),
      mkDoneHandoff("h-titled", "t-titled-old", titledOldTs),
      mkDoneHandoff("h-recent", "t-recent", recentTs),
    ];

    const board = buildTaskBoard(
      {
        store: store as never,
        db: () => db,
        handoffs: () => handoffs,
        threadBusy: () => false,
        openPersonCard: () => false,
        boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
        isThreadVisible: () => true,
      },
      adminAuth as never,
    );

    const byId = new Map(board.items.map((it) => [it.originThreadId, it]));
    expect(byId.has("t-stale")).toBe(false);
    expect(byId.get("t-recent")?.lastActivityAt).toBe(recentTs);
    expect(byId.get("t-pinned-old")?.pinned).toBe(true);
    expect(byId.get("t-pinned-old")?.lastActivityAt).toBe(pinnedOldTs);
    expect(byId.get("t-titled-old")?.customTitle).toBe("Custom Kept Title");
    expect(byId.get("t-titled-old")?.lastActivityAt).toBe(titledOldTs);
  });

  it("handles Section C state machine edge cases, child thread dedup, sticky fields, and sticker stripping", () => {
    const db = memDb();
    const now = Date.now();
    const HOUR = 60 * 60_000;
    const mkBot = (id: string, threadId: string, tasks: BotRecord["tasks"] = []): BotRecord => ({
      id,
      name: id,
      threadId,
      title: id,
      description: "",
      notifications: false,
      color: "blue" as BotRecord["color"],
      unread: false,
      modelSelection: { instanceId: "c", model: "m" },
      resumeCursors: {},
      createdAt: now - 100 * HOUR,
      tasks,
    });

    const bots: BotRecord[] = [
      mkBot("chief", "t-chief", [
        { threadId: "t-origin", title: "Parent Task", resumeCursors: {}, createdAt: now - 5_000 },
        { threadId: "t-resume", title: "Resume Task", resumeCursors: {}, createdAt: now - 4_000 },
        { threadId: "t-root-q", title: "Root Question", resumeCursors: {}, createdAt: now - 3_000 },
        { threadId: "t-mixed-root", title: "Mixed Root", resumeCursors: {}, createdAt: now - 2_000 },
        { threadId: "t-cancel", title: "Cancelled Root", resumeCursors: {}, createdAt: now - 1_000 },
        { threadId: "t-old-sticky-note", title: "Old Sticky Note", resumeCursors: {}, createdAt: now - 40 * HOUR },
        { threadId: "t-unarchive", title: "Unarchive Me", resumeCursors: {}, createdAt: now - 10_000 },
      ]),
      mkBot("worker", "t-worker", [
        // Child thread registered inside worker.tasks must NOT emit a duplicate card
        { threadId: "t-child-in-bot-tasks", title: "Subtask", resumeCursors: {}, createdAt: now - 4_500 },
      ]),
    ];
    const store = {
      bots,
      groups: [],
      bot: (id: string) => bots.find((b) => b.id === id),
      group: () => undefined,
      botByThread: (tid: string) => bots.find((b) => b.threadId === tid || b.tasks?.some((t) => t.threadId === tid)),
      groupByThread: () => undefined,
      taskByThread: (botId: string, tid: string) => bots.find((b) => b.id === botId)?.tasks?.find((t) => t.threadId === tid),
      tasks: (botId: string) => bots.find((b) => b.id === botId)?.tasks ?? [],
    };

    // Manual todo attached to a busy covered thread stays visible
    upsertTaskBoardRow(db, {
      id: "manual-on-covered",
      kind: "manual",
      originThreadId: "t-origin",
      customTitle: "Manual Followup on Covered Thread",
    });
    // Old completed item kept because manualNote is non-empty
    upsertTaskBoardRow(db, {
      id: "t-old-sticky-note",
      kind: "thread",
      publisherBotId: "chief",
      originThreadId: "t-old-sticky-note",
      manualNote: "Keep for postmortem",
    });
    // Archived 5m ago, but real activity happened 1m ago -> auto-unarchive
    upsertTaskBoardRow(db, {
      id: "t-unarchive",
      kind: "thread",
      publisherBotId: "chief",
      originThreadId: "t-unarchive",
      archivedAt: now - 5 * 60_000,
    });

    const mkH = (overrides: Partial<HandoffView> & { id: string; rootId: string; threadId: string; botId: string }): HandoffView => ({
      key: overrides.id,
      text: "work",
      createdAt: now - 4_000,
      lastProgressAt: now - 1_000,
      status: "completed",
      result: "",
      reported: false,
      executions: 1,
      restarts: 0,
      kind: "work",
      mode: "work",
      reply: "resume",
      ...overrides,
    });

    const handoffs: HandoffView[] = [
      mkH({ id: "h-p", rootId: "h-p", threadId: "t-origin", botId: "chief", status: "waiting", text: "Go {{sticker:preset_ok}}" }),
      mkH({ id: "h-c", rootId: "h-p", parentId: "h-p", threadId: "t-child-in-bot-tasks", botId: "worker", kind: "assignment", status: "running", text: "Go {{sticker:preset_ok}}" }),
      mkH({ id: "h-res", rootId: "h-res", threadId: "t-resume", botId: "chief", status: "resume" }),
      mkH({ id: "h-rq", rootId: "h-rq", threadId: "t-root-q", botId: "chief", status: "waiting", question: "Need input?" }),
      // Old failed root + newer completed root -> completed (no stale root failure pollution)
      mkH({ id: "h-old-fail", rootId: "h-old-fail", threadId: "t-mixed-root", botId: "chief", status: "failed", createdAt: now - 20_000, lastProgressAt: now - 20_000 }),
      mkH({ id: "h-new-done", rootId: "h-new-done", threadId: "t-mixed-root", botId: "chief", status: "completed", createdAt: now - 2_000, lastProgressAt: now - 500 }),
      mkH({ id: "h-can", rootId: "h-can", threadId: "t-cancel", botId: "chief", status: "cancelled" }),
      mkH({ id: "h-old-note", rootId: "h-old-note", threadId: "t-old-sticky-note", botId: "chief", status: "completed", createdAt: now - 40 * HOUR, lastProgressAt: now - 40 * HOUR }),
      mkH({ id: "h-unarch", rootId: "h-unarch", threadId: "t-unarchive", botId: "chief", status: "running", lastProgressAt: now - 60_000 }),
    ];

    const board = buildTaskBoard(
      {
        store: store as never,
        db: () => db,
        handoffs: () => handoffs,
        threadBusy: (tid) => tid === "t-origin" || tid === "t-child-in-bot-tasks",
        openPersonCard: () => false,
        boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
        isThreadVisible: () => true,
      },
      adminAuth as never,
    );

    const byOrigin = new Map(board.items.filter((i) => i.kind === "thread").map((i) => [i.originThreadId, i]));
    expect(byOrigin.has("t-child-in-bot-tasks")).toBe(false);
    expect(byOrigin.get("t-origin")?.summary).toBe("@worker 正在执行：Go");
    expect(board.items.some((i) => i.id === "manual-on-covered")).toBe(true);
    expect(byOrigin.get("t-resume")?.phase).toBe("queued");
    expect(byOrigin.get("t-resume")?.status).toBe("active");
    expect(byOrigin.get("t-root-q")?.status).toBe("needs_input");
    expect(byOrigin.get("t-mixed-root")?.phase).toBe("completed");
    expect(byOrigin.get("t-mixed-root")?.status).toBe("completed");
    expect(byOrigin.get("t-cancel")?.phase).toBe("completed");
    expect(byOrigin.get("t-cancel")?.status).toBe("completed");
    expect(byOrigin.get("t-cancel")?.progressText).toBe("已由你手动停止。");
    expect(byOrigin.has("t-old-sticky-note")).toBe(true);
    expect(byOrigin.get("t-unarchive")?.archivedAt).toBeNull();
    expect(byOrigin.get("t-unarchive")?.status).toBe("active");
  });

  it("validates POST/PATCH task-board routes without wiping existing thread metadata", async () => {
    const db = memDb();
    const store = {
      bots: [{ id: "chief", name: "Chief", threadId: "t1", tasks: [{ threadId: "t1", title: "T1" }] }],
      groups: [],
      bot: (id: string) => (id === "chief" ? store.bots[0] : undefined),
      group: () => undefined,
      botByThread: (tid: string) => (tid === "t1" ? store.bots[0] : undefined),
      groupByThread: () => undefined,
      taskByThread: () => store.bots[0]!.tasks[0],
      tasks: () => store.bots[0]!.tasks,
    };
    const routes = createTaskBoardRoutes({
      store: store as never,
      db: () => db,
      handoffs: () => [],
      threadBusy: () => false,
      openPersonCard: () => false,
      boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
      cloudThreadRefusal: () => null,
      broadcast: () => undefined,
    });

    const invoke = async (method: string, path: string, rawBody = "") => {
      let status = 200;
      let body: Record<string, unknown> = {};
      const ctx: RouteContext = {
        req: {} as never,
        res: { writeHead: () => undefined, end: () => undefined } as never,
        method,
        path,
        url: new URL(`http://localhost${path}`),
        auth: adminAuth as never,
        json: (_r, code, payload) => {
          status = code;
          body = payload as Record<string, unknown>;
        },
        readBody: async () => rawBody,
      };
      const res = await routes(ctx);
      expect(res).not.toBe(PASS);
      return { status, body };
    };

    const badKind = await invoke("POST", "/api/task-board", JSON.stringify({ kind: "thread", title: "Missing origin" }));
    expect(badKind.status).toBe(400);

    const badJson = await invoke("PATCH", "/api/task-board/t1", "{not-json");
    expect(badJson.status).toBe(400);

    // Seed thread row with customTitle + pinned
    await invoke("POST", "/api/task-board", JSON.stringify({ kind: "thread", originThreadId: "t1", title: "Pinned Title", pinned: true }));
    // Re-POST omitting title/pinned must preserve them
    await invoke("POST", "/api/task-board", JSON.stringify({ kind: "thread", originThreadId: "t1" }));
    const rowAfter = listTaskBoardRows(db).find((r) => r.id === "t1");
    expect(rowAfter?.customTitle).toBe("Pinned Title");
    expect(rowAfter?.pinned).toBe(true);

    // PATCH must ignore arbitrary numeric archivedAt timestamps
    await invoke("PATCH", "/api/task-board/t1", JSON.stringify({ archivedAt: 12345 }));
    const rowAfterArchive = listTaskBoardRows(db).find((r) => r.id === "t1");
    expect(rowAfterArchive?.archivedAt).toBeNull();

    for (const clear of [null, "", " \t"]) {
      await invoke("PATCH", "/api/task-board/t1", JSON.stringify({ title: "Legacy title" }));
      const reset = await invoke("PATCH", "/api/task-board/t1", JSON.stringify({ customTitle: clear }));
      expect(reset.body.item).toMatchObject({ customTitle: null, pinned: true });
      const fetched = await invoke("GET", "/api/task-board");
      expect(fetched.body.items).toEqual([expect.objectContaining({ title: "T1", customTitle: null, pinned: true })]);
    }
  });
});

describe("dynamic task board", () => {
  it("moves from small talk to the real request and ignores acknowledgements and attachment wrappers", () => {
    const board = boardFixture("早安");
    for (const text of ["早安", "你好！", "好嘞", "1", "？", "👋🏻", "{{sticker:preset_ok}}", "@示例助手"]) {
      board.append("user", text);
    }
    expect(board.read().title).toBe("对话任务");
    board.append("user", '[From 用户 · their own request]\n早安！帮我**更新图书目录**。列表要显示书名和作者。 <attached-image path="/tmp/shot.png" /> <attached-file name="spec.md" /> https://example.test/' + "X".repeat(80));
    board.append("user", "收到");
    const item = board.read();
    expect(item.title).toBe("更新图书目录");
    expect(item.taskBrief).toContain("列表要显示书名和作者");
    expect(item.taskBrief).not.toMatch(/\[From|attached-|https:|\*\*|早安|收到/u);
    expect(item.progressText).toBe("@示例助手 正在执行：更新图书目录");
    expect(item.summary).toBe(item.progressText);
    expect(item.progressStep).toBeNull();
  });

  it("keeps the default main conversation readable when there is no task record", () => {
    const board = boardFixture();
    board.append("user", "示例助手");
    expect(board.read().title).toBe("对话任务");
    board.append("user", "部署图书借阅页面");
    expect(board.read()).toMatchObject({
      title: "部署图书借阅页面",
      taskBrief: "任务目标：部署图书借阅页面",
    });
  });

  it.each([
    ["截图错误怎么办", "已检查页面。\n\n### 1. 核心报错原因\nCatalog 后端返回 401 Unauthorized。\n\n### 下一步\n重新授权。"],
    ["图片的提示怎么处理？", "**Catalog 后端返回 401 Unauthorized。**\n\n请检查授权。"],
  ])("uses the diagnosis when a screenshot question is vague (%s)", (question, reply) => {
    const board = boardFixture("好了");
    const request = board.append("user", question + ' <attached-image name="catalog.png" />');
    board.append("bot", "我先看看。", { requestMessageId: request.id });
    board.append("bot", reply, { requestMessageId: request.id, turnSucceeded: true });
    board.assign("done", { status: "completed", text: question, createdAt: request.at });
    board.setBusy(false);
    expect(board.read().title).toBe("排查报错：Catalog 后端返回 401 Unauthorized");
    expect(board.read().taskBrief).toContain(question);
  });

  it("uses a concrete delegated title and reads the current specialist step", () => {
    const board = boardFixture("好了");
    board.append("user", "这个问题怎么解决");
    board.assign("root", { status: "waiting" });
    board.assign("child", {
      rootId: "root", parentId: "root", botId: "ops", threadId: "ops", text: "核查 Catalog 日志",
    });
    expect(board.read()).toMatchObject({
      title: "Catalog 401 授权错误",
      taskBrief: expect.stringContaining("@校对员 负责核查 Catalog 日志"),
      progressStep: { completed: 0, total: 1 },
    });
    board.append("bot", "**正在比对**两次请求的授权状态。", {}, "ops");
    expect(board.read().progressText).toContain("正在比对两次请求的授权状态");
    board.deps.isThreadVisible = (_, threadId) => threadId !== "ops";
    expect(board.read()).toMatchObject({
      title: "这个问题怎么解决",
      assignees: [],
      progressStep: null,
    });
  });

  it("keeps follow-ups with the same task and drops old assignments and replies when the task changes", () => {
    const board = boardFixture("部署图书目录");
    const old = board.append("user", "部署图书目录");
    const oldRoot = board.assign("old-root", { origin: { kind: "user", request: old.text! }, status: "waiting" });
    const child = board.assign("old-child", {
      rootId: oldRoot.id, parentId: oldRoot.id, botId: "ops", threadId: "ops", status: "completed",
    });
    board.append("bot", "要部署到哪个区域？", { requestMessageId: old.id });
    board.append("user", "Italy North (Turin)");
    expect(board.read().title).toBe("部署图书目录");
    expect(board.read().taskBrief).toContain("Italy North (Turin)");
    board.append("user", "另外再补一份一键回滚脚本。");
    expect(board.read().title).toBe("部署图书目录");
    expect(board.read().taskBrief).toContain("一键回滚脚本");
    expect(board.read().progressStep).toEqual({ completed: 1, total: 1 });

    const fresh = board.append("user", "生成本月流量报表。仅包含生产域名。");
    board.assign("new-root", { origin: { kind: "user", request: fresh.text! }, status: "completed" });
    oldRoot.lastProgressAt = child.lastProgressAt = fresh.at + 200;
    board.append("bot", "报表已导出，包含生产域名。\n\n其余细节。", { requestMessageId: fresh.id });
    board.append("bot", "目录部署完成。", { requestMessageId: old.id });
    board.setBusy(false);
    expect(board.read()).toMatchObject({
      title: "生成本月流量报表",
      taskBrief: "生成本月流量报表。 仅包含生产域名。",
      progressText: "报表已导出，包含生产域名。",
      assignees: [],
      progressStep: null,
      phase: "completed",
    });
  });

  it("updates queued, running, waiting, verifying and completed phases with Chinese progress", () => {
    const board = boardFixture();
    board.append("user", "核验发布包");
    const root = board.assign("root", { status: "waiting" });
    const child = board.assign("check", {
      rootId: root.id, parentId: root.id, botId: "ops", threadId: "ops", status: "queued", text: "执行包体校验",
    });
    expect(board.read()).toMatchObject({
      phase: "queued", progressText: "@校对员 排队等待执行：执行包体校验", progressStep: { completed: 0, total: 1 },
    });
    child.status = "running";
    expect(board.read()).toMatchObject({ phase: "running", progressText: "@校对员 正在执行：执行包体校验" });
    child.status = "waiting";
    child.question = "Waiting on the person: provide 样例书单; sign in to Catalog";
    expect(board.read()).toMatchObject({
      phase: "needs_input", progressText: "待你确认/补充：提供样例书单、登录 Catalog",
    });
    child.status = "completed";
    expect(board.read()).toMatchObject({
      phase: "verifying", progressText: "专员已交卷，@示例助手 正在核验汇总。", progressStep: { completed: 1, total: 1 },
    });
    root.status = "completed";
    board.setBusy(false);
    board.append("bot", "**已完成包校验**，签名一致。 {{sticker:preset_ok}}\n\n其余细节。");
    expect(board.read()).toMatchObject({
      phase: "completed", progressText: "已完成包校验，签名一致。", summary: "已完成包校验，签名一致。",
    });
  });

  it("uses an open card's own detail and dismisses that detail when the card closes", () => {
    const board = boardFixture();
    board.append("user", "检查数据库管理面板");
    board.assign("root", { status: "completed" });
    board.setBusy(false);
    board.setWaiting(true);
    const row = board.append("bot", "", {
      kind: "secret", secret: { label: "数据库访问凭证" } as Message["secret"],
    });
    expect(board.read()).toMatchObject({ phase: "needs_input", progressText: "待你确认/补充：数据库访问凭证" });
    row.secret!.provided = true;
    board.setWaiting(false);
    expect(board.read()).toMatchObject({ phase: "completed", progressText: "任务已完成。" });
  });

  it.each([
    ["No activity for 20 minutes — the turn was stopped. No tool calls were seen before it stopped.", "执行已停止：20 分钟无活动，期间未调用工具。"],
    ["The Local VM desktop failed to start: Command failed: podman exec ENOENT", "本地虚拟机桌面启动失败：命令执行失败 · podman exec ENOENT"],
    ["The request timed out (ETIMEDOUT).", "执行超时：The request timed out (ETIMEDOUT)"],
  ])("renders a terminal error with a readable status (%s)", (cause, progressText) => {
    const board = boardFixture();
    board.append("user", "检查开发环境");
    board.assign("root", { status: "failed" });
    board.append("bot", "", { kind: "activity", tool: failedTurnTool(cause) });
    board.setBusy(false);
    expect(board.read()).toMatchObject({ phase: "failed", status: "needs_input", progressText, summary: progressText });
  });

  it("prefers the active branch, bounds fallback history and strips scheduled routine wrappers", () => {
    const board = boardFixture("示例助手");
    board.append("user", '[Scheduled routine "每日发布复核" — do this now:]\nTrigger id: release-check\n核验产物签名并整理结果。');
    const abandoned = board.append("user", "部署废弃分支");
    board.messages.pop();
    let limit: number | undefined;
    board.deps.store.messagesTail = (_threadId, count) => { limit = count; return { messages: [abandoned] }; };
    expect(board.read()).toMatchObject({
      title: "每日发布复核",
      taskBrief: "每日发布复核 核验产物签名并整理结果。",
    });
    expect(limit).toBeUndefined();
    delete board.deps.store.activePath;
    expect(board.read().title).toBe("部署废弃分支");
    expect(limit).toBe(40);
  });

  it("preserves original task across multi-clause approvals, go-ahead replies, Stopped by user, and NOTHING NEW", () => {
    const board = boardFixture("早安");
    board.append("user", "早安");
    const req = board.append("user", "有没有按作者检索图书的功能，能按年份排序吗");
    board.append("bot", "这次用样例书单还是公开目录？", { requestMessageId: req.id });
    board.append("user", "使用样例书单，保留书名和年份两列，开始吧");
    board.append("user", "可以，没问题");
    const root = board.assign("root-x", { status: "waiting", origin: { kind: "user", request: req.text! } });
    board.assign("child-index", { rootId: root.id, parentId: root.id, botId: "ops", threadId: "ops", text: "先仔细阅读目录说明，按规格书验证作者检索和排序" });
    const item = board.read();
    expect(item.title).toBe("Catalog 401 授权错误");
    expect(item.taskBrief).toContain("按作者检索图书");
    expect(item.taskBrief).toContain("使用样例书单");
    expect(item.taskBrief).toContain("@校对员 负责Catalog 401 授权错误");

    // Stopped by user & NOTHING NEW
    const b2 = boardFixture();
    b2.append("user", "核对图书目录");
    b2.assign("r2", { status: "failed" });
    b2.append("bot", "", { kind: "activity", tool: failedTurnTool("Stopped by user") });
    b2.setBusy(false);
    expect(b2.read().progressText).toBe("已由你手动停止。");

    const b3 = boardFixture();
    b3.append("user", '[Scheduled routine "自动验收" — do this now:]\n检查线上健康状态');
    b3.assign("r3", { status: "completed" });
    b3.append("bot", "NOTHING NEW");
    b3.setBusy(false);
    expect(b3.read().progressText).toBe("例行检查已完成，暂无新异常。");
  });

  it("bounds text lengths and keeps manual notes independent", () => {
    const board = boardFixture();
    board.append("user", "检查" + "所有后端接口描述".repeat(30));
    const item = board.read();
    expect(item.title.length).toBeLessThanOrEqual(36);
    expect(item.taskBrief.length).toBeLessThanOrEqual(140);
    expect(item.progressText.length).toBeLessThanOrEqual(150);
    const row = upsertTaskBoardRow(board.deps.db(), { kind: "manual", customTitle: "核对清单", manualNote: "自定义说明" });
    expect(board.read(row.id)).toMatchObject({
      phase: "manual", progressText: "手动待办，等待处理。", manualNote: "自定义说明", progressStep: null,
    });
    upsertTaskBoardRow(board.deps.db(), { id: row.id, completedAt: Date.now() });
    expect(board.read(row.id)).toMatchObject({ phase: "completed", progressText: "手动待办已完成。" });
  });
});

it("backfills a project and its specialists, retains the assignment tree, and appends Chief iterations only once", () => {
  const f = boardFixture("Permanent workspace");
  const [chief, ops] = f.deps.store.bots;
  Object.assign(chief!, { chiefOfStaff: true, singleWindowMode: true, pinnedMainThreadId: "main" });
  const lead: BotRecord = { ...ops!, id: "lead", name: "Project Lead", title: "Delivery Coordinator", threadId: "release-123456789",
    tasks: [{ threadId: "release-123456789", title: "发布 v1.2.3", resumeCursors: {}, createdAt: 100,
      openedBy: { botId: chief!.id, name: chief!.name, threadId: "main", at: 100 } },
    { threadId: "old-release", title: "旧版交付", resumeCursors: {}, createdAt: 80 }] };
  const qa: BotRecord = { ...ops!, id: "qa", name: "审核员", threadId: "qa",
    tasks: [{ threadId: "qa", title: "验收结果", resumeCursors: {}, createdAt: 400 }] };
  f.deps.store.bots.push(lead, qa);
  ops!.tasks![0]!.openedBy = { botId: lead.id, name: lead.name, threadId: lead.threadId, at: 300 };
  f.append("user", "你好呀", {}, "main");
  f.append("user", "交付旧版本", { at: 80 }, "old-release");
  f.append("bot", "已交付旧版本", { at: 90 }, "old-release");
  f.assign("source", { status: "running", createdAt: 150 });
  const assignment = f.assign("lead-round-1", { rootId: "source", parentId: "source", threadId: lead.threadId,
    botId: lead.id, status: "running", createdAt: 200, lastProgressAt: 600,
    text: "实现 v1.2.3",
    requestSnapshot: { verbatimText: "原话一\n可以", sourceThreadId: "main" } });
  f.assign("ops-1", { rootId: "source", parentId: assignment.id, threadId: "ops",
    botId: ops!.id, status: "completed", createdAt: 300, lastProgressAt: 450, result: "已交卷" });
  f.assign("qa-1", { rootId: "source", parentId: "ops-1", threadId: "qa",
    botId: qa.id, status: "completed", createdAt: 400, lastProgressAt: 500 });
  const board = () => buildTaskBoard(f.deps, adminAuth as never, 1_000);
  const get = () => board().items.find(item => item.leadThreadId === lead.threadId)!;
  expect(board().items.map(item => item.kind)).toEqual(["project", "project"]);
  expect(get()).toMatchObject({
    id: "proj_release123456789", kind: "project", phase: "verifying", versionTag: "v1.2.3",
    chiefMainThreadId: "main", verbatimRequest: "原话一\n可以", progressStep: { total: 2, completed: 2 },
    assignees: [
      { role: "lead", depth: 0, assignmentId: assignment.id },
      { role: "specialist", depth: 1, assignmentId: "ops-1", parentAssignmentId: assignment.id },
      { role: "specialist", depth: 2, assignmentId: "qa-1", parentAssignmentId: "ops-1" },
    ],
  });
  const liveHandoffs = f.deps.handoffs;
  f.deps.handoffs = () => [];
  expect(get().assignees.map(person => [person.threadId, person.depth, person.parentAssignmentId]))
    .toEqual([[lead.threadId, 0, null], ["ops", 1, assignment.id], ["qa", 2, "ops-1"]]);
  f.deps.handoffs = liveHandoffs;
  assignment.status = "completed";
  expect(get().status).toBe("completed");
  expect(get().iterations).toHaveLength(1);
  f.assign("source-2", { status: "running", createdAt: 800 });
  f.assign("lead-round-2", { rootId: "source-2", parentId: "source-2", threadId: lead.threadId, botId: lead.id,
    status: "queued", createdAt: 801, requestSnapshot: { verbatimText: "追加迁移回归", sourceThreadId: "main" } });
  expect(get()).toMatchObject({ status: "active", phase: "queued", completedAt: null, iterations: [
    { round: 1, requestedAt: 200, completedAt: 600 },
    { round: 2, requestedAt: 801, userPrompt: "追加迁移回归" },
  ] });
  expect(get().iterations).toHaveLength(2);
});

it("reads and edits a project by lead thread and keeps deletion across historical backfill", async () => {
  const f = boardFixture("Permanent workspace");
  const [chief, specialist] = f.deps.store.bots;
  Object.assign(chief!, { singleWindowMode: true, pinnedMainThreadId: "main" });
  Object.assign(specialist!, { name: "Project Lead" });
  f.append("user", "核验发版项目", {}, "ops");
  const routes = createTaskBoardRoutes({ ...f.deps, cloudThreadRefusal: () => null, broadcast: () => {} });
  const call = (method: string, id: string, body?: unknown) => routes({
    path: `/api/task-board/${id}`, method, auth: adminAuth, readBody: async () => body,
    json: (_res: unknown, status: number, data: unknown) => ({ status, data }),
  } as unknown as RouteContext);
  expect(await call("GET", "ops")).toMatchObject({ status: 200, data: { item: { kind: "project", leadThreadId: "ops" } } });
  expect(await call("PATCH", "ops", { customTitle: "发版项目", pinned: true, versionTag: "v2.0.0",
    verificationSummary: "隔离环境通过", manualNote: "保留说明", completedAt: 400 })).toMatchObject({
    status: 200, data: { item: { customTitle: "发版项目", versionTag: "v2.0.0", verificationSummary: "隔离环境通过", completedAt: 400 } },
  });
  expect(await call("DELETE", "proj_ops")).toMatchObject({ status: 200 });
  expect(await call("GET", "ops")).toMatchObject({ status: 404 });
  expect(buildTaskBoard(f.deps, adminAuth as never).items).toEqual([]);
});

it("purges an empty default lead thread without dismissing future requests", () => {
  const f = boardFixture();
  const [chief, lead] = f.deps.store.bots;
  chief!.singleWindowMode = true;
  lead!.name = "Project Lead";
  lead!.tasks![0]!.title = "New thread";
  const db = f.deps.db();
  const board = () => buildTaskBoard(f.deps, adminAuth as never);
  expect(board().items).toEqual([]);

  db.prepare(`INSERT INTO task_projects (id, slug, title, lead_bot_id, lead_thread_id, created_at, updated_at)
    VALUES ('proj_ops', 'new-thread', 'New thread', 'ops', 'ops', 100, 100)`).run();
  upsertTaskBoardRow(db, { id: "ops", kind: "thread", originThreadId: "ops", publisherBotId: "ops" });
  f.append("user", "  ", {}, "ops");
  expect(board().items).toEqual([]);
  expect(getTaskProjectRow(db, "proj_ops")).toBeNull();
  expect(dismissedTaskProjectThreads(db).has("ops")).toBe(false);

  f.append("user", "", { attachments: [{ kind: "file", path: "/tmp/fixture-brief.md", name: "brief.md", mime: "text/markdown" }] }, "ops");
  expect(board().items).toMatchObject([{ id: "proj_ops", kind: "project", title: "项目", projectSlug: "ops" }]);
});

it("keeps self-opened lead threads on the parent project even when they have a self-handoff", () => {
  const f = boardFixture();
  const [chief, lead] = f.deps.store.bots;
  chief!.singleWindowMode = true;
  lead!.name = "Project Lead";
  const child = { ...lead!.tasks![0]!, threadId: "aux", title: "辅助检查",
    openedBy: { botId: "ops", name: "Project Lead", threadId: "ops", at: Date.now() } };
  lead!.tasks!.push(child);
  f.append("user", "检查日志", {}, "ops");
  f.append("user", "收集结果", {}, "aux");
  const parent = f.assign("lead-source", { botId: "ops", threadId: "ops", status: "completed" });
  f.assign("aux-work", { rootId: parent.id, parentId: parent.id, botId: "ops", threadId: "aux", status: "completed" });
  const db = f.deps.db();
  db.prepare(`INSERT INTO task_projects (id, slug, title, lead_bot_id, lead_thread_id, task_brief, created_at, updated_at)
    VALUES ('proj_aux', 'aux', '辅助检查', 'ops', 'aux', '收集结果', 100, 100)`).run();
  const board = buildTaskBoard(f.deps, adminAuth as never);
  expect(board.items).toMatchObject([{ id: "proj_ops", kind: "project", status: "completed", assignees: [
    { role: "lead", threadId: "ops" },
    { role: "specialist", threadId: "aux", parentAssignmentId: "lead-source" },
  ] }]);
  expect(getTaskProjectRow(db, "proj_aux")).toBeNull();

  const opened = f.append("bot", "打开辅助线程", { kind: "activity",
    threadRef: { botId: "ops", threadId: "aux-opened", title: "辅助记录" } }, "ops");
  const otherRequest = f.append("user", "先核对发布物", { at: opened.at - 1 }, "other-project");
  lead!.tasks!.push(
    { ...child, threadId: "other-project", openedBy: undefined, createdAt: otherRequest.at },
    { ...child, threadId: "aux-opened", createdAt: opened.at, updatedAt: opened.at + 2,
      openedBy: { botId: "ops", name: "Project Lead", at: opened.at } },
  );
  f.append("user", "记录核验结果", {}, "aux-opened");
  f.append("bot", "核验完成", {}, "aux-opened");
  expect(buildTaskBoard(f.deps, adminAuth as never).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "proj_ops", assignees: expect.arrayContaining([expect.objectContaining({ threadId: "aux-opened" })]) }),
    expect.objectContaining({ id: "proj_otherproject", assignmentCount: 0 }),
  ]));
});

it("waits for overlapping project rounds and repairs persisted completion from the round that finished last", () => {
  const f = boardFixture("Permanent workspace");
  const [chief, lead] = f.deps.store.bots;
  Object.assign(chief!, { chiefOfStaff: true, singleWindowMode: true, pinnedMainThreadId: "main" });
  lead!.name = "Project Lead";
  lead!.tasks![0]!.createdAt = 100;
  f.deps.store.bots.push({ ...lead!, id: "qa", name: "审核员", threadId: "qa",
    tasks: [{ threadId: "qa", title: "终验", resumeCursors: {}, createdAt: 350 }] });
  const db = f.deps.db();
  const read = () => buildTaskBoard(f.deps, adminAuth as never, 1_000).items.find(item => item.id === "proj_ops");
  const dispatch = (round: number, createdAt: number, fields: Partial<HandoffView>) => {
    const source = f.assign(`source-${round}`, { createdAt });
    return f.assign(`round-${round}`, { botId: "ops", threadId: "ops", rootId: source.id, parentId: source.id,
      createdAt, text: `第 ${round} 轮`, ...fields });
  };
  dispatch(1, 150, { status: "completed", lastProgressAt: 200, result: "第一轮完成" });
  expect(read()?.completedAt).toBe(200);
  const second = dispatch(2, 300, { status: "running", lastProgressAt: 340 });
  const third = dispatch(3, 400, { status: "completed", lastProgressAt: 500, result: "阶段确认" });
  const qa = f.assign("qa-work", { botId: "qa", threadId: "qa", rootId: second.rootId, parentId: second.id,
    createdAt: 350, lastProgressAt: 375 });
  expect(read()).toMatchObject({ status: "active", completedAt: null, assignees: [
    { assignmentId: second.id, state: "running" }, { assignmentId: qa.id, state: "running" },
  ] });

  const result = "终验通过，三轮回归均已核对";
  Object.assign(second, { status: "completed", lastProgressAt: 650, result });
  expect(read()).toMatchObject({ status: "active", phase: "running", completedAt: null });
  Object.assign(qa, { status: "completed", lastProgressAt: 615 });
  f.deps.threadBusy = (_, threadId) => threadId === "ops";
  expect(read()).toMatchObject({ status: "active", completedAt: null });
  f.deps.threadBusy = () => false;
  expect(read()).toMatchObject({ status: "completed", progressText: result, summary: result, completedAt: 650, iterations: [
    { round: 1, completedAt: 200 }, { round: 2, completedAt: 650, summary: result },
    { round: 3, completedAt: 500, summary: third.result },
  ] });

  const saved = getTaskProjectRow(db, "proj_ops")!;
  upsertTaskProjectRow(db, { ...saved, completedAt: 500, updatedAt: 500, assignees: [
    { ...saved.assignees[0]!, summary: third.result, lastActivityAt: 500 }, ...saved.assignees.slice(1),
  ] });
  f.deps.handoffs = () => [];
  expect(read()).toMatchObject({ status: "completed", completedAt: 650, summary: result });
  expect(getTaskProjectRow(db, "proj_ops")).toMatchObject({ completedAt: 650, updatedAt: 650,
    assignees: [{ summary: result, lastActivityAt: 650 }, expect.anything()] });
});

it("archives only visible unpinned completed items and reactivates a project when another round arrives", async () => {
  const f = boardFixture("Permanent workspace");
  const [chief, lead] = f.deps.store.bots;
  Object.assign(chief!, { chiefOfStaff: true, singleWindowMode: true, pinnedMainThreadId: "main" });
  lead!.name = "Project Lead";
  const now = Date.now();
  const old = now - 25 * 60 * 60_000;
  const leadTask = lead!.tasks![0]!;
  lead!.tasks!.push({ ...leadTask, threadId: "old-project", title: "旧项目", createdAt: old - 2_000, updatedAt: old });
  f.append("user", "办理旧项目", { at: old - 1_000 }, "old-project");
  f.append("bot", "旧项目交付完成", { at: old }, "old-project");
  const source = f.assign("source");
  f.assign("round-1", { botId: "ops", threadId: "ops", rootId: source.id, parentId: source.id, status: "completed", result: "已通过" });
  f.assign("thread-1", { threadId: "report", status: "completed", lastProgressAt: now + 5_000 });
  f.assign("thread-hidden", { threadId: "hidden", status: "completed" });
  const db = f.deps.db();
  upsertTaskBoardRow(db, { id: "done", kind: "manual", customTitle: "核对完成", completedAt: now });
  upsertTaskBoardRow(db, { id: "pinned", kind: "manual", customTitle: "保留置顶", pinned: true, completedAt: now });
  const events: unknown[] = [];
  const routes = createTaskBoardRoutes({ ...f.deps, cloudThreadRefusal: (_, id) => id === "hidden" ? "Private" : null,
    broadcast: event => events.push(event) });
  const call = (method: string, path = "/api/task-board") => routes({ path, method, auth: adminAuth,
    json: (_res: unknown, status: number, data: unknown) => ({ status, data }),
  } as unknown as RouteContext);
  const archive = "/api/task-board/archive-completed";
  expect(requiredScope("POST", archive)).toBe("client");
  expect(await call("GET", "/api/task-board/old-project")).toMatchObject({ status: 200, data: {
    item: { status: "archived", archivedAt: old, progressText: "旧项目交付完成" },
  } });
  expect(getTaskProjectRow(db, "proj_oldproject")?.archivedAt).toBeNull();
  expect(await call("POST", archive)).toMatchObject({ status: 200, data: {
    ok: true, archivedCount: 3, archivedIds: expect.arrayContaining(["proj_ops", "report", "done"]),
    counts: { active: 0, needsInput: 0, completed: 1, archived: 4 },
    items: expect.arrayContaining([expect.objectContaining({ id: "pinned", status: "completed" })]),
  } });
  expect(getTaskBoardRow(db, "report")?.archivedAt).toBe(now + 5_000);
  expect(getTaskBoardRow(db, "done")).toMatchObject({ originThreadId: null, completedAt: now, archivedAt: expect.any(Number) });
  expect(getTaskBoardRow(db, "hidden")).toBeNull();
  expect(getTaskProjectRow(db, "proj_ops")?.archivedAt).toBeGreaterThanOrEqual(now);
  expect(await call("POST", archive)).toMatchObject({ data: { archivedCount: 0, archivedIds: [] } });
  expect(events).toEqual([{ kind: "task_board.updated", at: expect.any(Number) }]);

  const nextSource = f.assign("source-2");
  f.assign("round-2", { botId: "ops", threadId: "ops", rootId: nextSource.id, parentId: nextSource.id, status: "queued" });
  expect(await call("GET", "/api/task-board/proj_ops")).toMatchObject({ data: {
    item: { status: "active", phase: "queued", archivedAt: null, completedAt: null },
  } });
  expect(getTaskProjectRow(db, "proj_ops")?.archivedAt).toBeNull();
});

it("keeps projects beyond the recent-completed limit in the archived list", async () => {
  const f = boardFixture();
  const [chief, lead] = f.deps.store.bots;
  chief!.singleWindowMode = true;
  lead!.name = "Project Lead";
  lead!.tasks = Array.from({ length: 41 }, (_, index) => {
    const threadId = `release-${index}`;
    const request = f.append("user", "验证交付", {}, threadId);
    const result = f.append("bot", "交付通过", {}, threadId);
    return { threadId, title: `交付 ${index}`, resumeCursors: {}, createdAt: request.at, updatedAt: result.at };
  });
  const board = buildTaskBoard(f.deps, adminAuth as never);
  expect(board.counts).toMatchObject({ completed: 40, archived: 1 });
  expect(board.items.at(-1)).toMatchObject({ status: "archived", kind: "project", leadThreadId: "release-0" });
  expect(getTaskProjectRow(f.deps.db(), "proj_release0")?.archivedAt).toBeNull();
  const routes = createTaskBoardRoutes({ ...f.deps, cloudThreadRefusal: () => null, broadcast: () => {} });
  const archivedAll = await routes({
    path: "/api/task-board/archive-completed",
    method: "POST",
    auth: adminAuth,
    json: (_res: unknown, status: number, data: unknown) => ({ status, data }),
  } as unknown as RouteContext);
  expect(archivedAll).toMatchObject({ status: 200, data: { archivedCount: 41, counts: { completed: 0, archived: 41 } } });
  const archivedAt0 = getTaskProjectRow(f.deps.db(), "proj_release0")?.archivedAt ?? 0;
  expect(archivedAt0).toBeGreaterThan(0);

  // Direct 1:1 follow-up message in archived project thread wakes it back up
  const followAt = archivedAt0 + 5_000;
  f.append("user", "再补一个直接迭代细节", { at: followAt, requestPending: true }, "release-0");
  lead!.tasks![0]!.updatedAt = followAt;
  const woke = buildTaskBoard(f.deps, adminAuth as never, followAt + 100);
  expect(woke.items.find(i => i.id === "proj_release0")).toMatchObject({ status: "active", archivedAt: null, completedAt: null });
  expect(getTaskProjectRow(f.deps.db(), "proj_release0")?.archivedAt).toBeNull();
});


describe("Claude review hardening regressions (task-board & task-projects)", () => {
  it("preserves stored projects on GET when lead bot is renamed and env DORO_PROJECT_LEAD_ID is unset", () => {
    const f = boardFixture();
    const [chief, lead] = f.deps.store.bots;
    chief!.singleWindowMode = true;
    lead!.name = "改名后的总管";
    lead!.title = "自定义角色";
    const db = f.deps.db();
    db.prepare(`INSERT INTO task_projects (id, slug, title, custom_title, manual_note, lead_bot_id, lead_thread_id, iterations_json, created_at, updated_at)
      VALUES ('proj_keep', 'keep', '旧项目', '我的定制标题', '重要备注', 'ops', 'ops', '[{"round":1,"requestedAt":100,"userPrompt":"需求"}]', 100, 100)`).run();
    const board = buildTaskBoard(f.deps, adminAuth as never);
    expect(board.items.some((i) => i.id === "proj_keep" && i.customTitle === "我的定制标题")).toBe(true);
    expect(getTaskProjectRow(db, "proj_keep")?.manualNote).toBe("重要备注");
  });

  it("never physically deletes project rows with user fields on GET even if the lead thread disappears", () => {
    const f = boardFixture();
    const db = f.deps.db();
    db.prepare(`INSERT INTO task_projects (id, slug, title, custom_title, verification_summary, lead_bot_id, lead_thread_id, created_at, updated_at)
      VALUES ('proj_orphan', 'orphan', '归档项目', '不能删', '已验', 'deleted-bot', 'deleted-thread', 100, 100)`).run();
    const board = buildTaskBoard(f.deps, adminAuth as never);
    expect(board.items.some((i) => i.id === "proj_orphan")).toBe(false);
    expect(getTaskProjectRow(db, "proj_orphan")?.customTitle).toBe("不能删");
  });

  it("isolates single-card failures so one bad thread does not crash GET /api/task-board", () => {
    const f = boardFixture();
    f.append("user", "正常任务");
    f.assign("r-good", { threadId: "t-good", status: "completed" });
    f.assign("r-bad", { threadId: "t-bad", status: "completed" });
    const origActivePath = f.deps.store.activePath!;
    f.deps.store.activePath = (threadId: string) => {
      if (threadId === "t-bad") throw new Error("corrupt transcript");
      return origActivePath(threadId);
    };
    const board = buildTaskBoard(f.deps, adminAuth as never);
    expect(board.items.some((i) => i.originThreadId === "t-good")).toBe(true);
  });

  it("expires stale failed cards after 24h and never counts Stopped by user as needs_input", () => {
    const now = Date.now();
    const f = boardFixture();
    f.append("user", "手动停止的任务");
    f.assign("r-stop", { status: "failed", createdAt: now - 1000, lastProgressAt: now - 1000 });
    f.append("bot", "", { kind: "activity", tool: failedTurnTool("Stopped by user"), at: now - 500 });
    f.setBusy(false);
    const stoppedItem = f.read();
    expect(stoppedItem.status).toBe("completed");
    expect(stoppedItem.phase).toBe("completed");
    expect(stoppedItem.progressText).toBe("已由你手动停止。");

    const f2 = boardFixture();
    const oldAt = now - 30 * 3600_000;
    f2.append("user", "过期失败任务", { at: oldAt });
    f2.assign("r-old-fail", { status: "failed", createdAt: oldAt, lastProgressAt: oldAt });
    f2.append("bot", "", { kind: "activity", tool: failedTurnTool("network timeout"), at: oldAt + 10 });
    f2.setBusy(false);
    const board2 = buildTaskBoard(f2.deps, adminAuth as never, now);
    expect(board2.items).toEqual([]);
  });

  it("rejects PATCH specPath outside allowed project directories with 400", async () => {
    const f = boardFixture();
    const [chief, lead] = f.deps.store.bots;
    chief!.singleWindowMode = true;
    lead!.name = "Project Lead";
    f.append("user", "做一个功能", {}, "ops");
    buildTaskBoard(f.deps, adminAuth as never);
    const routes = createTaskBoardRoutes({
      ...f.deps,
      cloudThreadRefusal: () => null,
      broadcast: () => {},
    });
    let statusCode = 0;
    let payload: unknown;
    await routes({
      req: {} as never,
      res: {} as never,
      method: "PATCH",
      path: "/api/task-board/proj_ops",
      url: new URL("http://localhost/api/task-board/proj_ops"),
      auth: adminAuth as never,
      json: (_res: unknown, status: number, body: unknown) => { statusCode = status; payload = body; },
      readBody: async () => JSON.stringify({ specPath: "/etc/passwd.md" }),
    } as never);
    expect(statusCode).toBe(400);
    expect(payload).toMatchObject({ error: expect.stringContaining("specPath") });
  });
});

it("shares the raw activity snapshot across task board loops and refreshes on the next build", () => {
  const f = boardFixture();
  f.setBusy(false);
  const root = f.assign("r");
  const active = [root];
  let reads = 0;
  f.deps.boardActivity = () => ({ active, awaitingThreads: new Set(++reads === 1 ? ["main", "ops"] : []) });
  let passed: readonly HandoffView[] | undefined;
  f.deps.handoffs = options => (passed = options?.active) ?? [];
  const snap = buildTaskBoard(f.deps, adminAuth as never);
  expect(passed).toBe(active);
  expect(reads).toBe(1);
  expect(snap.items.filter(i => i.phase === "needs_input").map(i => i.id).sort()).toEqual(["main", "ops"]);
  expect(buildTaskBoard(f.deps, adminAuth as never).counts.needsInput).toBe(0);
  expect(reads).toBe(2);
});

it("keeps Unicode punctuation, emoji and placeholder filtering local to one board", () => {
  const f = boardFixture();
  f.append("user", "修复中文标题");
  f.append("user", "🐾【示例助手】🐾");
  f.append("user", "ＯＫ，收到！");
  expect(f.read().title).toBe("修复中文标题");
  f.deps.store.bots[0]!.name = "新名称";
  expect(f.read().title).toContain("示例助手");
});

it("handles long interior separators without changing title or progress", () => {
  const f = boardFixture();
  for (let i = 0; i < 8; i++) f.append("user", "检查日志" + "—".repeat(12_000) + "分隔");
  const item = f.read();
  expect(item.title).toBe("检查日志" + "—".repeat(31) + "…");
  expect(item.progressText).toContain("正在执行：检查日志");
});

it("uses raw waits in rooms and checks the current path only for card candidates", () => {
  const f = boardFixture();
  f.setBusy(false);
  f.deps.store.groups.push({
    id: "g", threadId: "room", name: "讨论", memberIds: ["chief"], defaultResponder: { kind: "mentions" },
    bulletin: "", unread: false, createdAt: 100,
  });
  const checked: string[] = [];
  f.deps.boardActivity = () => ({ active: [], awaitingThreads: new Set(["room"]), cardThreads: new Set(["ops"]) });
  f.deps.openPersonCard = id => { checked.push(id); return f.deps.store.activePath?.(id).some(m => m.kind === "options") ?? false; };
  const snap = buildTaskBoard(f.deps, adminAuth as never);
  expect(checked).toEqual(["ops"]);
  expect(snap.items.map(i => [i.id, i.phase])).toEqual([["room", "needs_input"]]);
});

describe("task board refresh", () => {
  const text = { kind: "message", threadId: "main", message: { kind: "text" } };

  it("ignores idle chat, patches and read receipts but refreshes a stored task", () => {
    const f = boardFixture("chat");
    f.setBusy(false);
    const affects = createTaskBoardRefreshFilter({ ...f.deps, hasThreadHandoffs: () => false });
    const bot = f.deps.store.bots[0]!;
    bot.unread = true;
    bot.tasks![0]!.updatedAt = Date.now();
    expect(affects(text)).toBe(false);
    expect(affects({ ...text, kind: "message.patch" })).toBe(false);
    expect(affects({ kind: "bot", bot })).toBe(false);
    upsertTaskBoardRow(f.deps.db(), { id: "main", kind: "thread", pinned: true });
    expect(affects(text)).toBe(true);
  });

  it("skips hidden main-window turns without looking up old assignments", () => {
    const f = boardFixture("chat");
    const bot = f.deps.store.bots[0]!;
    bot.singleWindowMode = true;
    const affects = createTaskBoardRefreshFilter({ ...f.deps, hasThreadHandoffs: () => { throw Error("history read"); } });
    expect(affects(text)).toBe(false);
    bot.tasks![0]!.busy = true;
    expect(affects({ kind: "bot", bot })).toBe(false);
    for (const type of ["turn.started", "turn.completed"]) {
      expect(affects({ kind: "runtime", event: { type, threadId: "main" } })).toBe(false);
    }
  });

  it("keeps handoff progress, task changes, waiting cards and live status", () => {
    const f = boardFixture("task");
    const affects = createTaskBoardRefreshFilter({ ...f.deps, hasThreadHandoffs: id => id === "ops" });
    expect(affects(text)).toBe(true);
    f.setBusy(false);
    expect(affects({ ...text, threadId: "ops" })).toBe(true);
    const bot = f.deps.store.bots[0]!;
    bot.tasks![0]!.title = "changed";
    expect(affects({ kind: "bot", bot })).toBe(true);
    expect(affects({ ...text, message: { kind: "options" } })).toBe(true);
    expect(affects({ kind: "request.closed" })).toBe(true);
    expect(affects({ kind: "runtime", event: { type: "turn.completed", threadId: "main" } })).toBe(true);
    expect(affects({ kind: "runtime", event: { type: "content.delta" } })).toBe(false);
  });

  it("yields to a queued immediate and preserves order and deduplication across batches", async () => {
    const f = boardFixture("test");
    const root = f.assign("a");
    const child = f.assign("b", { rootId: "a", parentId: "a", threadId: "ops", botId: "ops" });
    const tasks = Array.from({ length: 150 }, (_, i) => ({ threadId: String(i), title: "", createdAt: 1, resumeCursors: {} }));
    let elapsed = 0;
    let reads = 0;
    let firstYield = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    onTestFinished(() => clock.mockRestore());
    setImmediate(() => { firstYield = reads; });
    const rows = await collectTaskBoardHandoffs({
      active: () => [root], finishedSince: () => [root], inRoot: () => [root],
      inThread: () => {
        elapsed++;
        reads++;
        return [child];
      },
      node: id => id === root.id ? root : child,
    }, { bots: f.deps.store.bots, tasks: () => tasks }, f.deps.db(), Date.now());
    expect(firstYield).toBe(8);
    expect(reads).toBe(tasks.length);
    expect(rows).toEqual([root, child]);
  });

  it("keeps the snapshot, signature and visibility of a synchronous build", async () => {
    const f = boardFixture("test");
    f.append("user", "部署预览");
    const root = f.assign("root");
    const now = Date.now();
    for (const visible of [true, false]) {
      const deps = { ...f.deps, isThreadVisible: () => visible };
      const expected = buildTaskBoard(deps, adminAuth as never, now);
      const actual = await readTaskBoard({ ...deps, handoffs: async () => [root] }, adminAuth as never, now);
      expect(actual).toEqual(expected);
      expect(actual.items.length).toBe(visible ? 1 : 0);
      expect(taskBoardSignature(actual)).toBe(taskBoardSignature(expected));
    }
  });
});
