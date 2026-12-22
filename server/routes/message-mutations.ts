import { DatabaseSync } from "node:sqlite";
import type { RequestAuth } from "../request-auth.ts";
import type { Message, Store } from "../store.ts";
import { messageTextRefusal } from "../message-text.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";
import { patchHistoryMessage, deleteHistoryMessage, getThreadState } from "../message-mutations.ts";

export interface MessageMutationRouteDeps {
  store: Store;
  db: () => DatabaseSync;
  threadBusy(botId: string, threadId: string): boolean;
  groupIsWorking?(group: any): boolean;
  groupThreadIsWorking?(groupId: string, threadId: string): boolean;
  phoneSecretSubmissions: { hasThread(threadId: string): boolean };
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
  broadcast(event: Record<string, unknown>): void;
  slimMessage?(msg: Message): any;
  forgetRoomSession?(threadId: string): void;
}

export function createMessageMutationRoutes(deps: MessageMutationRouteDeps): RouteHandler {
  const { store, db, threadBusy, groupIsWorking, groupThreadIsWorking, phoneSecretSubmissions, cloudThreadRefusal, broadcast, forgetRoomSession } = deps;
  const slim = deps.slimMessage ?? ((m: Message) => m);

  function isThreadBusy(threadId: string): boolean {
    for (const bot of store.bots) {
      if (threadBusy(bot.id, threadId)) return true;
    }
    const group = typeof store.groupByThread === "function"
      ? store.groupByThread(threadId)
      : store.groups?.find((g) => g.threadId === threadId || store.groupTasks?.(g.id)?.some((t) => t.threadId === threadId));
    if (group) {
      if (groupIsWorking && groupIsWorking(group)) return true;
      if (groupThreadIsWorking && groupThreadIsWorking(group.id, threadId)) return true;
      if (group.busyBotId) return true;
      if (group.memberIds?.some((botId: string) => threadBusy(botId, threadId))) return true;
    }
    return false;
  }

  return async function messageMutationRoutes(ctx: RouteContext): Promise<typeof PASS | void> {
    const { req, res, url, auth, method, path, json, readBody } = ctx;
    const m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)$/);
    if (!m) return PASS;

    const threadId = m[1];
    const messageId = m[2];

    // 1. PATCH /api/threads/:threadId/messages/:messageId
    if (method === "PATCH") {
      const notYours = cloudThreadRefusal(auth, threadId);
      if (notYours) {
        json(res, 404, { error: notYours });
        return;
      }

      // Check if thread (bot or group) is busy
      if (isThreadBusy(threadId)) {
        json(res, 409, { error: "Cannot edit message while thread is running" });
        return;
      }
      if (phoneSecretSubmissions.hasThread(threadId)) {
        json(res, 409, { error: "Cannot edit message while waiting for secret submission" });
        return;
      }

      const thread = getThreadState(store, threadId);
      const target = thread.messages.find((msg: Message) => msg.id === messageId);
      if (!target) {
        json(res, 404, { error: "Message not found in thread" });
        return;
      }
      if (target.kind !== "text") {
        json(res, 400, { error: "Only text messages may be edited" });
        return;
      }

      const body = await readBody(req);
      // Re-check busy status after awaiting body read
      if (isThreadBusy(threadId)) {
        json(res, 409, { error: "Cannot edit message while thread is running" });
        return;
      }
      if (phoneSecretSubmissions.hasThread(threadId)) {
        json(res, 409, { error: "Cannot edit message while waiting for secret submission" });
        return;
      }

      const parsed = typeof body === "string" ? (body ? JSON.parse(body) : {}) : (body ?? {});
      const newText = typeof parsed.text === "string" ? parsed.text : "";

      const refusal = messageTextRefusal(newText);
      if (refusal) {
        json(res, 400, { error: refusal });
        return;
      }

      const prevActiveLeafId = thread.activeLeafId;
      const sqliteDb = db();
      const updated = patchHistoryMessage(store, sqliteDb, threadId, messageId, newText);
      if (!updated) {
        json(res, 404, { error: "Message not found in thread" });
        return;
      }

      forgetRoomSession?.(threadId);

      // Broadcast update to phone and SSE clients using `kind`
      broadcast({
        kind: "message.updated",
        threadId,
        message: slim(updated.message),
      });

      // Broadcast updated digests if any were stripped/re-rendered
      if (updated.updatedDigests?.length) {
        for (const ud of updated.updatedDigests) {
          broadcast({
            kind: "message.patch",
            threadId,
            message: slim(ud),
          });
        }
      }

      if (updated.bookmarksAffected && updated.bookmarksAffected > 0) {
        broadcast({
          kind: "bookmarks.synced",
          threadId,
        });
      }

      // Broadcast invalidated compactions if any
      if (updated.deletedCompactionIds?.length) {
        broadcast({
          kind: "message.deleted",
          threadId,
          messageId: updated.deletedCompactionIds[0],
          deletedDigestIds: updated.deletedCompactionIds.slice(1),
          relinkedChildren: updated.relinkedChildren ?? [],
          activeLeafId: updated.newActiveLeafId ?? null,
        });
        if (updated.newActiveLeafId && updated.newActiveLeafId !== prevActiveLeafId) {
          broadcast({
            kind: "thread",
            threadId,
            activeLeafId: updated.newActiveLeafId,
          });
        }
      }

      json(res, 200, {
        ok: true,
        message: updated.message,
        ...(updated.deletedCompactionIds?.length
          ? {
              deletedCompactionIds: updated.deletedCompactionIds,
              relinkedChildren: updated.relinkedChildren ?? [],
              activeLeafId: updated.newActiveLeafId ?? null,
            }
          : {}),
      });
      return;
    }

    // 2. DELETE /api/threads/:threadId/messages/:messageId
    if (method === "DELETE") {
      const notYours = cloudThreadRefusal(auth, threadId);
      if (notYours) {
        json(res, 404, { error: notYours });
        return;
      }

      // Check if thread (bot or group) is busy
      if (isThreadBusy(threadId)) {
        json(res, 409, { error: "Cannot delete message while thread is running" });
        return;
      }
      if (phoneSecretSubmissions.hasThread(threadId)) {
        json(res, 409, { error: "Cannot delete message while waiting for secret submission" });
        return;
      }

      const thread = getThreadState(store, threadId);
      const target = thread.messages.find((msg: Message) => msg.id === messageId);
      if (!target) {
        json(res, 404, { error: "Message not found in thread" });
        return;
      }
      if (target.kind !== "text") {
        json(res, 400, { error: "Only text messages may be deleted" });
        return;
      }

      const bookmarkModeParam = url?.searchParams?.get("bookmarkMode");
      const bookmarkMode = bookmarkModeParam === "delete" ? "delete" : "detach";
      const sqliteDb = db();
      const result = deleteHistoryMessage(store, sqliteDb, threadId, messageId, { bookmarkMode });
      if (!result) {
        json(res, 404, { error: "Message not found in thread" });
        return;
      }

      forgetRoomSession?.(threadId);

      // Broadcast delete to phone and SSE clients using `kind`
      broadcast({
        kind: "message.deleted",
        threadId,
        messageId,
        relinkedChildren: result.relinkedChildren,
        activeLeafId: result.newActiveLeafId,
        pinnedMessageId: result.pinnedMessageIdCleared ? null : undefined,
        deletedDigestIds: result.deletedDigestIds,
      });

      // Broadcast updated digests if any (H2)
      if (result.updatedDigests?.length) {
        for (const ud of result.updatedDigests) {
          broadcast({
            kind: "message.patch",
            threadId,
            message: slim(ud),
          });
        }
      }

      if (result.bookmarksAffected && result.bookmarksAffected > 0) {
        broadcast({
          kind: "bookmarks.synced",
          threadId,
        });
      }

      // Also broadcast thread activeLeafId if it changed and non-null
      if (result.newActiveLeafId) {
        broadcast({
          kind: "thread",
          threadId,
          activeLeafId: result.newActiveLeafId,
        });
      }

      json(res, 200, {
        ok: true,
        deletedMessageId: messageId,
        relinkedChildren: result.relinkedChildren,
        activeLeafId: result.newActiveLeafId,
        deletedDigestIds: result.deletedDigestIds,
        pinnedMessageIdCleared: Boolean(result.pinnedMessageIdCleared),
        bookmarksAffected: result.bookmarksAffected ?? 0,
        bookmarkMode,
      });
      return;
    }

    return PASS;
  };
}
