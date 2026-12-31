import { t } from "@/lib/i18n";
import { noteRuntimeTurn } from "@/lib/stop-turn";
import { placeUnreadDivider, threadOpensUnread, threadReadCursor, unreadDividerFor } from "@/lib/unread-divider";
import { withOneChief } from "../../shared/bot-owner";
import type { RuntimeEvent } from "../../shared/runtime-events";
import { movesThreadToTop } from "../../shared/wire";
import { addForkOptimistic, hydrateForkPanelTail, reduceForkPanel, removeForkOptimistic } from "./fork-panel";
import { mergeConversationTail, mergeHydratedConversationMessages } from "./lazy-messages";
import { reduceOlderMessages, reduceTrimHeldMessages } from "./message-history";
import { reduceMessageDeleted, reduceMessageUpdated } from "./message-mutations-client";
import { optimisticMessageId, optimisticUserMessage } from "./optimistic-send";
import { reconcileSnapshotQueues, rememberConsumedQueueId, replaceBotQueues } from "./queue-receipts";
import { patchedGroups, snapshotPatch } from "./room-frames";
import { keepBotNavigation, keepGroupNavigation, navigatedSince, visibleMessages } from "./snapshot-navigation";
import { patchGroupTask } from "./thread-edits";
import { closeTrayUnlessShown, closeUnpinnedTray } from "./thread-navigation";
import { bumpThreadUpdatedAt, mergeTaskStamps, rewindThreadUpdatedAt } from "./thread-stamps";
import { latestDescendantLeaf } from "./thread-tail-sync";
import { reconcileModelVariantSessions, updateBot, withMascotMotion } from "./view-reducer";
import type { Action, AppState, Bot, Message, OptionCardData, Task, TaskUpdatePatch } from "./store";

export function currentTaskBot(bot: Bot, threadId = bot.threadId): Bot {
  const task = bot.tasks?.find((candidate) => candidate.threadId === threadId);
  if (!task) return bot;
  return {
    ...bot,
    threadId,
    modelSelection: task.modelSelection ?? bot.modelSelection, approvalMode: task.approvalMode ?? (task.autoApprove === undefined ? bot.approvalMode : undefined),
    autoApprove: task.autoApprove ?? bot.autoApprove, alwaysAllow: task.alwaysAllow ?? bot.alwaysAllow,
    activity: task.activity ?? bot.activity, busy: task.busy ?? (task.activity ? task.activity === "working" || task.activity === "waiting-on-you" : bot.busy),
    unread: task.unread ?? bot.unread, pinnedMessageId: task.pinnedMessageId,
    turnStartedAt: task.turnStartedAt ?? null, waitingForTeammates: task.waitingForTeammates ?? false,
  };
}

export function taskPatchFields(patch: TaskUpdatePatch): Partial<Task> {
  const {
    acknowledgeLocalAuto: _localAck, updateBotDefault: _modelDefault,
    resetApprovalToAsk,
    projectId,
    archivedAt,
    snoozedUntil,
    surface,
    pinned,
    link,
    ...fields
  } = patch;
  return {
    ...fields,
    ...(resetApprovalToAsk ? { approvalMode: "ask", autoApprove: false, alwaysAllow: [] } : {}),
    ...(projectId === undefined ? {} : { projectId: projectId ?? undefined }),
    ...(archivedAt === undefined ? {} : { archivedAt: archivedAt ?? undefined }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil: snoozedUntil ?? undefined }),
    ...(surface === undefined ? {} : { surface: surface ?? undefined, surfaceAuto: undefined }),
    ...(pinned === undefined ? {} : { pinned: pinned ? true : undefined }),
    ...(link === undefined ? {} : { link: link ?? undefined }),
  };
}

function openedUnreadDivider(
    state: AppState, threadId: string,
    unread: boolean, messages: readonly Message[],
  lastReadMessageId?: string,
  hasMore?: boolean,
): AppState["unreadDivider"] {
  return unread
    ? unreadDividerFor(threadId, messages, lastReadMessageId, hasMore)
    : placeUnreadDivider(state.unreadDivider?.threadId === threadId ? state.unreadDivider : null, threadId, messages, Boolean(hasMore));
}

function bumpTranscriptGeneration(state: AppState, threadId: string | undefined | null): AppState {
  if (!threadId) return state;
  return {
    ...state,
    transcriptGeneration: {
      ...state.transcriptGeneration,
      [threadId]: (state.transcriptGeneration[threadId] ?? 0) + 1,
    },
  };
}

function withPatchedCard(messages: Message[], messageId: string, patch: Partial<OptionCardData>): Message[] {
  return messages.map((m) => (m.id === messageId && m.card ? { ...m, card: { ...m.card, ...patch } } : m));
}

function patchCard(state: AppState, botId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return updateBot(state, botId, (b) => ({ ...b, messages: withPatchedCard(b.messages, messageId, patch) }));
}

function patchGroupCard(state: AppState, groupId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return {
    ...state,
    groups: state.groups.map((g) => (g.id === groupId ? { ...g, messages: withPatchedCard(g.messages, messageId, patch) } : g)),
  };
}

