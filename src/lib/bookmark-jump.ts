import {
  formatBookmarkForComposer,
  type BookmarkRecord,
} from "../../shared/bookmarks";
import { appendComposerDraft } from "./drafts";
import { flashBookmarkQuote } from "./bookmark-quotes";
import { visibleMessages } from "@/state/snapshot-navigation";
import { api, MESSAGE_PAGE_SIZE, type Action, type AppState, type Message } from "@/state/store";

export const MAX_BOOKMARK_JUMP_PAGES = 20;

export type JumpBookmarkState = Pick<AppState, "bots" | "groups" | "transcriptGeneration" | "selectedId" | "activeView">;

async function loadThreadThroughMessage(
  owner: { threadId: string; messages: Message[]; hasMore?: boolean },
  messageId: string,
  generation: number,
  dispatch: React.Dispatch<Action>,
): Promise<{ found: boolean; messages: Message[] }> {
  if (owner.messages.some((m) => m.id === messageId)) {
    return { found: true, messages: owner.messages };
  }
  if (!owner.hasMore) {
    return { found: false, messages: owner.messages };
  }
  const older: Message[] = [];
  let before = owner.messages[0]?.id;
  let hasMore = true;
  let found = false;
  let pages = 0;
  while (before && hasMore && !found && pages < MAX_BOOKMARK_JUMP_PAGES) {
    pages += 1;
    const page = await api<{ messages?: Message[]; hasMore?: boolean }>(
      `/api/threads/${encodeURIComponent(owner.threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(before)}`,
    );
    const messages = page.messages ?? [];
    if (messages.length === 0) {
      hasMore = false;
      break;
    }
    older.unshift(...messages);
    found = messages.some((m) => m.id === messageId);
    hasMore = Boolean(page.hasMore);
    before = messages[0]?.id;
  }
  if (older.length) {
    dispatch({ type: "olderMessages", threadId: owner.threadId, generation, messages: older, hasMore });
  }
  return { found, messages: older.length ? [...older, ...owner.messages] : owner.messages };
}

export async function jumpToBookmark(
  bookmark: BookmarkRecord,
  stateOrGetState: JumpBookmarkState | (() => JumpBookmarkState),
  dispatch: React.Dispatch<Action>,
  threadsShown: boolean,
): Promise<{ status: "jumped" | "detached" | "unavailable" }> {
  if (bookmark.detached || !bookmark.messageId) {
    return { status: "detached" };
  }

  const readState = typeof stateOrGetState === "function" ? stateOrGetState : () => stateOrGetState;
  const initialState = readState();

  const bot = !bookmark.isGroup ? initialState.bots.find((b) => b.id === bookmark.botId) : undefined;
  const group = bookmark.isGroup ? initialState.groups.find((g) => g.id === bookmark.botId) : undefined;
  if (!bot && !group) return { status: "unavailable" };

  const ownerId = (bot ?? group)!.id;
  const switchAlone = bot && bot.threadId !== bookmark.threadId && !threadsShown ? bot : undefined;

  if (!switchAlone) dispatch({ type: "select", id: ownerId });

  let switchedOwner: { threadId: string; messages: Message[]; hasMore?: boolean; activeLeafId?: string | null } | undefined;

  if (bot && bot.threadId !== bookmark.threadId && !switchAlone) {
    const res = await api<{ bot?: any }>(`/api/bots/${encodeURIComponent(bot.id)}/tasks/${encodeURIComponent(bookmark.threadId)}`, {
      method: "POST",
    });
    if (res?.bot) {
      dispatch({ type: "taskSwitched", bot: res.bot });
      if (res.bot.threadId === bookmark.threadId) switchedOwner = res.bot;
    }
  }

  if (group && group.threadId !== bookmark.threadId) {
    const res = await api<{ group?: any }>(`/api/groups/${encodeURIComponent(group.id)}/tasks/${encodeURIComponent(bookmark.threadId)}`, {
      method: "POST",
    });
    if (res?.group) {
      dispatch({ type: "groupPatched", group: res.group });
      if (res.group.threadId === bookmark.threadId) switchedOwner = res.group;
    }
  }

  const stateAfterSwitch = readState();
  const latestBot = !bookmark.isGroup ? stateAfterSwitch.bots.find((b) => b.id === ownerId) : undefined;
  const latestGroup = bookmark.isGroup ? stateAfterSwitch.groups.find((g) => g.id === ownerId) : undefined;
  const openOwner = (latestBot?.threadId === bookmark.threadId ? latestBot : undefined)
    ?? (latestGroup?.threadId === bookmark.threadId ? latestGroup : undefined)
    ?? switchedOwner;

  let loadedMessages: Message[] | undefined;
  let messageExists = false;

  if (openOwner) {
    const loaded = await loadThreadThroughMessage(
      openOwner,
      bookmark.messageId,
      stateAfterSwitch.transcriptGeneration[bookmark.threadId] ?? 0,
      dispatch,
    );
    loadedMessages = loaded.messages;
    messageExists = loaded.found;
    if (!messageExists) {
      return { status: "unavailable" };
    }
  }

  const latestState = readState();
  const activeBot = !bookmark.isGroup ? latestState.bots.find((b) => b.id === ownerId) : undefined;
  const activeLeafId = (activeBot?.threadId === bookmark.threadId ? activeBot.activeLeafId : undefined)
    ?? (switchedOwner && "activeLeafId" in switchedOwner ? switchedOwner.activeLeafId : undefined);
  const effectiveMessages = loadedMessages
    ?? (activeBot?.threadId === bookmark.threadId ? activeBot.messages : undefined);

  // For 1:1 bot conversations, check if target message lies on a non-active branch; only switch when confirmed inactive.
  if (bot && effectiveMessages) {
    const msgPresent = effectiveMessages.some((m) => m.id === bookmark.messageId);
    if (!msgPresent) return { status: "unavailable" };
    const activePath = visibleMessages({ messages: effectiveMessages, activeLeafId: activeLeafId ?? undefined });
    const onActive = activePath.some((m: Message) => m.id === bookmark.messageId);
    if (!onActive) {
      try {
        const branch = await api<{ activeLeafId?: string }>(`/api/bots/${encodeURIComponent(bot.id)}/active-branch`, {
          method: "POST",
          body: JSON.stringify({ messageId: bookmark.messageId, threadId: bookmark.threadId }),
        });
        if (branch?.activeLeafId) {
          dispatch({ type: "threadActive", threadId: bookmark.threadId, activeLeafId: branch.activeLeafId });
        }
      } catch {
        // Message may have been removed or branch endpoint rejected; proceed to focus attempt
      }
    }
  }

  if (switchAlone) {
    dispatch({ type: "switchTask", botId: switchAlone.id, threadId: bookmark.threadId, whole: true });
  } else if (latestState.activeView !== "chat") {
    dispatch({ type: "showChat" });
  }

  dispatch({
    type: "focusMessage",
    threadId: bookmark.threadId,
    messageId: bookmark.messageId,
    ...(bookmark.targetKind === "quote" && bookmark.quoteExact ? { matchText: bookmark.quoteExact } : {}),
  });

  if (bookmark.targetKind === "quote") {
    void flashBookmarkQuote(bookmark);
  }

  return { status: "jumped" };
}

