import type { DatabaseSync } from "node:sqlite";

import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { readTaskBoard, type TaskBoardBuildDeps, type TaskBoardReadDeps } from "../task-board.ts";
import { isAllowedSpecPath, isSingleWindowThread, projectBoardItem } from "../task-projects.ts";
import {
  TASK_BOARD_MAX_NOTE,
  TASK_BOARD_MAX_TITLE,
  deleteTaskBoardRow,
  deleteTaskProjectRow,
  getTaskProjectByLeadThread,
  getTaskProjectRow,
  upsertTaskProjectRow,
  getTaskBoardRow,
  upsertTaskBoardRow,
} from "../task-board-db.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TaskBoardRouteDeps {
  store: TaskBoardBuildDeps["store"];
  db: () => DatabaseSync;
  handoffs: TaskBoardReadDeps["handoffs"];
  hasThreadHandoffs?: (threadId: string) => boolean;
  threadBusy: (botId: string, threadId: string) => boolean;
  groupTurnBusy?: (groupId: string, threadId: string) => boolean;
  openPersonCard: (threadId: string) => boolean;
  boardActivity: TaskBoardBuildDeps["boardActivity"];
  cloudThreadRefusal: (auth: RequestAuth, threadId: string) => string | null;
  isThreadVisible?: (auth: RequestAuth, threadId: string) => boolean;
  botAvatarUrl?: (bot: BotRecord) => string | null;
  broadcast: (event: Record<string, unknown>) => void;
}