export function cardMessages(state: AppState, botId: string, groupId?: string, threadId?: string): Message[] | undefined {
  const panel = state.forkPanel;
  if (threadId && panel?.threadId === threadId && panel.kind === (groupId ? "group" : "bot") && panel.ownerId === (groupId ?? botId)) {
    return panel.messages;
  }
  const host = groupId ? state.groups.find((group) => group.id === groupId) : state.bots.find((bot) => bot.id === botId);
  return !threadId || host?.threadId === threadId ? host?.messages : undefined;
}

function patchThreadCard(state: AppState, action: { botId: string; messageId: string; threadId?: string; groupId?: string }, patch: Partial<OptionCardData>,): AppState {
  const panel = state.forkPanel;
  if (action.threadId && panel?.threadId === action.threadId && panel.kind === (action.groupId ? "group" : "bot") && panel.ownerId === (action.groupId ?? action.botId)) {
    return { ...state, forkPanel: { ...panel, messages: withPatchedCard(panel.messages, action.messageId, patch) } };
  }
  if (action.groupId) {
    const group = state.groups.find((candidate) => candidate.id === action.groupId);
    return !action.threadId || group?.threadId === action.threadId ? patchGroupCard(state, action.groupId, action.messageId, patch) : state;
  }
  const bot = state.bots.find((candidate) => candidate.id === action.botId);
  return !action.threadId || bot?.threadId === action.threadId ? patchCard(state, action.botId, action.messageId, patch) : state;
}

export function openOnboardingCard(bot: Bot): Message | undefined {
  return bot.messages.find(
    (message) => message.kind === "options" && message.card && !message.card.requestId && !message.card.dismissed,
  );
}

function dismissOnboardingCard(state: AppState, botId: string): AppState {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const quiz = bot ? openOnboardingCard(bot) : undefined;
  return quiz ? patchCard(state, botId, quiz.id, { dismissed: true }) : state;
}

function dropPendingSwitch(state: AppState, botId: string, threadId?: string): AppState {
  const target = state.bots.find((bot) => bot.id === botId)?.switchingTo;
  if (!target || (threadId && target !== threadId)) return state;
  const { [target]: _dropped, ...backgroundThreadEvents } = state.backgroundThreadEvents;
  return updateBot({ ...state, backgroundThreadEvents }, botId, (bot) => ({ ...bot, switchingTo: undefined, heldUnread: undefined }));
}

function mergeSwitchTasks(previous: Bot, incoming: Bot): Bot["tasks"] {
  const tasks = mergeTaskStamps(previous.tasks, incoming.tasks);
  const cursor = previous.tasks?.find((task) => task.threadId === incoming.threadId)?.lastReadMessageId;
  if (!cursor) return tasks;
  return tasks?.map((task) => {
    if (task.threadId !== incoming.threadId || task.lastReadMessageId === cursor) return task;
    const index = (id: string) => incoming.messages?.findIndex((message) => message.id === id) ?? -1;
    return !task.lastReadMessageId || index(cursor) > index(task.lastReadMessageId) ? { ...task, lastReadMessageId: cursor } : task;
  });
}

export function runtimeFrameAction(event: RuntimeEvent): Action | null {
  noteRuntimeTurn(event);
  return event.type === "turn.started" || event.type === "session.model-variants" || event.type === "turn.completed"
    ? { type: "modelVariantRuntime", event }
    : null;
}

/**
 * Pure reducer slice for chat conversations, thread switches, optimistic sends, history branches,
 * queues, and pre-snapshot buffered frames. Returns `null` for view/peripheral actions.
 */
