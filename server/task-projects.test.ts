import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

it("bounds UTF-8 excerpts and refuses symlinks that leave the permitted data directory", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "omb-project-spec-"));
  const dataDir = join(fixture, "data");
  mkdirSync(dataDir);
  vi.stubEnv("AGENT_DATA_DIR", dataDir);
  vi.resetModules();
  try {
    const { projectSpecExcerpt } = await import("./task-projects.ts");
    const projectsDir = join(dataDir, "projects", "demo");
    mkdirSync(projectsDir, { recursive: true });
    const spec = join(projectsDir, "spec.md");
    writeFileSync(spec, "规格细节".repeat(2500));
    chmodSync(spec, 0o600);
    const dataRootFile = join(dataDir, "memory.md");
    writeFileSync(dataRootFile, "private memory payload");
    const outside = join(fixture, "private.md");
    writeFileSync(outside, "private fixture payload");
    const escaped = join(projectsDir, "escaped.md");
    symlinkSync(outside, escaped);
    const relativeSymlink = join(projectsDir, "local.md");
    symlinkSync("spec.md", relativeSymlink);
    expect(projectSpecExcerpt(spec, 2400)).toHaveLength(2400);
    expect(projectSpecExcerpt(spec, 8000)).toHaveLength(8000);
    expect(projectSpecExcerpt(relativeSymlink, 8000)).toBe("规格细节".repeat(2000));
    expect(projectSpecExcerpt(dataRootFile, 8000)).toBe("");
    expect(projectSpecExcerpt(escaped, 8000)).toBe("");
    expect(projectSpecExcerpt(outside, 8000)).toBe("");
  } finally {
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("recognizes configured DORO_PROJECT_LEAD_ID and role titles without hardcoded IDs", async () => {
  vi.stubEnv("DORO_PROJECT_LEAD_ID", "00000000-0000-4000-8000-000000000003");
  try {
    const { isProjectLeadBot } = await import("./task-projects.ts");
    expect(isProjectLeadBot({ id: "00000000-0000-4000-8000-000000000003", name: "自定义代号", title: "" })).toBe(true);
    expect(isProjectLeadBot({ id: "other-id", name: "Project Lead", title: "" })).toBe(true);
    expect(isProjectLeadBot({ id: "other-id", name: "普通成员", title: "业务开发" })).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("collects task-board and project-lead handoffs via indexes without scanning old unrelated assignments", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { createCoordinator } = await import("./coordinator.ts");
  const { ensureTaskBoardTable, listTaskProjectRows, upsertTaskBoardRow } = await import("./task-board-db.ts");
  const { collectProjectLeadHandoffs, collectTaskBoardHandoffs } = await import("./task-board.ts");
  const { syncTaskProjects } = await import("./task-projects.ts");

  const dir = mkdtempSync(join(tmpdir(), "omb-project-indexed-"));
  const DAY = 24 * 60 * 60_000;
  let now = 10 * DAY;
  const coordinator = createCoordinator({
    dataDir: dir,
    now: () => now,
    log: () => {},
    host: {
      validate: () => undefined, busy: () => false, run: () => new Promise(() => {}),
      report() {}, changed() {}, park() {},
      names: () => ({ requester: "person", assignee: "bot", person: "person" }),
      levelOf: () => ({ level: "ask" }), chiefOf: () => false,
    },
  });
  const db = new DatabaseSync(":memory:");
  ensureTaskBoardTable(db);
  try {
    // 20 old (>48h) unrelated completed assignments on a routine thread
    now = 2 * DAY;
    for (let i = 0; i < 20; i++) {
      coordinator.beginTurn({ id: `old-${i}`, address: { botId: "routine-bot", threadId: "routine-thread" }, brief: `old ${i}`, level: "ask" });
      coordinator.endTurn(`old-${i}`, { ok: true, text: "done" });
    }
    // 1 old sticky thread card (>48h) pinned on task_board
    coordinator.beginTurn({ id: "sticky-root", address: { botId: "worker", threadId: "sticky-thread" }, brief: "pinned task", level: "ask" });
    coordinator.endTurn("sticky-root", { ok: true, text: "done" });
    upsertTaskBoardRow(db, { id: "sticky-thread", kind: "thread", publisherBotId: "worker", originThreadId: "sticky-thread", pinned: true });

    // 2 project lead threads: proj-1 (with specialist child) and proj-2 (sibling project)
    now = 3 * DAY;
    coordinator.beginTurn({ id: "chief-1", address: { botId: "chief", threadId: "chief-main" }, brief: "build proj 1", level: "ask" });
    const h1 = coordinator.enqueue({ botId: "chief", threadId: "chief-main" }, "chief-1", undefined, { botId: "lead", threadId: "lead-1" }, "Deliver proj 1").node;
    coordinator.tick();
    expect(coordinator.node(h1.id)?.status).toBe("running");
    coordinator.enqueue({ botId: "lead", threadId: "lead-1" }, h1.id, h1.id, { botId: "spec", threadId: "spec-1" }, "Implement backend");
    coordinator.beginTurn({ id: "chief-2", address: { botId: "chief", threadId: "chief-main" }, brief: "build proj 2", level: "ask" });
    coordinator.enqueue({ botId: "chief", threadId: "chief-main" }, "chief-2", undefined, { botId: "lead", threadId: "lead-2" }, "Deliver proj 2");

    // 1 recent completed assignment (<24h) and 1 live assignment
    now = 10 * DAY - 2 * 60 * 60_000;
    coordinator.beginTurn({ id: "recent-root", address: { botId: "worker", threadId: "recent-thread" }, brief: "recent work", level: "ask" });
    coordinator.endTurn("recent-root", { ok: true, text: "done" });
    now = 10 * DAY;
    coordinator.beginTurn({ id: "live-root", address: { botId: "worker", threadId: "live-thread" }, brief: "live work", level: "ask" });

    const bots = [
      { id: "chief", name: "Chief", title: "Chief of Staff", color: "#111", threadId: "chief-main", chiefOfStaff: true, singleWindowMode: true },
      { id: "lead", name: "Project Lead", title: "Project Lead", color: "#222", threadId: "lead-main" },
      { id: "spec", name: "专员", title: "Engineer", color: "#333", threadId: "spec-main" },
      { id: "worker", name: "Worker", title: "", color: "#444", threadId: "worker-main" },
    ];
    const tasksByBot: Record<string, Array<{ threadId: string; title: string; createdAt: number; updatedAt: number; openedBy?: { botId: string; threadId?: string; at: number } }>> = {
      chief: [],
      lead: [
        { threadId: "lead-1", title: "项目一", createdAt: 3 * DAY, updatedAt: 3 * DAY, openedBy: { botId: "chief", threadId: "chief-main", at: 3 * DAY } },
        { threadId: "lead-2", title: "项目二", createdAt: 3 * DAY, updatedAt: 3 * DAY, openedBy: { botId: "chief", threadId: "chief-main", at: 3 * DAY } },
      ],
      spec: [
        { threadId: "spec-1", title: "后端实现", createdAt: 3 * DAY + 10, updatedAt: 3 * DAY + 10, openedBy: { botId: "lead", threadId: "lead-1", at: 3 * DAY + 10 } },
      ],
      worker: [],
    };
    const fakeStore = {
      bots,
      bot: (id: string) => bots.find(b => b.id === id),
      tasks: (botId: string) => tasksByBot[botId] ?? [],
    } as never;

    const boardHandoffs = await collectTaskBoardHandoffs(coordinator, fakeStore, db, now);
    const boardIds = new Set(boardHandoffs.map(h => h.id));
    expect(boardIds.has("old-0")).toBe(false);
    expect(boardIds.has("old-19")).toBe(false);
    expect(boardIds.has("sticky-root")).toBe(true);
    expect(boardIds.has("recent-root")).toBe(true);
    expect(boardIds.has("live-root")).toBe(true);
    expect(boardIds.has("chief-1")).toBe(true);
    expect(boardIds.has(h1.id)).toBe(true);

    const projectDeps = {
      store: fakeStore,
      threadBusy: () => false,
      openPersonCard: () => false,
      awaitingThreads: new Set<string>(),
    };
    // Initial full sync creates both projects
    syncTaskProjects(projectDeps, db, boardHandoffs, now);
    expect(listTaskProjectRows(db).map(r => r.leadThreadId).sort()).toEqual(["lead-1", "lead-2"]);

    // Scoped collection for lead-1 excludes old rows and lead-2, and scoped sync preserves lead-2 intact
    const lead1Handoffs = collectProjectLeadHandoffs(coordinator, fakeStore, db, "lead", "lead-1");
    expect(lead1Handoffs.some(h => h.threadId === "routine-thread")).toBe(false);
    expect(lead1Handoffs.some(h => h.threadId === "lead-2")).toBe(false);
    expect(lead1Handoffs.some(h => h.threadId === "lead-1")).toBe(true);
    expect(lead1Handoffs.some(h => h.threadId === "spec-1")).toBe(true);
    syncTaskProjects(projectDeps, db, lead1Handoffs, now + 1000, new Map(), { leadThreadId: "lead-1" });
    expect(listTaskProjectRows(db).map(r => r.leadThreadId).sort()).toEqual(["lead-1", "lead-2"]);
  } finally {
    db.close();
    coordinator.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("single-window chief isolation and polluted project self-healing", () => {
  it("never attaches a singleWindowMode chief or its unrelated dispatches to a project via reverse handoff, and keeps collectProjectLeadHandoffs isolated", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { createCoordinator } = await import("./coordinator.ts");
    const { ensureTaskBoardTable, listTaskProjectRows } = await import("./task-board-db.ts");
    const { collectProjectLeadHandoffs, collectTaskBoardHandoffs } = await import("./task-board.ts");
    const { projectBoardItem, syncTaskProjects } = await import("./task-projects.ts");

    const dir = mkdtempSync(join(tmpdir(), "omb-project-sw-iso-"));
    let now = 1_795_573_000_000;
    const pendingRuns = new Map<string, (res: { ok: boolean; text: string }) => void>();
    const finishRun = async (id: string, text: string) => {
      const resolve = pendingRuns.get(id);
      expect(resolve).toBeTypeOf("function");
      pendingRuns.delete(id);
      resolve!({ ok: true, text });
      await new Promise(r => setImmediate(r));
    };
    const coordinator = createCoordinator({
      dataDir: dir,
      now: () => now,
      log: () => {},
      host: {
        validate: () => undefined, busy: () => false,
        run: (node) => new Promise(resolve => { pendingRuns.set(node.id, resolve); }),
        report() {}, changed() {}, park() {},
        names: () => ({ requester: "person", assignee: "bot", person: "person" }),
        levelOf: () => ({ level: "ask" }), chiefOf: () => false,
      },
    });
    const db = new DatabaseSync(":memory:");
    ensureTaskBoardTable(db);
    try {
      // Chief dispatches project to lead (work + notify round), lead sends reverse notify back to chief single-window thread, then finishes.
      coordinator.beginTurn({ id: "chief-turn-1", address: { botId: "chief", threadId: "chief-main" }, brief: "prepare catalog", level: "full" });
      const leadWork = coordinator.enqueue(
        { botId: "chief", threadId: "chief-main" }, "chief-turn-1", undefined,
        { botId: "lead", threadId: "lead-port" }, "Prepare catalog",
      ).node;
      coordinator.tick();
      now += 5_000;
      await finishRun(leadWork.id, "Round 1 done.");
      coordinator.endTurn("chief-turn-1", { ok: true, text: "Chief done round 1." });

      now += 5_000;
      coordinator.beginTurn({ id: "chief-turn-notify", address: { botId: "chief", threadId: "chief-main" }, brief: "follow-up notify", level: "full" });
      const leadNotify = coordinator.enqueue(
        { botId: "chief", threadId: "chief-main" }, "chief-turn-notify", undefined,
        { botId: "lead", threadId: "lead-port" }, "Follow-up notify",
        { mode: "notify" },
      ).node;
      coordinator.endTurn("chief-turn-notify", { ok: true, text: "Notified lead." });
      coordinator.tick();
      expect(coordinator.node(leadNotify.id)?.status).toBe("running");

      now += 10_000;
      const revNotify = coordinator.enqueue(
        { botId: "lead", threadId: "lead-port" }, leadNotify.id, leadNotify.id,
        { botId: "chief", threadId: "chief-main" }, "Progress update to chief",
        { mode: "notify" },
      ).node;
      expect(revNotify.parentId).toBe(leadNotify.id);
      expect(revNotify.threadId).toBe("chief-main");
      now += 20_000;
      await finishRun(leadNotify.id, "Port completed and verified.");
      const leadDoneAt = now;
      coordinator.tick();
      if (pendingRuns.has(revNotify.id)) await finishRun(revNotify.id, "ack");

      // Later, chief dispatches an unrelated running specialist from the same single-window thread.
      now += 600_000;
      coordinator.beginTurn({ id: "chief-turn-2", address: { botId: "chief", threadId: "chief-main" }, brief: "unrelated archive job", level: "full" });
      const archiveAssign = coordinator.enqueue(
        { botId: "chief", threadId: "chief-main" }, "chief-turn-2", undefined,
        { botId: "archive", threadId: "archive-job-1" }, "Archive old draft",
      ).node;
      coordinator.tick();
      expect(coordinator.node(archiveAssign.id)?.status).toBe("running");

      const bots = [
        { id: "chief", name: "示例助手", title: "Chief of Staff", color: "#111", threadId: "chief-main", pinnedMainThreadId: "chief-main", chiefOfStaff: true, singleWindowMode: true },
        { id: "lead", name: "Project Lead", title: "Project Lead", color: "#222", threadId: "lead-main" },
        { id: "archive", name: "资料员", title: "Ops", color: "#333", threadId: "archive-main" },
      ];
      const tasksByBot: Record<string, Array<{ threadId: string; title: string; createdAt: number; updatedAt: number; openedBy?: { botId: string; threadId?: string; at: number } }>> = {
        chief: [{ threadId: "chief-main", title: "主窗", createdAt: leadDoneAt - 100_000, updatedAt: now }],
        lead: [{ threadId: "lead-port", title: "整理第二版展览目录与索引", createdAt: leadDoneAt - 30_000, updatedAt: leadDoneAt, openedBy: { botId: "chief", threadId: "chief-main", at: leadDoneAt - 30_000 } }],
        archive: [{ threadId: "archive-job-1", title: "归档旧稿", createdAt: now, updatedAt: now, openedBy: { botId: "chief", threadId: "chief-main", at: now } }],
      };
      const fakeStore = {
        bots,
        bot: (id: string) => bots.find(b => b.id === id),
        tasks: (botId: string) => tasksByBot[botId] ?? [],
      } as never;

      const boardHandoffs = await collectTaskBoardHandoffs(coordinator, fakeStore, db, now);
      const { rows, coveredThreads } = syncTaskProjects(
        { store: fakeStore, threadBusy: (botId, tid) => botId === "chief" && tid === "chief-main", openPersonCard: () => false, awaitingThreads: new Set<string>() },
        db, boardHandoffs, now,
      );
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.leadThreadId).toBe("lead-port");
      expect(row.assignees.map(a => a.threadId)).toEqual(["lead-port"]);
      expect(row.completedAt).toBe(leadDoneAt);
      expect(coveredThreads.has("chief-main")).toBe(false);
      expect(coveredThreads.has("archive-job-1")).toBe(false);

      const item = projectBoardItem(row, () => true, 0, now);
      expect(item?.status).toBe("completed");
      expect(item?.phase).toBe("completed");
      expect(item?.assignmentCount).toBe(0);
      expect(item?.progressStep).toBeNull();

      // Scoped collectProjectLeadHandoffs must not pull in unrelated archive-job-1 via reverse notify to chief-main
      const scoped = collectProjectLeadHandoffs(coordinator, fakeStore, db, "lead", "lead-port");
      expect(scoped.some(h => h.threadId === "archive-job-1")).toBe(false);
      expect(listTaskProjectRows(db)[0]?.assignees).toHaveLength(1);
    } finally {
      db.close();
      coordinator.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-cleans previously polluted persisted assignees (including transitive depth>=2 orphans) and restores completed status", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { ensureTaskBoardTable, getTaskProjectByLeadThread, upsertTaskProjectRow } = await import("./task-board-db.ts");
    const { projectBoardItem, syncTaskProjects } = await import("./task-projects.ts");

    const db = new DatabaseSync(":memory:");
    ensureTaskBoardTable(db);
    try {
      const doneAt = 1_795_578_887_790;
      const pollutedAt = doneAt + 18_000_000;
      // Seed a polluted row mirroring the live doro.38 incident plus a genuine specialist and an aged-out depth-2/3 orphan chain.
      upsertTaskProjectRow(db, {
        id: "proj_e985e2c5c58e4c64",
        slug: "port-v180",
        chiefBotId: "chief",
        chiefMainThreadId: "chief-main",
        leadBotId: "lead",
        leadThreadId: "lead-port",
        title: "整理第二版展览目录与索引",
        customTitle: null,
        versionTag: "0.1.161-doro.38",
        verbatimRequest: "整理目录",
        verbatimAttachments: [],
        specPath: null,
        taskBrief: "整理第二版展览目录",
        verificationSummary: "",
        manualNote: "",
        iterations: [{ round: 3, assignmentId: "lead-a3", requestedAt: doneAt - 10_000, completedAt: doneAt, userPrompt: "返工", summary: "验收完成" }],
        assignees: [
          { assignmentId: "lead-a3", parentAssignmentId: null, role: "lead", depth: 0, botId: "lead", botName: "Project Lead", threadId: "lead-port", state: "completed", lastActivityAt: doneAt, summary: "验收完成" },
          { assignmentId: "chief-polluted", parentAssignmentId: "lead-a3", role: "specialist", depth: 1, botId: "chief", botName: "示例助手", threadId: "chief-main", state: "running", lastActivityAt: pollutedAt },
          { assignmentId: "archive-polluted", parentAssignmentId: "chief-polluted", role: "specialist", depth: 2, botId: "archive", botName: "资料员", threadId: "archive-unrelated", state: "running", lastActivityAt: pollutedAt },
          { assignmentId: "orphan-polluted", parentAssignmentId: "chief-polluted", role: "specialist", depth: 2, botId: "artist", botName: "绘图员", threadId: "artist-no-openedby", state: "running", lastActivityAt: pollutedAt },
          { assignmentId: "grandchild-polluted", parentAssignmentId: "orphan-polluted", role: "specialist", depth: 3, botId: "artist", botName: "撰稿人", threadId: "artist-grandchild", state: "running", lastActivityAt: pollutedAt },
          { assignmentId: "real-spec-1", parentAssignmentId: "lead-a3", role: "specialist", depth: 1, botId: "spec", botName: "协作成员", threadId: "real-spec-thread", state: "completed", lastActivityAt: doneAt - 1_000 },
        ],
        pinned: false,
        archivedAt: null,
        completedAt: null,
        createdAt: doneAt - 50_000,
        updatedAt: pollutedAt,
      });

      const bots = [
        { id: "chief", name: "示例助手", title: "Chief of Staff", color: "#111", threadId: "chief-main", pinnedMainThreadId: "chief-main", chiefOfStaff: true, singleWindowMode: true },
        { id: "lead", name: "Project Lead", title: "Project Lead", color: "#222", threadId: "lead-main" },
        { id: "archive", name: "资料员", title: "Ops", color: "#333", threadId: "archive-main" },
        { id: "artist", name: "绘图员", title: "Artist", color: "#444", threadId: "artist-main" },
        { id: "spec", name: "协作成员", title: "Engineer", color: "#555", threadId: "spec-main" },
      ];
      const tasksByBot: Record<string, Array<{ threadId: string; title: string; createdAt: number; updatedAt: number; openedBy?: { botId: string; threadId?: string; at: number } }>> = {
        chief: [{ threadId: "chief-main", title: "主窗", createdAt: doneAt - 100_000, updatedAt: pollutedAt }],
        lead: [{ threadId: "lead-port", title: "整理第二版展览目录与索引", createdAt: doneAt - 50_000, updatedAt: doneAt, openedBy: { botId: "chief", threadId: "chief-main", at: doneAt - 50_000 } }],
        archive: [{ threadId: "archive-unrelated", title: "归档旧稿", createdAt: pollutedAt, updatedAt: pollutedAt, openedBy: { botId: "chief", threadId: "chief-main", at: pollutedAt } }],
        // Deliberately no openedBy on these two to test transitive parentAssignmentId purge when handoffs aged out
        artist: [
          { threadId: "artist-no-openedby", title: "无关任务A", createdAt: pollutedAt, updatedAt: pollutedAt },
          { threadId: "artist-grandchild", title: "无关子任务B", createdAt: pollutedAt, updatedAt: pollutedAt },
        ],
        spec: [{ threadId: "real-spec-thread", title: "协作成员任务", createdAt: doneAt - 5_000, updatedAt: doneAt - 1_000 }],
      };
      const fakeStore = {
        bots,
        bot: (id: string) => bots.find(b => b.id === id),
        tasks: (botId: string) => tasksByBot[botId] ?? [],
      } as never;

      const { rows, coveredThreads } = syncTaskProjects(
        { store: fakeStore, threadBusy: (botId, tid) => botId === "chief" && tid === "chief-main", openPersonCard: () => false, awaitingThreads: new Set<string>() },
        db, [], pollutedAt + 5_000,
      );
      expect(rows).toHaveLength(1);
      const cleaned = getTaskProjectByLeadThread(db, "lead-port")!;
      expect(cleaned.assignees.map(a => a.threadId)).toEqual(["lead-port", "real-spec-thread"]);
      expect(cleaned.completedAt).toBe(doneAt);
      expect(cleaned.updatedAt).toBe(doneAt);
      expect(coveredThreads.has("chief-main")).toBe(false);
      expect(coveredThreads.has("archive-unrelated")).toBe(false);
      expect(coveredThreads.has("artist-no-openedby")).toBe(false);
      expect(coveredThreads.has("artist-grandchild")).toBe(false);
      expect(coveredThreads.has("real-spec-thread")).toBe(true);

      const item = projectBoardItem(cleaned, () => true, 0, pollutedAt + 5_000);
      expect(item?.status).toBe("completed");
      expect(item?.phase).toBe("completed");
      expect(item?.assignmentCount).toBe(1);
      expect(item?.progressStep).toEqual({ total: 1, completed: 1 });
    } finally {
      db.close();
    }
  });

  it("blocks a project own chiefMainThreadId even without singleWindowMode and filters stale chief rows in projectBoardItem", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { ensureTaskBoardTable } = await import("./task-board-db.ts");
    const { projectBoardItem, syncTaskProjects } = await import("./task-projects.ts");

    const db = new DatabaseSync(":memory:");
    ensureTaskBoardTable(db);
    try {
      const t0 = 1_795_570_000_000;
      const bots = [
        { id: "chief", name: "Chief", title: "Chief of Staff", color: "#111", threadId: "chief-thread", chiefOfStaff: true, singleWindowMode: false },
        { id: "lead", name: "Project Lead", title: "Project Lead", color: "#222", threadId: "lead-main" },
        { id: "other", name: "Other", title: "Ops", color: "#333", threadId: "other-main" },
      ];
      const tasksByBot: Record<string, Array<{ threadId: string; title: string; createdAt: number; updatedAt: number; openedBy?: { botId: string; threadId?: string; at: number } }>> = {
        chief: [{ threadId: "chief-thread", title: "Chief chat", createdAt: t0, updatedAt: t0 + 5_000 }],
        lead: [{ threadId: "lead-x", title: "Project X", createdAt: t0 + 1_000, updatedAt: t0 + 3_000, openedBy: { botId: "chief", threadId: "chief-thread", at: t0 + 1_000 } }],
        other: [{ threadId: "other-job", title: "Unrelated", createdAt: t0 + 4_000, updatedAt: t0 + 4_000, openedBy: { botId: "chief", threadId: "chief-thread", at: t0 + 4_000 } }],
      };
      const fakeStore = {
        bots,
        bot: (id: string) => bots.find(b => b.id === id),
        tasks: (botId: string) => tasksByBot[botId] ?? [],
      } as never;
      const handoffs = [
        { id: "r1", rootId: "r1", parentId: null, botId: "chief", threadId: "chief-thread", mode: "work", status: "source", text: "do X", createdAt: t0 + 1_000 },
        { id: "a1", rootId: "r1", parentId: "r1", botId: "lead", threadId: "lead-x", mode: "work", status: "completed", text: "do X", result: "done", createdAt: t0 + 1_000, lastProgressAt: t0 + 3_000 },
        { id: "rev1", rootId: "r1", parentId: "a1", botId: "chief", threadId: "chief-thread", mode: "notify", status: "completed", text: "report back", createdAt: t0 + 2_000, lastProgressAt: t0 + 2_500 },
      ] as never;

      const { rows } = syncTaskProjects(
        { store: fakeStore, threadBusy: () => false, openPersonCard: () => false, awaitingThreads: new Set<string>() },
        db, handoffs, t0 + 10_000,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.assignees.map(a => a.threadId)).toEqual(["lead-x"]);
      expect(rows[0]!.completedAt).toBe(t0 + 3_000);

      // Defense-in-depth in projectBoardItem even on an unsynced stale row
      const staleItem = projectBoardItem({
        ...rows[0]!,
        assignees: [
          rows[0]!.assignees[0]!,
          { assignmentId: "rev1", parentAssignmentId: "a1", role: "specialist", depth: 1, botId: "chief", botName: "Chief", threadId: "chief-thread", state: "running", lastActivityAt: t0 + 5_000 },
          { assignmentId: "c1", parentAssignmentId: "rev1", role: "specialist", depth: 2, botId: "other", botName: "Other", threadId: "other-job", state: "running", lastActivityAt: t0 + 5_000 },
        ],
      }, () => true, 0, t0 + 10_000);
      expect(staleItem?.assignees.map(a => a.threadId)).toEqual(["lead-x"]);
      expect(staleItem?.status).toBe("completed");
    } finally {
      db.close();
    }
  });
});

describe("deduplicateAssigneeChips and board card specialist deduplication", () => {
  it("merges duplicate bots by state priority (running > needs_input > queued > waiting > failed > completed > cancelled) and breaks ties by latest lastActivityAt", async () => {
    const { deduplicateAssigneeChips } = await import("../shared/task-board.ts");
    const chips = [
      { botId: "b-artist", botName: "绘图员", threadId: "th-c-done-new", state: "completed" as const, lastActivityAt: 9_000, summary: "older done" },
      { botId: "b-artist", botName: "绘图员", threadId: "th-c-run", state: "running" as const, lastActivityAt: 5_000 },
      { botId: "b-artist", botName: "绘图员", threadId: "th-c-wait", state: "needs_input" as const, lastActivityAt: 10_000 },
      { botId: "b-rev", botName: "分析员", threadId: "th-r-old", state: "completed" as const, lastActivityAt: 2_000, summary: "first pass" },
      { botId: "b-rev", botName: "分析员", threadId: "th-r-new", state: "completed" as const, lastActivityAt: 8_000, summary: "second pass" },
      { botId: "b-translator", botName: "翻译员", threadId: "th-s-cancel", state: "cancelled" as const, lastActivityAt: 9_999 },
      { botId: "b-translator", botName: "翻译员", threadId: "th-s-fail", state: "failed" as const, lastActivityAt: 1_000 },
      { botId: "b-translator", botName: "翻译员", threadId: "th-s-queue", state: "queued" as const, lastActivityAt: 500 },
    ];
    const deduped = deduplicateAssigneeChips(chips);
    expect(deduped).toHaveLength(3);
    expect(deduped.find(c => c.botId === "b-artist")).toMatchObject({
      threadId: "th-c-run",
      state: "running",
      lastActivityAt: 5_000,
      summary: "older done",
    });
    expect(deduped.find(c => c.botId === "b-rev")).toMatchObject({
      threadId: "th-r-new",
      state: "completed",
      lastActivityAt: 8_000,
      summary: "second pass",
    });
    expect(deduped.find(c => c.botId === "b-translator")).toMatchObject({
      threadId: "th-s-queue",
      state: "queued",
    });
  });

  it("computes deduplicated progressStep and assignmentCount in projectBoardItem while preserving full execution-tree assignees", async () => {
    const { projectBoardItem } = await import("./task-projects.ts");
    const t0 = 1_795_570_000_000;
    const item = projectBoardItem({
      id: "proj_dedup_test",
      slug: "dedup-test",
      title: "图书展览海报设计",
      customTitle: null,
      versionTag: null,
      chiefBotId: "chief",
      chiefMainThreadId: "chief-main",
      leadBotId: "lead",
      leadThreadId: "lead-th",
      verbatimRequest: "test",
      verbatimAttachments: [],
      specPath: null,
      taskBrief: "test",
      verificationSummary: "",
      manualNote: "",
      iterations: [],
      assignees: [
        { assignmentId: "a-lead", parentAssignmentId: null, role: "lead", depth: 0, botId: "lead", botName: "Project Lead", threadId: "lead-th", state: "running", lastActivityAt: t0 + 4_000 },
        { assignmentId: "a-rev-1", parentAssignmentId: "a-lead", role: "specialist", depth: 1, botId: "b-rev", botName: "分析员", threadId: "th-rev-1", state: "completed", lastActivityAt: t0 + 1_000 },
        { assignmentId: "a-rev-2", parentAssignmentId: "a-lead", role: "specialist", depth: 1, botId: "b-rev", botName: "分析员", threadId: "th-rev-2", state: "completed", lastActivityAt: t0 + 3_000 },
        { assignmentId: "a-cl-1", parentAssignmentId: "a-lead", role: "specialist", depth: 1, botId: "b-artist", botName: "绘图员", threadId: "th-cl-1", state: "completed", lastActivityAt: t0 + 2_000 },
        { assignmentId: "a-cl-2", parentAssignmentId: "a-lead", role: "specialist", depth: 1, botId: "b-artist", botName: "绘图员", threadId: "th-cl-2", state: "running", lastActivityAt: t0 + 4_000 },
      ],
      pinned: false,
      archivedAt: null,
      completedAt: null,
      createdAt: t0,
      updatedAt: t0 + 4_000,
    }, () => true, 0, t0 + 5_000);

    expect(item).not.toBeNull();
    // 2 unique specialist bots: b-rev (completed), b-artist (running wins over completed)
    expect(item!.assignmentCount).toBe(2);
    expect(item!.progressStep).toEqual({ completed: 1, total: 2 });
    // Full per-thread tree remains intact for TaskBoardProjectSheet
    expect(item!.assignees).toHaveLength(5);
  });

  it("deduplicates repeated specialist bots on non-project thread cards in buildTaskBoard", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { ensureTaskBoardTable } = await import("./task-board-db.ts");
    const { buildTaskBoard } = await import("./task-board.ts");

    const db = new DatabaseSync(":memory:");
    ensureTaskBoardTable(db);
    try {
      const t0 = 1_795_570_000_000;
      const bots = [
        { id: "chief", name: "Chief", title: "Chief of Staff", color: "#111", threadId: "th-origin" },
        { id: "artist", name: "绘图员", title: "Artist", color: "#222", threadId: "th-c-main" },
      ];
      const fakeStore = {
        bots,
        groups: [],
        bot: (id: string) => bots.find(b => b.id === id),
        group: () => undefined,
        botByThread: () => undefined,
        groupByThread: () => undefined,
        tasks: () => [],
        taskByThread: () => undefined,
        activePathTail: () => [],
      } as never;
      const handoffs = [
        { id: "r1", rootId: "r1", parentId: null, botId: "chief", threadId: "th-origin", mode: "work", status: "source", text: "batch check", createdAt: t0 },
        { id: "c1", rootId: "r1", parentId: "r1", botId: "artist", threadId: "th-c-1", mode: "work", status: "completed", text: "part 1", result: "done 1", createdAt: t0 + 1_000, lastProgressAt: t0 + 2_000 },
        { id: "c2", rootId: "r1", parentId: "r1", botId: "artist", threadId: "th-c-2", mode: "work", status: "running", text: "part 2", createdAt: t0 + 3_000, lastProgressAt: t0 + 4_000 },
      ] as never;

      const board = buildTaskBoard(
        {
          db: () => db,
          store: fakeStore,
          handoffs: () => handoffs,
          threadBusy: (botId, tid) => botId === "artist" && tid === "th-c-2",
          openPersonCard: () => false,
          boardActivity: () => ({ active: [], awaitingThreads: new Set<string>() }),
          isThreadVisible: () => true,
        },
        { kind: "loopback", scopes: ["admin"] },
        t0 + 5_000,
      );
      const card = board.items.find(i => i.id === "th-origin");
      expect(card).toBeDefined();
      expect(card!.assignees).toHaveLength(1);
      expect(card!.assignees[0]).toMatchObject({ botId: "artist", threadId: "th-c-2", state: "running" });
      expect(card!.assignmentCount).toBe(1);
      expect(card!.progressStep).toEqual({ completed: 0, total: 1 });
    } finally {
      db.close();
    }
  });
});
