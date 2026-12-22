export type BookmarkMode = "detach" | "delete";

import { api, type AppState, type Message } from "./store";
import { refreshThreadBookmarks } from "./bookmarks";

export function reduceMessageUpdated(
  state: AppState,
  threadId: string,
  message: Message,
): AppState {
  let next = state;
  const bot = next.bots.find((b) => b.threadId === threadId);
  if (bot) {
    next = {
      ...next,
      bots: next.bots.map((b) =>
        b.id === bot.id
          ? {
              ...b,
              messages: b.messages.map((m) => (m.id === message.id ? message : m)),
            }
          : b,
      ),
    };
  }
  const group = next.groups.find((g) => g.threadId === threadId);
  if (group) {
    next = {
      ...next,
      groups: next.groups.map((g) =>
        g.threadId === threadId
          ? {
              ...g,
              messages: g.messages.map((m) => (m.id === message.id ? message : m)),
            }
          : g,
      ),
    };
  }
  if (next.forkPanel && next.forkPanel.threadId === threadId) {
    next = {
      ...next,
      forkPanel: {
        ...next.forkPanel,
        messages: next.forkPanel.messages.map((m) => (m.id === message.id ? message : m)),
      },
    };
  }
  return next;
}

export function reduceMessageDeleted(
  state: AppState,
  threadId: string,
  messageId: string,
  relinkedChildren: Array<{ id: string; parentId: string | null }>,
  activeLeafId: string | null | undefined,
  pinnedMessageId?: string | null,
  deletedDigestIds?: string[],
): AppState {
  const toDelete = new Set([messageId, ...(deletedDigestIds ?? [])]);
  const remove = (messages: Message[]) =>
    messages
      .filter((m) => !toDelete.has(m.id))
      .map((m) => {
        const relink = relinkedChildren?.find((rc) => rc.id === m.id);
        return relink ? { ...m, parentId: relink.parentId } : m;
      });

  let next = state;
  const bot = next.bots.find((b) => b.threadId === threadId);
  if (bot) {
    next = {
      ...next,
      bots: next.bots.map((b) =>
        b.id === bot.id
          ? {
              ...b,
              messages: remove(b.messages),
              activeLeafId: activeLeafId !== undefined ? activeLeafId : b.activeLeafId,
              pinnedMessageId: pinnedMessageId === null ? undefined : (pinnedMessageId ?? b.pinnedMessageId),
            }
          : b,
      ),
    };
  }
  const group = next.groups.find((g) => g.threadId === threadId);
  if (group) {
    next = {
      ...next,
      groups: next.groups.map((g) =>
        g.threadId === threadId
          ? {
              ...g,
              messages: remove(g.messages),
              pinnedMessageId: pinnedMessageId === null ? undefined : (pinnedMessageId ?? g.pinnedMessageId),
            }
          : g,
      ),
    };
  }
  if (next.forkPanel && next.forkPanel.threadId === threadId) {
    next = {
      ...next,
      forkPanel: {
        ...next.forkPanel,
        messages: remove(next.forkPanel.messages),
        activeLeafId: activeLeafId !== undefined ? activeLeafId : next.forkPanel.activeLeafId,
      },
    };
  }
  return next;
}

export function handleMessageMutationEffect(
  action: { type: string; [key: string]: any },
  rawDispatch: (action: any) => void,
  showError: (err: any) => void,
): boolean {
  if (action.type === "patchHistoryMessage") {
    void api(`/api/threads/${action.threadId}/messages/${action.messageId}`, {
      method: "PATCH",
      body: JSON.stringify({ text: action.text }),
    })
      .then((body) => {
        if (body?.message) {
          rawDispatch({ type: "messageUpdated", threadId: action.threadId, message: body.message });
        }
        if (body?.deletedCompactionIds?.length) {
          rawDispatch({
            type: "messageDeleted",
            threadId: action.threadId,
            messageId: body.deletedCompactionIds[0],
            deletedDigestIds: body.deletedCompactionIds.slice(1),
            relinkedChildren: body.relinkedChildren ?? [],
            activeLeafId: body.activeLeafId ?? null,
          });
        }
      })
      .catch(showError);
    return true;
  }
  if (action.type === "deleteHistoryMessage") {
    const bookmarkMode = action.bookmarkMode === "delete" ? "delete" : "detach";
    void api(`/api/threads/${action.threadId}/messages/${action.messageId}?bookmarkMode=${bookmarkMode}`, {
      method: "DELETE",
    })
      .then((body) => {
        if (body?.ok) {
          rawDispatch({
            type: "messageDeleted",
            threadId: action.threadId,
            messageId: body.deletedMessageId,
            relinkedChildren: body.relinkedChildren ?? [],
            activeLeafId: body.activeLeafId ?? null,
            pinnedMessageId: body.pinnedMessageIdCleared ? null : undefined,
            deletedDigestIds: body.deletedDigestIds,
          });
          if (body.bookmarksAffected && body.bookmarksAffected > 0) {
            void refreshThreadBookmarks(action.threadId);
          }
        }
      })
      .catch(showError);
    return true;
  }
  return false;
}

export function handleMessageMutationFrame(
  frame: { kind: string; [key: string]: any },
  rawDispatch: (action: any) => void,
): boolean {
  if (frame.kind === "message.updated") {
    rawDispatch({ type: "messageUpdated", threadId: frame.threadId, message: frame.message as Message });
    return true;
  }
  if (frame.kind === "message.deleted") {
    rawDispatch({
      type: "messageDeleted",
      threadId: frame.threadId,
      messageId: frame.messageId,
      relinkedChildren: frame.relinkedChildren,
      activeLeafId: frame.activeLeafId,
      pinnedMessageId: frame.pinnedMessageId,
      deletedDigestIds: frame.deletedDigestIds,
    });
    return true;
  }
  return false;
}
