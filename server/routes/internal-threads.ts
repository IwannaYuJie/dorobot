import { withThreadRead } from "../thread-read.ts";
import { chiefTidies } from "../chief-of-staff.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import { reachablePeers } from "../peer-roster.ts";
import { threadTitleFrom, type BotRecord, type Store, type TaskRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";

type ThreadState = "running" | "waiting-on-you" | "queued" | "idle" | "closed";

interface ThreadRow {
  threadId: string; botId: string; botName: string; title: string;
  state: ThreadState;
  unread: boolean; openedAt: number; delegationId?: string; own: boolean;
  /** Why a queued handoff hasn't started (host/queued-reason.ts). */
  waiting?: string;
  openedBy?: string;
  /** The person's sidebar no longer shows it. */
  archived?: true;
}

/** Only dispatch inside the internal capability gate: `from` and `fromThreadId` come from the caller's capability. */
export function createInternalThreadRoutes(deps: {
  store: Pick<Store, "bot" | "bots" | "tasks" | "taskByThread" | "appendMessage" | "patchTask" | "setTaskClosedBy" | "renameTask">;
  coordinator: Pick<Coordinator, "awaitingAnswer" | "parkedDirect" | "activeDirect" | "active">;
  from: BotRecord;
  fromThreadId: string;
  ownsThread(botId: string, threadId: string): boolean;
  /** A turn that may use the lent Mac sees only owner-only conversations: a title is words too. */
  shown(threadId: string): boolean;
  /** The same answer for one pass over many threads made without a pause: what does not depend on the thread (may this
   * turn use the lent computer) is worked out once for the pass, not once per thread. Never kept past the pass. */
  shownIn?(): (threadId: string) => boolean;
  threadBusy(botId: string, threadId: string): boolean;
  queuedThreadPosition(botId: string, threadId: string): number | null;
  /** `showTitle`: the caller is the receiver, so its own busy threads it may see can be named. */
  queuedReason(node: HandoffView, showTitle?: (threadId: string) => boolean): string;
  /** The caller's body, read only while its turn still holds the capability. */
  readBody(): Promise<unknown>;
}): RouteHandler {
  const { store, coordinator, from, fromThreadId } = deps;
  return async ({ res, path, method, json }) => {
    // list_threads: the caller's own threads plus, on reachable peers, only threads it opened; a peer's other threads are its own business.
    if (method === "GET" && path === "/api/internal/threads") {
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const threads = withThreadRead(() => {
        const rows: ThreadRow[] = [];
        const shown = deps.shownIn?.() ?? deps.shown;
        const stateOf = (bot: BotRecord, task: TaskRecord) => {
          if (task.activity === "waiting-on-you" || coordinator.awaitingAnswer(task.threadId)) return "waiting-on-you" as const;
          if (deps.threadBusy(bot.id, task.threadId)) return "running" as const;
          if (coordinator.parkedDirect(task.threadId)) return "waiting-on-you" as const;
          if (deps.queuedThreadPosition(bot.id, task.threadId) !== null) return "queued" as const;
          if (coordinator.activeDirect(task.threadId)) return "queued" as const;
          if (task.closedBy) return "closed" as const;
          return "idle" as const;
        };
        // A queued handoff says why it waits and which handoff it is, so a bot can tell the person and match a report.
        const queued = (bot: BotRecord, task: TaskRecord, state: ThreadState): Pick<ThreadRow, "waiting" | "delegationId"> => {
          const node = state === "queued" ? coordinator.active().find((n) => n.threadId === task.threadId && n.botId === bot.id && !n.groupId && n.status === "queued") : undefined;
          return node ? { waiting: deps.queuedReason(node, bot.id === from.id ? shown : undefined), delegationId: node.id } : {};
        };
        const candidates = store.tasks(from.id).map(task => ({ bot: from, task, openedAt: task.openedBy?.at ?? task.createdAt }));
        for (const bot of reachablePeers(store.bots, from)) {
          for (const task of store.tasks(bot.id)) {
            if (task.openedBy) candidates.push({ bot, task, openedAt: task.openedBy.at });
          }
        }
        candidates.sort((a, b) => b.openedAt - a.openedAt);
        for (const { bot, task, openedAt } of candidates) {
          const own = bot.id === from.id;
          const opener = task.openedBy;
          const other = !own && opener && opener.botId !== from.id;
          if (other && !chiefTidies(from, task, store.bot(opener.botId), bot)) continue;
          if (!shown(task.threadId)) continue;
          const state = stateOf(bot, task);
          rows.push({
            threadId: task.threadId, botId: bot.id, botName: bot.name, title: task.title,
            state, unread: task.unread === true, openedAt, own,
            delegationId: opener?.delegationId, ...queued(bot, task, state),
            ...(other ? { openedBy: opener.name } : {}),
            ...(task.archivedAt !== undefined ? { archived: true as const } : {}),
          });
          if (rows.length === 100) break;
        }
        return rows;
      });
      return json(res, 200, { threads });
    }
    // rename_thread names only the conversation the turn speaks in. A room's thread is the room's, and an automation's
    // chat keeps the name its runs find it by.
    if (method === "POST" && path === "/api/internal/thread-title") {
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const body = await deps.readBody() as { title?: unknown } | null;
      const title = typeof body?.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
      if (!title) return json(res, 400, { error: "rename_thread needs a title: one short line" });
      const task = store.taskByThread(from.id, fromThreadId);
      if (!task) return json(res, 404, { error: "this conversation is not one of your own threads (a room's thread keeps the room's name)" });
      if (task.routineRunId || task.title.endsWith(" · Results")) {
        return json(res, 409, { error: `#${task.title} holds an automation's results and keeps its name` });
      }
      const previous = task.title;
      const renamed = store.renameTask(from.id, fromThreadId, threadTitleFrom(title));
      if (!renamed) return json(res, 404, { error: "this conversation is not one of your own threads" });
      return json(res, 200, { renamed: true, title: renamed.title, previous });
    }
    // close_thread folds a thread, never deletes it (a person's confirmed action), and never while it runs.
    const closeMatch = method === "POST" ? path.match(/^\/api\/internal\/threads\/([\w-]+)\/close$/) : null;
    if (!closeMatch) return PASS;
    if (!deps.ownsThread(from.id, fromThreadId)) {
      return json(res, 403, { error: "source conversation does not belong to sender" });
    }
    const threadId = closeMatch[1]!;
    const owner = [from, ...reachablePeers(store.bots, from)].find((bot) => store.taskByThread(bot.id, threadId));
    const task = owner ? store.taskByThread(owner.id, threadId) : undefined;
    if (!owner || !task || !deps.shown(threadId)) return json(res, 404, { error: "no such thread — call list_threads for the ones you can see" });
    if (owner.id !== from.id && task.openedBy?.botId !== from.id && !chiefTidies(from, task, task.openedBy ? store.bot(task.openedBy.botId) : undefined, owner)) {
      return json(res, 403, { error: "that thread is not yours to close — only the bot that opened it, its own bot, or (for a thread a bot opened) a Chief of Staff can" });
    }
    if (threadId === fromThreadId) return json(res, 400, { error: "you cannot close the thread you are speaking in — finish your turn instead" });
    if (coordinator.awaitingAnswer(threadId)) {
      return json(res, 409, { error: `#${task.title} is waiting on the person's answer to its question — it continues once they reply there, so leave it open` });
    }
    if (deps.threadBusy(owner.id, threadId) || deps.queuedThreadPosition(owner.id, threadId) !== null || coordinator.activeDirect(threadId)) {
      return json(res, 409, { error: `#${task.title} is still running — wait for it to finish (list_threads), or the person can stop it from the app` });
    }
    if (task.closedBy) {
      return json(res, 200, { closed: true, alreadyClosed: true, threadId, title: task.title, botName: owner.name, closedBy: task.closedBy.name, archived: task.archivedAt !== undefined });
    }
    store.appendMessage(threadId, {
      role: "bot",
      kind: "activity",
      from: { botId: from.id, name: from.name, color: from.color },
      tool: { name: serverLine(conversationLanguage(threadId), "server.teammates.closedBy", { bot: from.name }), ok: true },
    });
    if (task.unread) store.patchTask(owner.id, threadId, { unread: false });
    store.setTaskClosedBy(owner.id, threadId, { botId: from.id, name: from.name, at: Date.now() });
    return json(res, 200, { closed: true, threadId, title: task.title, botName: owner.name, archived: task.archivedAt !== undefined });
  };
}