export function createTaskBoardRoutes(deps: TaskBoardRouteDeps): RouteHandler {
  const {
    store,
    db,
    handoffs,
    threadBusy,
    groupTurnBusy,
    openPersonCard,
    boardActivity,
    cloudThreadRefusal,
    botAvatarUrl,
    broadcast,
  } = deps;

  const isThreadVisible = (auth: RequestAuth, threadId: string) => cloudThreadRefusal(auth, threadId) === null &&
    (deps.isThreadVisible?.(auth, threadId) ?? true);
  const threadVisibilityRefusal = (auth: RequestAuth, threadId: string): string | null =>
    cloudThreadRefusal(auth, threadId) ?? (deps.isThreadVisible && !deps.isThreadVisible(auth, threadId) ? "Task board item not found" : null);
  const boardDeps = { store, db, handoffs, threadBusy, groupTurnBusy, openPersonCard, boardActivity, isThreadVisible, botAvatarUrl };
  const notFound = { error: "Task board item not found" };

  return async ({ req, res, method, path, auth, json, readBody }) => {
    if (path === "/api/task-board" && method === "GET") {
      const board = await readTaskBoard(boardDeps, auth);
      return json(res, 200, { ok: true, ...board });
    }

    if (path === "/api/task-board" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        const raw = await readBody(req);
        const parsed = typeof raw === "string" ? (raw ? JSON.parse(raw) : {}) : (raw ?? {});
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json(res, 400, { error: "Invalid JSON body" });
        }
        body = parsed as Record<string, unknown>;
      } catch (error) {
        const err = error as { status?: unknown };
        const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 400;
        return json(res, status, { error: error instanceof Error ? error.message : "Invalid request body" });
      }
      const kind = body.kind === "thread" ? "thread" : "manual";
      const hasTitleField = body.title !== undefined || body.customTitle !== undefined;
      const customTitle = typeof body.title === "string"
        ? body.title.trim()
        : typeof body.customTitle === "string"
          ? body.customTitle.trim()
          : "";
      if (kind === "manual" && !customTitle) {
        return json(res, 400, { error: "title is required for manual tasks" });
      }
      const originThreadId = typeof body.originThreadId === "string" && body.originThreadId.trim()
        ? body.originThreadId.trim()
        : null;
      if (kind === "thread" && !originThreadId) {
        return json(res, 400, { error: "originThreadId is required for thread tasks" });
      }
      if (originThreadId) {
        const refusal = threadVisibilityRefusal(auth, originThreadId);
        if (refusal) return json(res, 404, { error: refusal });
      }
      if (kind === "thread" && originThreadId && isSingleWindowThread(store.botByThread(originThreadId), originThreadId)) {
        return json(res, 400, { error: "The permanent main conversation is not a task board item" });
      }
      let publisherBotId = typeof body.publisherBotId === "string" && body.publisherBotId.trim()
        ? body.publisherBotId.trim()
        : null;
      let groupId = typeof body.groupId === "string" && body.groupId.trim()
        ? body.groupId.trim()
        : null;
      if (originThreadId && !publisherBotId && !groupId) {
        const botOwner = store.botByThread(originThreadId);
        const groupOwner = botOwner ? null : store.groupByThread(originThreadId);
        publisherBotId = botOwner?.id ?? null;
        groupId = groupOwner?.id ?? null;
      }
      const row = upsertTaskBoardRow(db(), {
        id: kind === "thread" && originThreadId ? originThreadId : undefined,
        kind,
        publisherBotId,
        originThreadId,
        groupId,
        ...(kind === "manual"
          ? {
              customTitle: customTitle || null,
              manualNote: typeof body.manualNote === "string" ? body.manualNote : "",
              pinned: body.pinned === true,
            }
          : {
              ...(hasTitleField ? { customTitle: customTitle || null } : {}),
              ...(typeof body.manualNote === "string" ? { manualNote: body.manualNote } : {}),
              ...(body.pinned !== undefined ? { pinned: body.pinned === true } : {}),
            }),
      });
      broadcast({ kind: "task_board.updated", at: Date.now() });
      return json(res, 200, { ok: true, item: row });
    }

    if (path === "/api/task-board/archive-completed" && method === "POST") {
      const now = Date.now();
      const database = db();
      const current = await readTaskBoard(boardDeps, auth, now, { excerptLimit: 0, includeAllCompleted: true });
      const targets = current.items.filter(item => item.status === "completed" && !item.pinned);
      const archivedIds: string[] = [];
      if (targets.length) {
        database.exec("SAVEPOINT archive_completed_tasks");
        try {
          for (const target of targets) {
            const archivedAt = Math.max(now, target.lastActivityAt);
            if (target.kind === "project") {
              const project = getTaskProjectRow(database, target.id);
              if (!project) continue;
              upsertTaskProjectRow(database, { ...project, archivedAt, updatedAt: Math.max(project.updatedAt, now) });
            } else {
              const existing = getTaskBoardRow(database, target.id);
              upsertTaskBoardRow(database, existing ? { id: existing.id, archivedAt } : {
                id: target.id, kind: target.kind, publisherBotId: target.publisherBotId,
                originThreadId: target.originThreadId ?? target.id, groupId: target.groupId, archivedAt,
              });
            }
            archivedIds.push(target.id);
          }
          database.exec("RELEASE archive_completed_tasks");
        } catch (error) {
          database.exec("ROLLBACK TO archive_completed_tasks; RELEASE archive_completed_tasks");
          throw error;
        }
      }
      if (archivedIds.length) broadcast({ kind: "task_board.updated", at: now });
      const nextBoard = await readTaskBoard(boardDeps, auth, now);
      return json(res, 200, { ok: true, archivedCount: archivedIds.length, archivedIds, ...nextBoard });
    }

    const m = path.match(/^\/api\/task-board\/([\w-]+)$/);
    if (m && method === "GET") {
      const item = (await readTaskBoard(boardDeps, auth, Date.now(), { detailId: m[1], excerptLimit: 8_000 })).items[0];
      return item ? json(res, 200, { ok: true, item }) : json(res, 404, notFound);
    }

    if (m && (method === "PATCH" || method === "DELETE")) {
      const id = m[1]!;
      const database = db();
      const getProject = () => getTaskProjectRow(database, id) ?? getTaskProjectByLeadThread(database, id);
      let project = getProject();
      if (!project) {
        await readTaskBoard(boardDeps, auth, Date.now(), { detailId: id, excerptLimit: 0 });
        project = getProject();
      }
      if (project && (!isThreadVisible(auth, project.leadThreadId) ||
          (project.chiefMainThreadId && !isThreadVisible(auth, project.chiefMainThreadId)))) return json(res, 404, notFound);
      const existing = getTaskBoardRow(database, id);
      if (existing?.originThreadId) {
        const refusal = threadVisibilityRefusal(auth, existing.originThreadId);
        if (refusal) return json(res, 404, { error: refusal });
      } else {
        const threadOwnerBot = store.botByThread(id);
        const threadOwnerGroup = threadOwnerBot ? null : store.groupByThread(id);
        if (threadOwnerBot || threadOwnerGroup) {
          const refusal = threadVisibilityRefusal(auth, id);
          if (refusal) return json(res, 404, { error: refusal });
        }
      }

      if (method === "DELETE") {
        const deleted = project ? deleteTaskProjectRow(database, id) : deleteTaskBoardRow(database, id);
        if (!deleted) return json(res, 404, { error: "Task board item not found" });
        broadcast({ kind: "task_board.updated", at: Date.now() });
        return json(res, 200, { ok: true, id });
      }

      let body: Record<string, unknown>;
      try {
        const raw = await readBody(req);
        const parsed = typeof raw === "string" ? (raw ? JSON.parse(raw) : {}) : (raw ?? {});
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json(res, 400, { error: "Invalid JSON body" });
        }
        body = parsed as Record<string, unknown>;
      } catch (error) {
        const err = error as { status?: unknown };
        const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 400;
        return json(res, status, { error: error instanceof Error ? error.message : "Invalid request body" });
      }
      if (project) {
        project = getProject();
        if (!project || !isThreadVisible(auth, project.leadThreadId) ||
            (project.chiefMainThreadId && !isThreadVisible(auth, project.chiefMainThreadId))) return json(res, 404, notFound);
        const customTitle = body.customTitle !== undefined ? body.customTitle : body.title;
        const maxString = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
        const now = Date.now();
        const archivedAt = body.archived !== undefined ? (body.archived ? now : null) : body.archivedAt;
        const completedAt = body.completed !== undefined ? (body.completed ? now : null) : body.completedAt;
        const isTimestamp = (value: unknown): value is number | null => value === null ||
          (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
        const leadCwd = store.taskByThread(project.leadBotId, project.leadThreadId)?.cwd;
        const extraSpecRoots = leadCwd ? [leadCwd] : [];
        let nextSpecPath: string | null | undefined;
        if (body.specPath !== undefined) {
          nextSpecPath = maxString(body.specPath, 4096).trim() || null;
          if (nextSpecPath !== null && !isAllowedSpecPath(nextSpecPath, extraSpecRoots)) {
            return json(res, 400, { error: "specPath must be a .md file within an allowed project directory" });
          }
        }
        const row = upsertTaskProjectRow(database, {
          ...project,
          ...(customTitle !== undefined ? { customTitle: maxString(customTitle, TASK_BOARD_MAX_TITLE).trim() || null } : {}),
          ...(body.manualNote !== undefined ? { manualNote: maxString(body.manualNote, TASK_BOARD_MAX_NOTE) } : {}),
          ...(body.verificationSummary !== undefined ? { verificationSummary: maxString(body.verificationSummary, TASK_BOARD_MAX_NOTE) } : {}),
          ...(body.versionTag !== undefined ? { versionTag: maxString(body.versionTag, 100).trim() || null } : {}),
          ...(nextSpecPath !== undefined ? { specPath: nextSpecPath } : {}),
          ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
          ...(isTimestamp(archivedAt) ? { archivedAt } : {}),
          ...(isTimestamp(completedAt) ? { completedAt } : {}),
          updatedAt: now,
        });
        broadcast({ kind: "task_board.updated", at: now });
        return json(res, 200, { ok: true, item: projectBoardItem(row, threadId => isThreadVisible(auth, threadId), 8_000, now, undefined, extraSpecRoots) });
      }
      const threadOwnerBot = store.botByThread(id);
      if (isSingleWindowThread(threadOwnerBot, id)) return json(res, 404, notFound);
      const threadOwnerGroup = threadOwnerBot ? null : store.groupByThread(id);
      const isThreadItem = Boolean(existing?.kind === "thread" || threadOwnerBot || threadOwnerGroup || (deps.hasThreadHandoffs ? deps.hasThreadHandoffs(id) : (await handoffs({ detailId: id })).some((h) => h.threadId === id)));
      if (!existing && !isThreadItem) {
        return json(res, 404, { error: "Task board item not found" });
      }

      const customTitle = body.customTitle !== undefined ? body.customTitle : body.title;
      const row = upsertTaskBoardRow(database, {
        id,
        kind: existing?.kind ?? (isThreadItem ? "thread" : "manual"),
        publisherBotId: existing?.publisherBotId ?? threadOwnerBot?.id ?? null,
        originThreadId: existing?.originThreadId ?? (isThreadItem ? id : null),
        groupId: existing?.groupId ?? threadOwnerGroup?.id ?? null,
        ...(customTitle !== undefined ? { customTitle: customTitle === null ? null : String(customTitle) } : {}),
        ...(body.manualNote !== undefined ? { manualNote: typeof body.manualNote === "string" ? body.manualNote : "" } : {}),
        ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
        ...(body.archived !== undefined ? { archivedAt: body.archived ? Date.now() : null } : body.archivedAt === null ? { archivedAt: null } : {}),
        ...(body.completed !== undefined ? { completedAt: body.completed ? Date.now() : null } : {}),
      });
      broadcast({ kind: "task_board.updated", at: Date.now() });
      return json(res, 200, { ok: true, item: row });
    }

    return PASS;
  };
}