export function reduceChatState(
    state: AppState, action: Action,
  rootReducer: (current: AppState, nextAction: Action) => AppState,
): AppState | null {
  if (action.type === "optimisticMessageRemoved") state = removeForkOptimistic(state, action);
  if (
    action.type === "messageAdded" ||
    action.type === "messagePatched" ||
    action.type === "threadActive" ||
    action.type === "optimisticMessageRemoved"
  ) {
    const owner = state.bots.find(
      (bot) =>
        bot.switchingTo === action.threadId ||
        bot.threadId === action.threadId ||
        bot.tasks?.some((task) => task.threadId === action.threadId),
    );
    if (owner?.switchingTo === action.threadId || (owner?.awaitingThreadSnapshot && owner.threadId === action.threadId)) {
      const frames = state.backgroundThreadEvents[action.threadId] ?? [];
      const last = frames.at(-1);
      const replace = action.type === "messagePatched" && last?.type === "messagePatched" && last.message.id === action.message.id;
      state = {
        ...state,
        backgroundThreadEvents: {
          ...state.backgroundThreadEvents,
          [action.threadId]: [...(replace ? frames.slice(0, -1) : frames), action],
        },
      };
    }
    if (owner && (owner.threadId !== action.threadId || owner.awaitingThreadSnapshot)) {
      return (action.type === "messageAdded" || action.type === "messagePatched") && movesThreadToTop(action.message)
        ? bumpThreadUpdatedAt(state, action.threadId, action.message.at, true, action.message.turnCompletedAt ?? action.message.at)
        : action.type === "messageAdded"
          ? bumpThreadUpdatedAt(state, action.threadId, action.message.at)
          : state;
    }
  }

  switch (action.type) {
    case "hydrate": {
      const known = (id: string) => action.bots.some((b) => b.id === id) || action.groups.some((g) => g.id === id);
      const resume = action.resumeId;
      const resumed =
        resume && (action.bots.some((b) => b.id === resume && !b.hidden) || action.groups.some((g) => g.id === resume)) ? resume : "";
      const selectedId = state.selectedId && known(state.selectedId) ? state.selectedId : resumed || (action.bots[0]?.id ?? "");
      const hydrated = {
        ...state,
        bots: action.bots.map((sent) => {
          const bot = sent.messages ? sent : { ...sent, messages: [] };
          const previous = state.bots.find((candidate) => candidate.id === bot.id);
          const sameThreadWithExisting = Boolean(previous && previous.threadId === bot.threadId && previous.messages.length > 0);
          const mergedBot = previous
            ? {
                ...bot,
                tasks: mergeTaskStamps(previous.tasks, bot.tasks),
                ...(sameThreadWithExisting
                  ? {
                      messages: mergeHydratedConversationMessages(previous.messages, bot.messages, { replaceOnDisjoint: true }),
    hasMore: bot.messages.length === 0 ? previous.hasMore : (bot.hasMore ?? previous.hasMore), activeLeafId: bot.messages.length === 0 && bot.activeLeafId === undefined ? previous.activeLeafId : bot.activeLeafId,
                    }
                  : {}),
              }
            : bot;
          return keepBotNavigation(
            previous,
            mergedBot,
            action.preserveNavigation === true && navigatedSince(previous, action.navigationSince, state.transcriptGeneration),
            action.taskIdsAtStart,
          );
        }),
        groups: action.groups.map((sent) => {
          const group = sent.messages ? sent : { ...sent, messages: [] };
          const previous = state.groups.find((candidate) => candidate.id === group.id);
          const sameThreadWithExisting = Boolean(previous && previous.threadId === group.threadId && previous.messages.length > 0);
          const merged = previous
            ? {
                ...group,
                tasks: mergeTaskStamps(previous.tasks, group.tasks),
                ...(sameThreadWithExisting
                  ? {
                      messages: mergeHydratedConversationMessages(previous.messages, group.messages, { replaceOnDisjoint: true }),
                      hasMore: group.messages.length === 0 ? previous.hasMore : (group.hasMore ?? previous.hasMore),
                    }
                  : {}),
              }
            : group;
          if (merged.description === null) merged.description = undefined;
          return keepGroupNavigation(
            previous,
            merged,
            action.preserveNavigation === true && navigatedSince(previous, action.navigationSince, state.transcriptGeneration),
            action.taskIdsAtStart,
          );
        }),
    sections: action.sections ?? [], computerControl: action.computerControl,
        selectedId,
        hydrated: true as const,
        backgroundThreadEvents: {} as AppState["backgroundThreadEvents"],
        loadingOlder: {},
        transcriptGeneration: {},
        modelVariantSessions: {},
      };
      for (const bot of hydrated.bots) {
        const target = bot.switchingTo;
        if (target && state.backgroundThreadEvents[target]) hydrated.backgroundThreadEvents[target] = state.backgroundThreadEvents[target];
      }
      const held = [...hydrated.bots, ...hydrated.groups].find((owner) => owner.threadId === state.unreadDivider?.threadId);
      if (held) hydrated.unreadDivider = placeUnreadDivider(state.unreadDivider, held.threadId, visibleMessages(held), Boolean(held.hasMore));
      return reconcileSnapshotQueues(
        action.botQueuedMessages ? replaceBotQueues(hydrated, action.botQueuedMessages) : hydrated,
        [...action.bots, ...action.groups],
      );
    }
    case "conversationMessagesHydrated": {
      if (action.kind === "fork") {
        return hydrateForkPanelTail(state, action);
      }
      if (action.kind === "bot") {
        let changed = false;
        const bots = state.bots.map((bot) => {
          if (bot.id !== action.id || bot.threadId !== action.threadId) return bot;
          changed = true;
          const tail = mergeConversationTail(bot, action, action.atStart?.messages);
          const baseLeaf = action.activeLeafId === undefined ? (bot.activeLeafId ?? null) : action.activeLeafId;
          const activeLeafId =
            action.activeLeafId === undefined && bot.activeLeafId === undefined
              ? undefined
              : latestDescendantLeaf(tail.messages, baseLeaf);
          return { ...bot, ...tail, activeLeafId };
        });
        if (!changed) return state;
        let next: AppState = { ...state, bots };
        if (next.forkPanel?.threadId === action.threadId) {
          next = hydrateForkPanelTail(next, action);
        }
        const owner = bots.find((bot) => bot.id === action.id);
        if (owner && state.unreadDivider?.threadId === owner.threadId) {
          next.unreadDivider = placeUnreadDivider(state.unreadDivider, owner.threadId, visibleMessages(owner), Boolean(owner.hasMore));
        }
        return next;
      }
      let changed = false;
      const groups = state.groups.map((group) => {
        if (group.id !== action.id || group.threadId !== action.threadId) return group;
        changed = true;
        return { ...group, ...mergeConversationTail(group, action, action.atStart?.messages) };
      });
      if (!changed) return state;
      let next: AppState = { ...state, groups };
      if (next.forkPanel?.threadId === action.threadId) {
        next = hydrateForkPanelTail(next, action);
      }
      const owner = groups.find((group) => group.id === action.id);
      if (owner && state.unreadDivider?.threadId === owner.threadId) {
        next.unreadDivider = placeUnreadDivider(state.unreadDivider, owner.threadId, visibleMessages(owner), Boolean(owner.hasMore));
      }
      return next;
    }
    case "loadOlderMessages":
      return state.loadingOlder[action.threadId]
        ? state
        : { ...state, loadingOlder: { ...state.loadingOlder, [action.threadId]: true } };
    case "olderMessages": return reduceOlderMessages(state, action);
    case "trimHeldMessages": return reduceTrimHeldMessages(state, action);
    case "botQueues": return reconcileSnapshotQueues(replaceBotQueues(state, action.queues), [...state.bots, ...state.groups]);
    case "forkMessage":
    case "openForkPanel":
    case "forkPanelLoaded":
    case "forkPanelLoadFailed":
    case "forkPanelMessage":
    case "forkPanelActive":
    case "closeForkPanel": return reduceForkPanel(state, action);
    case "groupPatched": {
      const fenced = action.group.messages ? bumpTranscriptGeneration(state, action.group.threadId) : state;
      const groups = patchedGroups(state.groups, action.group);
      const held = action.group.messages && groups.find((g) => g.id === action.group.id && g.threadId === state.unreadDivider?.threadId);
      return {
        ...fenced,
        groups,
        ...(held ? { unreadDivider: placeUnreadDivider(state.unreadDivider, held.threadId, visibleMessages(held), Boolean(held.hasMore)) } : {}),
      };
    }
    case "groupSnapshot": {
      const group = snapshotPatch(state, action);
      return group ? rootReducer(state, { type: "groupPatched", group }) : state;
    }
    case "select": {
      const room = state.groups.find((g) => g.id === action.id);
      if (room) {
        return {
          ...(action.id === state.selectedId && state.activeView === "chat" ? state : closeUnpinnedTray(state)),
          unreadDivider: openedUnreadDivider(
            state,
            room.threadId,
            room.tasks?.find((task) => task.threadId === room.threadId)?.unread ?? room.unread,
            room.messages,
            room.lastReadMessageId,
            room.hasMore,
          ),
    activeView: "chat", selectedId: action.id,
          forkPanel: null,
          groups: state.groups.map((g) => {
            if (g.id !== action.id) return g;
            const tasks = g.tasks?.map((task) => (task.threadId === g.threadId ? { ...task, unread: false } : task));
            return { ...g, tasks, unread: tasks ? tasks.some((task) => task.unread) : false };
          }),
        };
      }
      const opened = state.bots.find((b) => b.id === action.id);
      return updateBot(
        withMascotMotion(
          {
            ...(action.id === state.selectedId && state.activeView === "chat" ? state : closeUnpinnedTray(state)),
            unreadDivider: opened
              ? openedUnreadDivider(state, opened.threadId, threadOpensUnread(opened), visibleMessages(opened), threadReadCursor(opened), opened.hasMore)
              : state.unreadDivider,
    activeView: "chat", selectedId: action.id,
            forkPanel: null,
          },
          action.id,
          "switch",
        ),
        action.id,
        (b) => ({
          ...b,
          unread: Boolean(b.tasks?.some((task) => task.threadId !== b.threadId && task.unread)),
          tasks: b.tasks?.map((task) => (task.threadId === b.threadId ? { ...task, unread: false } : task)),
        }),
      );
    }
    case "answerCard": {
      const card = cardMessages(state, action.botId, action.groupId, action.threadId)?.find((message) => message.id === action.messageId)?.card;
      const patched = patchThreadCard(state, action, {
        answered: action.answer,
        ...(card?.requestId ? { pendingAnswer: action.answer } : action.groupId ? {} : { dismissed: true }),
      });
      return action.groupId ? patched : withMascotMotion(patched, action.botId, "working");
    }
    case "answerCardFailed": {
      const card = cardMessages(state, action.botId, action.groupId, action.threadId)?.find((message) => message.id === action.messageId)?.card;
      if (card?.pendingAnswer !== action.answer) return state;
      return patchThreadCard(state, action, { answered: undefined, pendingAnswer: undefined });
    }
    case "dismissCard": return patchThreadCard(state, action, { dismissed: true });
    case "decideRequest": return state;
    case "botAdded":
      return withMascotMotion(
        {
          ...(action.preserveSelection || action.bot.id === state.selectedId ? state : closeUnpinnedTray(state)),
          bots: [action.bot.messages ? action.bot : { ...action.bot, messages: [] }, ...state.bots.filter((bot) => bot.id !== action.bot.id)],
          ...(action.preserveSelection ? {} : { activeView: "chat" as const, selectedId: action.bot.id }),
        },
        action.bot.id,
        "arrive",
      );
    case "deleteBot": {
      const bots = state.bots.filter((b) => b.id !== action.botId);
      const selectedId = state.selectedId === action.botId ? (bots.find((b) => !b.hidden)?.id ?? bots[0]?.id ?? "") : state.selectedId;
      const { [action.botId]: _deleted, ...deletingBots } = state.deletingBots;
      return reconcileModelVariantSessions({ ...state, bots, selectedId, deletingBots });
    }
    case "botDeletionPending": {
      if (action.on) {
        if (state.deletingBots[action.botId]) return state;
        return { ...state, deletingBots: { ...state.deletingBots, [action.botId]: true } };
      }
      if (!state.deletingBots[action.botId]) return state;
      const { [action.botId]: _settled, ...deletingBots } = state.deletingBots;
      return { ...state, deletingBots };
    }
    case "markUnread": return updateBot(withMascotMotion(state, action.botId, "surprise"), action.botId, (b) => ({ ...b, unread: true }));
    case "botPatched": {
      const before = state.bots.find((b) => b.id === action.bot.id);
      if (!before) {
        const added = {
          ...state,
          bots: [{ ...action.bot, messages: action.bot.messages ?? [] }, ...state.bots],
        };
        return reconcileSnapshotQueues(added, [action.bot]);
      }
      const kind =
        action.bot.unread && !before?.unread
          ? "surprise"
          : action.bot.busy === true && !before?.busy
            ? "working"
            : action.bot.busy === false && before?.busy
              ? "celebrate"
              : null;
      const motioned = kind ? withMascotMotion(state, action.bot.id, kind) : state;
      const animated =
        action.bot.busy === false && before?.busy && motioned.computerStarts[action.bot.id]
          ? rootReducer(motioned, { type: "computerStart", botId: action.bot.id, start: null })
          : motioned;
      const next = action.bot.chiefOfStaff ? { ...animated, bots: withOneChief(animated.bots, action.bot) } : animated;
      const switchedThread =
        typeof action.bot.threadId === "string" &&
        action.bot.threadId !== before.threadId &&
        !action.bot.tasks?.some((task) => task.threadId === before.threadId);
      let switching = next;
      if (switchedThread && before.switchingTo !== action.bot.threadId) {
        const { [action.bot.threadId]: _stale, ...otherThreadEvents } = next.backgroundThreadEvents;
        switching = { ...next, backgroundThreadEvents: otherThreadEvents };
      }
      if ((switchedThread || (before.awaitingThreadSnapshot && action.bot.threadId === before.threadId)) && Array.isArray(action.bot.messages)) {
        return rootReducer(switching, {
          type: "taskSwitched",
          bot: {
            ...before,
            ...action.bot,
    statusAvatars: action.bot.statusAvatars, computer: action.bot.computer,
    section: action.bot.section, toolScope: action.bot.toolScope,
    managedSections: action.bot.managedSections, messages: action.bot.messages,
    browserProfile: action.bot.browserProfile, vpsAlias: action.bot.vpsAlias,
    phoneApps: action.bot.phoneApps, onlyPeopleAdded: action.bot.onlyPeopleAdded,
          },
        });
      }
      const patched = updateBot(switching, action.bot.id, (b) => ({
        ...b,
        ...action.bot,
    threadId: switchedThread ? action.bot.threadId : b.threadId, activeLeafId: switchedThread ? null : b.activeLeafId,
    awaitingThreadSnapshot: switchedThread || b.awaitingThreadSnapshot, statusAvatars: action.bot.statusAvatars,
    browserProfile: action.bot.browserProfile, computer: action.bot.computer,
    toolScope: action.bot.toolScope, section: action.bot.section,
    managedSections: action.bot.managedSections, vpsAlias: action.bot.vpsAlias,
    phoneApps: action.bot.phoneApps, onlyPeopleAdded: action.bot.onlyPeopleAdded,
        tasks: action.bot.tasks ? mergeTaskStamps(b.tasks, action.bot.tasks) : b.tasks,
    messages: switchedThread ? [] : b.messages, hasMore: switchedThread ? undefined : b.hasMore,
      }));
      const demoted = Boolean(before.defaultBot) && !action.bot.defaultBot;
      return reconcileModelVariantSessions(
        demoted ? { ...patched, notice: { kind: "note" as const, botName: null, text: t("defaultBot.demoted", { name: action.bot.name }) } } : patched,
      );
    }
    case "messageAdded": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = state.groups.find((g) => g.threadId === action.threadId || g.tasks?.some((task) => task.threadId === action.threadId));
        if (!group) return state;
        if (group.threadId === action.threadId && group.messages.some((m) => m.id === action.message.id)) return state;
        const stamped = bumpThreadUpdatedAt(state, action.threadId, action.message.at, movesThreadToTop(action.message), action.message.turnCompletedAt ?? action.message.at);
        if (group.threadId !== action.threadId) return stamped;
        const optimisticIndex = action.message.sendId
          ? group.messages.findIndex((message) => message.id === optimisticMessageId(action.message.sendId!))
          : -1;
        return {
          ...stamped,
          groups: stamped.groups.map((g) =>
            g.id === group.id
              ? {
                  ...g,
                  messages:
                    optimisticIndex >= 0
                      ? g.messages.map((message, index) => (index === optimisticIndex ? action.message : message))
                      : [...g.messages, action.message],
                }
              : g,
          ),
        };
      }
      if (bot.messages.some((message) => message.id === action.message.id)) return state;
      const stamped = bumpThreadUpdatedAt(state, action.threadId, action.message.at, movesThreadToTop(action.message), action.message.turnCompletedAt ?? action.message.at);
      const optimisticId = action.message.sendId ? optimisticMessageId(action.message.sendId) : null;
      const optimisticIndex = optimisticId ? bot.messages.findIndex((message) => message.id === optimisticId) : -1;
      if (optimisticIndex >= 0) {
        return updateBot(stamped, bot.id, (current) => {
          const parentIndex = action.message.parentId
            ? current.messages.findIndex((message) => message.id === action.message.parentId)
            : -1;
          const relinked = current.messages.map((message) =>
            message.parentId === optimisticId ? { ...message, parentId: action.message.id } : message,
          );
          const messages =
            parentIndex > optimisticIndex
              ? [...relinked.filter((_, index) => index !== optimisticIndex), action.message]
              : relinked.map((message, index) => (index === optimisticIndex ? action.message : message));
          const adoptsLeaf =
            current.activeLeafId === optimisticId ||
            (action.message.parentId ?? null) === (current.activeLeafId ?? null);
          return {
            ...current,
            messages,
            activeLeafId: adoptsLeaf ? latestDescendantLeaf(messages, action.message.id) : current.activeLeafId,
          };
        });
      }
      const next = updateBot(stamped, bot.id, (b) => {
        const messages = [...b.messages, action.message];
        const adoptsLeaf = (action.message.parentId ?? null) === (b.activeLeafId ?? null);
        return {
          ...b,
          messages,
          activeLeafId: adoptsLeaf ? latestDescendantLeaf(messages, action.message.id) : b.activeLeafId,
        };
      });
      const motion =
        action.message.role === "user" && action.message.kind === "text" && Boolean(action.message.queueId)
          ? "working"
          : action.message.kind === "options"
            ? "thinking"
            : action.message.kind === "activity"
              ? action.message.tool?.ok === false
                ? "failure"
                : action.message.tool?.ok === true
                  ? "success"
                  : "working"
              : action.message.role === "bot" && action.message.kind === "text"
                ? "blink"
                : null;
      return motion ? withMascotMotion(next, bot.id, motion) : next;
    }
    case "optimisticMessageRemoved": {
      const id = optimisticMessageId(action.sendId);
      const remove = (messages: Message[], optimistic: Message) =>
        messages
          .filter((message) => message.id !== id)
          .map((message) => {
            const reparented = message.parentId === id ? { ...message, parentId: optimistic.parentId ?? null } : message;
            return reparented.optimisticThreadOrderAt === optimistic.at
              ? { ...reparented, optimisticThreadOrderAt: optimistic.optimisticThreadOrderAt }
              : reparented;
          });
      const bot = state.bots.find((candidate) => candidate.threadId === action.threadId);
      if (bot) {
        const optimistic = bot.messages.find((message) => message.id === id);
        if (!optimistic) return state;
        const cleared = updateBot(state, bot.id, (current) => {
          const messages = remove(current.messages, optimistic);
          const baseLeaf = action.restoreLeafId !== undefined ? action.restoreLeafId : (optimistic.parentId ?? null);
          return {
            ...current,
            messages,
            activeLeafId: current.activeLeafId === id ? latestDescendantLeaf(messages, baseLeaf) : current.activeLeafId,
          };
        });
        const task = bot.tasks?.find((candidate) => candidate.threadId === action.threadId);
        const kept = cleared.bots.find((candidate) => candidate.id === bot.id)?.messages ?? [];
        return rewindThreadUpdatedAt(cleared, action.threadId, kept, task?.createdAt ?? 0, bot.hasMore ? optimistic.optimisticThreadOrderAt : undefined);
      }
      const group = state.groups.find((candidate) => candidate.threadId === action.threadId);
      const optimistic = group?.messages.find((message) => message.id === id);
      if (!group || !optimistic) return state;
      const cleared = {
        ...state,
        groups: state.groups.map((candidate) =>
          candidate.id === group.id ? { ...candidate, messages: remove(candidate.messages, optimistic) } : candidate,
        ),
      };
      const task = group.tasks?.find((candidate) => candidate.threadId === action.threadId);
      const kept = cleared.groups.find((candidate) => candidate.id === group.id)?.messages ?? [];
      return rewindThreadUpdatedAt(cleared, action.threadId, kept, task?.createdAt ?? group.createdAt, group.hasMore ? optimistic.optimisticThreadOrderAt : undefined);
    }
    case "patchHistoryMessage":
    case "deleteHistoryMessage": return state;
    case "messageUpdated": return reduceMessageUpdated(state, action.threadId, action.message);
    case "messageDeleted":
      return reduceMessageDeleted(
        state,
        action.threadId,
        action.messageId,
        action.relinkedChildren,
        action.activeLeafId,
        action.pinnedMessageId,
        action.deletedDigestIds,
      );
    case "messagePatched": {
      const stamped = movesThreadToTop(action.message)
        ? bumpThreadUpdatedAt(state, action.threadId, action.message.at, true, action.message.turnCompletedAt ?? action.message.at)
        : state;
      const bot = stamped.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = stamped.groups.find((g) => g.threadId === action.threadId);
        if (!group) return stamped;
        return {
          ...stamped,
          groups: stamped.groups.map((g) =>
            g.id === group.id ? { ...g, messages: g.messages.map((m) => (m.id === action.message.id ? action.message : m)) } : g,
          ),
        };
      }
      const motion =
        action.message.kind === "activity"
          ? action.message.tool?.ok === false
            ? "failure"
            : action.message.tool?.ok === true
              ? "success"
              : "working"
          : null;
      const next = motion ? withMascotMotion(stamped, bot.id, motion) : stamped;
      return updateBot(next, bot.id, (b) => ({
        ...b,
        messages: b.messages.map((m) => (m.id === action.message.id ? action.message : m)),
      }));
    }
    case "threadActive": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) return state;
      return updateBot(bumpTranscriptGeneration(state, action.threadId), bot.id, (b) => ({
        ...b,
        activeLeafId: action.activeLeafId ?? undefined,
      }));
    }
    case "switchBranch": {
      const bot = state.bots.find((b) => b.id === action.botId);
      if (!bot) return state;
      let cur = action.messageId;
      for (;;) {
        const children = bot.messages.filter((m) => m.parentId === cur);
        if (!children.length) break;
        cur = children.reduce((a, b) => (b.at >= a.at ? b : a)).id;
      }
      return updateBot(bumpTranscriptGeneration(state, bot.threadId), action.botId, (b) => ({ ...b, activeLeafId: cur }));
    }
    case "pendingQueued": {
      if (state.consumedQueueIds[action.queueId]) {
        const consumedQueueIds = { ...state.consumedQueueIds };
        delete consumedQueueIds[action.queueId];
        return { ...state, consumedQueueIds };
      }
      const prev = state.pendingQueued[action.threadId] ?? [];
      if (prev.some((entry) => entry.queueId === action.queueId)) return state;
      return {
        ...state,
        pendingQueued: {
          ...state.pendingQueued,
          [action.threadId]: [
            ...prev,
            {
    queueId: action.queueId, text: action.text,
              ...(action.replyToId ? { replyToId: action.replyToId } : {}),
              ...(action.reason ? { reason: action.reason } : {}),
              ...(action.blockedBy ? { blockedBy: action.blockedBy } : {}),
              ...(action.why ? { why: action.why } : {}),
            },
          ],
        },
      };
    }
    case "consumePendingQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const at = prev.findIndex((entry) => entry.queueId === action.queueId);
      if (at < 0) {
        return {
          ...state,
          consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId),
        };
      }
      const rest = prev.filter((_, i) => i !== at);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued, consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId) };
    }
    case "cancelQueued": {
      const bot = state.bots.find((candidate) => candidate.id === action.botId);
      if (!bot) return state;
      const threadId = action.threadId ?? bot.threadId;
      const prev = state.pendingQueued[threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[threadId] = rest;
      else delete pendingQueued[threadId];
      return { ...state, pendingQueued, consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId) };
    }
    case "steerQueued": return state;
    case "cancelGroupQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "send": {
      const animated = addForkOptimistic(withMascotMotion(dismissOnboardingCard(state, action.botId), action.botId, "working"), action);
      if (!action.sendId) return animated;
      const bot = animated.bots.find((candidate) => candidate.id === action.botId);
      const threadId = action.threadId ?? bot?.threadId;
      if (!bot || threadId !== bot.threadId) return animated;
      if (bot.messages.some((message) => message.sendId === action.sendId)) return animated;
      const message = optimisticUserMessage(action.text, action.sendId, action.replyToId, bot.activeLeafId);
      message.optimisticThreadOrderAt = bot.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      return bumpThreadUpdatedAt(
        updateBot(animated, bot.id, (current) => ({
          ...current,
          messages: [...current.messages, message],
          activeLeafId: message.id,
        })),
        threadId,
        message.at,
        true,
      );
    }
    case "editMessage": {
      const animated = withMascotMotion(state, action.botId, "working");
      if (!action.sendId) return animated;
      const bot = animated.bots.find((candidate) => candidate.id === action.botId);
      const threadId = action.threadId ?? bot?.threadId;
      if (!bot || threadId !== bot.threadId) return animated;
      if (bot.messages.some((message) => message.sendId === action.sendId)) return animated;
      const source = bot.messages.find((message) => message.id === action.messageId);
      if (!source || source.role !== "user" || source.kind !== "text") return animated;
      const message = optimisticUserMessage(action.text.trim(), action.sendId, source.replyToId, source.parentId ?? null);
      message.optimisticThreadOrderAt = bot.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      return bumpThreadUpdatedAt(
        updateBot(animated, bot.id, (current) => ({
          ...current,
          messages: [...current.messages, message],
          activeLeafId: message.id,
        })),
        threadId,
        message.at,
        true,
      );
    }
    case "switchGroupTask":
      return state.selectedId === action.groupId && state.activeView === "chat"
        ? { ...closeTrayUnlessShown(state, action.groupId, action.threadId), forkPanel: null }
        : state;
    case "newGroupTask": return state.selectedId === action.groupId && state.activeView === "chat" ? closeUnpinnedTray(state) : state;
    case "newTask": {
      const singleWindowBot = state.bots.find((bot) => bot.id === action.botId && bot.singleWindowMode === true);
      if (singleWindowBot) {
        return { ...closeUnpinnedTray(state), selectedId: singleWindowBot.id, forkPanel: null, activeView: "chat" };
      }
      state = dropPendingSwitch(state, action.botId);
      return action.cwd !== undefined ? state : { ...closeUnpinnedTray(state), selectedId: action.botId, activeView: "chat" };
    }
    case "switchTask": {
      const next = closeTrayUnlessShown(state, action.botId, action.threadId);
      const previous = state.bots.find((bot) => bot.id === action.botId);
      return updateBot(
        {
          ...dropPendingSwitch(next, action.botId),
    selectedId: action.botId, forkPanel: null,
          activeView: "chat",
          revealThread: { threadId: action.threadId, nonce: (state.revealThread?.nonce ?? 0) + 1 },
        },
        action.botId,
        (bot) => {
          const task = bot.tasks?.find((candidate) => candidate.threadId === action.threadId);
          const heldUnread =
            previous?.switchingTo === action.threadId
              ? previous.heldUnread
              : task?.unread && !task.routineRunId
                ? { lastReadMessageId: task.lastReadMessageId }
                : undefined;
          return { ...bot, switchingTo: action.threadId, heldUnread };
        },
      );
    }
    case "switchTaskFailed": return dropPendingSwitch(state, action.botId, action.threadId);
    case "renameTask":
      return updateBot(state, action.botId, (bot) => ({
        ...bot,
        tasks: (bot.tasks ?? []).map((task) => (task.threadId === action.threadId ? { ...task, title: action.title } : task)),
      }));
    case "renameGroupTask": return patchGroupTask(state, action.groupId, action.threadId, { title: action.title });
    case "pinGroupTask": return patchGroupTask(state, action.groupId, action.threadId, { pinned: action.pinned ? true : undefined });
    case "archiveGroupTask": return patchGroupTask(state, action.groupId, action.threadId, { archivedAt: action.archivedAt ?? undefined });
    case "setConversationTurnLimit":
      if (!action.dm) return patchGroupTask(state, action.groupId, action.threadId, { turnTimeoutMinutes: action.minutes ?? undefined });
      return {
        ...state,
        groups: state.groups.map((group) => (group.id === action.groupId ? { ...group, turnTimeoutMinutes: action.minutes ?? undefined } : group)),
      };
    case "taskSwitched": {
      const previous = state.bots.find((bot) => bot.id === action.bot.id);
      const heldUnread = previous?.switchingTo === action.bot.threadId ? previous.heldUnread : undefined;
      const next = dropPendingSwitch(state, action.bot.id);
      let switched = updateBot(bumpTranscriptGeneration(next, action.bot.threadId), action.bot.id, (bot) => ({
        ...bot,
        ...action.bot,
    computer: action.bot.computer, toolScope: action.bot.toolScope,
    managedSections: action.bot.managedSections, vpsAlias: action.bot.vpsAlias,
        tasks: mergeSwitchTasks(bot, action.bot),
    messages: action.bot.messages ?? [], hasMore: action.bot.hasMore,
    awaitingThreadSnapshot: false, switchingTo: undefined,
      }));
      for (const frame of state.backgroundThreadEvents[action.bot.threadId] ?? []) {
        if (frame.type === "messageAdded") {
          const bot = switched.bots.find((candidate) => candidate.id === action.bot.id);
          const saved = bot?.messages.find((message) => message.id === frame.message.id);
          if (saved && (saved.parentId ?? null) === (bot?.activeLeafId ?? null)) {
            switched = updateBot(switched, action.bot.id, (current) => ({ ...current, activeLeafId: saved.id }));
            continue;
          }
        }
        switched = rootReducer(switched, frame);
      }
      const { [action.bot.threadId]: _settled, ...backgroundThreadEvents } = switched.backgroundThreadEvents;
      switched = { ...switched, backgroundThreadEvents };
      const opened = switched.bots.find((bot) => bot.id === action.bot.id);
      if (opened && opened.id === switched.selectedId) {
        switched = {
          ...switched,
          unreadDivider: openedUnreadDivider(
            switched,
            opened.threadId,
            Boolean(heldUnread) || threadOpensUnread(opened),
            visibleMessages(opened),
            heldUnread ? heldUnread.lastReadMessageId : threadReadCursor(opened),
            opened.hasMore,
          ),
        };
        if (switched.activeView === "chat") {
          switched = updateBot(switched, opened.id, (bot) => ({
            ...bot,
            unread: Boolean(bot.tasks?.some((task) => task.threadId !== bot.threadId && task.unread)),
            tasks: bot.tasks?.map((task) => (task.threadId === bot.threadId ? { ...task, unread: false } : task)),
          }));
        }
      }
      return reconcileModelVariantSessions(reconcileSnapshotQueues(switched, [action.bot]));
    }
    case "sendGroup": {
      if (!action.sendId) return state;
      const withPanel = addForkOptimistic(state, action);
      const group = withPanel.groups.find((candidate) => candidate.id === action.groupId);
      if (!group) return withPanel;
      const threadId: string = action.threadId ?? group.threadId;
      if (threadId === group.threadId && group.messages.some((message) => message.sendId === action.sendId)) return withPanel;
      const message = optimisticUserMessage(action.text, action.sendId, action.replyToId, null, action.mode ?? "chat");
      message.optimisticThreadOrderAt = group.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      const stamped = bumpThreadUpdatedAt(withPanel, threadId, message.at, threadId === group.threadId);
      if (threadId !== group.threadId) return stamped;
      return {
        ...stamped,
        groups: stamped.groups.map((candidate) =>
          candidate.id === group.id ? { ...candidate, messages: [...candidate.messages, message] } : candidate,
        ),
      };
    }
    case "deleteTask":
    case "deleteGroupTask":
    case "regenerateTaskTitle":
    case "duplicateBot":
    case "createProject":
    case "updateProject":
    case "deleteProject":
    case "reorderProjects":
    case "interrupt":
    case "createGroup":
    case "deleteGroup":
    case "interruptGroup":
    case "setGroupHold":
    case "steerGroupQueued":
    case "refreshTaskPermissions":
    case "followBotModel": return state;
    default:
      return null;
  }
}