export function resolveCurrentComposerDraftId(
  state: Pick<AppState, "selectedId" | "bots" | "groups">,
  fallbackTarget?: { botId: string; threadId: string; isGroup: boolean },
): { draftId: string; label: string } | null {
  const group = state.groups.find((g) => g.id === state.selectedId);
  if (group) {
    return { draftId: `group:${group.id}:${group.threadId}`, label: group.name };
  }
  const bot = state.bots.find((b) => b.id === state.selectedId) ?? state.bots[0];
  if (bot) {
    return { draftId: `bot:${bot.id}:${bot.threadId}`, label: bot.name };
  }
  if (fallbackTarget) {
    return {
      draftId: fallbackTarget.isGroup
        ? `group:${fallbackTarget.botId}:${fallbackTarget.threadId}`
        : `bot:${fallbackTarget.botId}:${fallbackTarget.threadId}`,
      label: fallbackTarget.botId,
    };
  }
  return null;
}

export function bringBookmarkToComposer(
  bookmark: BookmarkRecord,
  state: Pick<AppState, "selectedId" | "bots" | "groups" | "activeView">,
  dispatch: React.Dispatch<Action>,
  options?: {
    sourceLabel?: string;
    notePrefix?: string;
    targetDraft?: { botId: string; threadId: string; isGroup: boolean };
  },
): boolean {
  const target = options?.targetDraft
    ? {
        draftId: options.targetDraft.isGroup
          ? `group:${options.targetDraft.botId}:${options.targetDraft.threadId}`
          : `bot:${options.targetDraft.botId}:${options.targetDraft.threadId}`,
      }
    : resolveCurrentComposerDraftId(state, {
        botId: bookmark.botId,
        threadId: bookmark.threadId,
        isGroup: bookmark.isGroup,
      });
  if (!target) return false;
  const formatted = formatBookmarkForComposer(bookmark, {
    sourceLabel: options?.sourceLabel,
    notePrefix: options?.notePrefix,
  });
  if (!formatted) return false;
  appendComposerDraft(target.draftId, formatted);
  if (state.activeView !== "chat") {
    dispatch({ type: "showChat" });
  }
  window.setTimeout(() => {
    document.querySelector<HTMLTextAreaElement>("[data-look='composer'] textarea")?.focus();
  }, 50);
  return true;
}
