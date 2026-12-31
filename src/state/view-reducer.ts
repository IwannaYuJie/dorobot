import { readAdvancedMode } from "@/lib/interface-mode";
import type { MausMotion } from "@/lib/mascot";
import { isUiExtensionAvailable } from "@/shell/catalog";
import { mergeBotStatusAvatars } from "../../shared/bot-avatar";
import { reorderIfMoved } from "../../shared/bot-order";
import { withOneChief } from "../../shared/bot-owner";
import { sameModelSelection } from "../../shared/thread-model";
import { currentTaskBot, taskPatchFields } from "./chat-reducer";
import { isNotificationFeedAction, reduceNotificationFeed } from "./notification-feed";
import { olderRunsSince, trimRoutineRuns, withOlderRoutineRuns } from "./routine-runs";
import { closeUnpinnedTray } from "./thread-navigation";
import type { Action, AppState, Bot } from "./store";

export function updateBot(state: AppState, botId: string, fn: (b: Bot) => Bot): AppState {
  return { ...state, bots: state.bots.map((b) => (b.id === botId ? fn(b) : b)) };
}

export function reconcileModelVariantSessions(state: AppState): AppState {
  const sessions = Object.entries(state.modelVariantSessions);
  const kept = sessions.filter(([threadId, session]) => {
    const owner = state.bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId));
    if (!owner) return false;
    const selection = currentTaskBot(owner, threadId).modelSelection;
    return selection.instanceId === session.instanceId && selection.model === session.model;
  });
  return kept.length === sessions.length ? state : { ...state, modelVariantSessions: Object.fromEntries(kept) };
}

export function withMascotMotion(
  state: AppState,
  botId: string,
  kind: Exclude<MausMotion, "none">,
): AppState {
  return {
    ...state,
    mascotMotion: {
      botId,
      nonce: (state.mascotMotion?.nonce ?? 0) + 1,
      kind,
    },
  };
}

/**
 * Pure reducer slice for views, side panels, settings, routines/webhooks, notifications and host metadata.
 * Returns `null` when an action belongs to the chat/conversation slice.
 */
export function reduceViewState(
  state: AppState,
  action: Action,
  rootReducer: (current: AppState, nextAction: Action) => AppState,
): AppState | null {
  if (isNotificationFeedAction(action)) {
    return { ...state, notifications: reduceNotificationFeed(state.notifications, action) };
  }
  switch (action.type) {
    case "sectionDeleted":
      return {
        ...state,
        sections: action.sections,
        bots: state.bots.map((bot) => (bot.section === action.section ? { ...bot, section: undefined } : bot)),
        groups: state.groups.map((group) => (group.section === action.section ? { ...group, section: undefined } : group)),
      };
    case "sections":
      return { ...state, sections: action.sections };
    case "botsOrdered": {
      const bots = reorderIfMoved(state.bots, action.botIds);
      return bots ? { ...state, bots } : state;
    }
    case "groupsOrdered": {
      const groups = reorderIfMoved(state.groups, action.groupIds);
      return groups ? { ...state, groups } : state;
    }
    case "showRoutines":
      return {
        ...state,
        activeView: "routines",
        routinesFocus: {
          section: action.section,
          view: action.view,
          botId: action.botId,
          routineId: action.routineId,
          runStatus: action.runStatus,
          nonce: state.routinesFocus.nonce + 1,
        },
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        notificationsOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showChat":
      return state.activeView === "chat" ? state : { ...state, activeView: "chat" };
    case "showBookmarks":
      return {
        ...closeUnpinnedTray(state),
        activeView: "bookmarks",
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showTaskBoard":
      return {
        ...closeUnpinnedTray(state),
        activeView: "task-board",
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showTeamMap":
    case "showFiles":
    case "showWebPanel":
      return {
        ...state,
        activeView: action.type === "showFiles" ? "files" : action.type === "showWebPanel" ? "web-panel" : "team-map",
        filesSuggest: action.type === "showFiles" && action.suggest?.length ? action.suggest : null,
        webPanelId: action.type === "showWebPanel" ? action.id : state.webPanelId,
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "routinesHydrated":
      return {
        ...state,
        routines: action.routines,
        routineRuns: trimRoutineRuns(action.runs),
        routineRunsSince: action.since ?? null,
        routinesLoadState: "ready",
      };
    case "routinesLoadFailed":
      return { ...state, routinesLoadState: "error" };
    case "routinePatched": {
      const existing = state.routines.find((routine) => routine.id === action.routine.id);
      if (existing && existing.updatedAt > action.routine.updatedAt) return state;
      return {
        ...state,
        routines: existing
          ? state.routines.map((routine) => (routine.id === action.routine.id ? action.routine : routine))
          : [action.routine, ...state.routines],
      };
    }
    case "routineDeleted":
      return { ...state, routines: state.routines.filter((routine) => routine.id !== action.routineId) };
    case "routineRunPatched": {
      const exists = state.routineRuns.some((run) => run.id === action.run.id);
      const runs = exists
        ? state.routineRuns.map((run) => (run.id === action.run.id ? action.run : run))
        : [action.run, ...state.routineRuns];
      return { ...state, routineRuns: trimRoutineRuns(runs) };
    }
    case "routineRunsLoaded":
      return {
        ...state,
        routineRuns: withOlderRoutineRuns(state.routineRuns, action.runs),
        routineRunsSince: olderRunsSince(state.routineRunsSince, action),
      };
    case "webhooksHydrated":
      return { ...state, webhooks: action.webhooks, webhookAttempts: action.attempts, webhookIngress: action.ingress };
    case "webhookPatched": {
      const exists = state.webhooks.some((webhook) => webhook.id === action.webhook.id);
      return {
        ...state,
        webhooks: exists
          ? state.webhooks.map((webhook) => (webhook.id === action.webhook.id ? action.webhook : webhook))
          : [action.webhook, ...state.webhooks],
      };
    }
    case "webhookDeleted":
      return {
        ...state,
        webhooks: state.webhooks.filter((webhook) => webhook.id !== action.webhookId),
        webhookAttempts: state.webhookAttempts.filter((attempt) => attempt.webhookId !== action.webhookId),
      };
    case "webhookAttempted": {
      const attempts = state.webhookAttempts.some((attempt) => attempt.id === action.attempt.id)
        ? state.webhookAttempts.map((attempt) => (attempt.id === action.attempt.id ? action.attempt : attempt))
        : [...state.webhookAttempts, action.attempt];
      return { ...state, webhookAttempts: attempts.slice(-2_000) };
    }
    case "instances":
      return { ...state, instances: action.instances };
    case "configStatus":
      return { ...state, config: action.config };
    case "liveCall":
      return { ...state, liveCall: action.call, liveCallVersion: state.liveCallVersion + 1 };
    case "liveCallLookup":
      return action.since === state.liveCallVersion && action.seq > state.liveCallLookupSeq
        ? { ...state, liveCall: action.call, liveCallLookupSeq: action.seq }
        : state;
    case "profileSaved":
      return state.config
        ? {
            ...state,
            config: { ...state.config, profile: { name: "", email: "", ...state.config.profile, ...action.profile } },
          }
        : state;
    case "computerStart": {
      const { [action.botId]: _ended, ...others } = state.computerStarts;
      return {
        ...(action.start ? withMascotMotion(state, action.botId, "launch") : state),
        computerStarts: action.start ? { ...others, [action.botId]: action.start } : others,
      };
    }
    case "computerControl":
      return {
        ...state,
        computerControl: {
          ...state.computerControl,
          [action.botId]: { held: action.held, helpReason: action.helpReason, help: action.help ?? null },
        },
      };
    case "connected":
      return { ...state, connected: action.value };
    case "error":
      return {
        ...(action.message && state.selectedId ? withMascotMotion(state, state.selectedId, "alert") : state),
        error: action.message,
      };
    case "toggleSettings": {
      if (action.botId !== undefined && !state.bots.some((bot) => bot.id === action.botId && !bot.hidden)) return state;
      const selectedId = action.botId ?? state.selectedId;
      const open = action.open ?? (action.botId !== undefined || !state.settingsOpen);
      const freshOpen = open && !state.settingsOpen;
      const named = action.section !== undefined;
      return {
        ...state,
        selectedId,
        settingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        botSettingsSection: action.section ?? state.botSettingsSection,
        botSettingsExpandAccordion: open ? named || (freshOpen && state.botSettingsSectionStored) : false,
        botSettingsExpandRemembered: open ? !named && freshOpen && state.botSettingsSectionStored : false,
        botSettingsSectionStored: named || state.botSettingsSectionStored,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "togglePlugins": {
      const open = action.open ?? !state.pluginsOpen;
      return {
        ...state,
        pluginsOpen: open,
        pluginsSurface: action.surface ?? state.pluginsSurface,
        ...(open ? { settingsOpen: false, appSettingsOpen: false, shortcutsOpen: false } : {}),
      };
    }
    case "botCreationPending":
      return { ...state, botCreationPending: action.on };
    case "notice":
      return { ...state, notice: action.notice };
    case "revealThread":
      return {
        ...state,
        appSettingsOpen: false,
        shortcutsOpen: false,
        pluginsOpen: false,
        revealThread: { threadId: action.threadId, nonce: (state.revealThread?.nonce ?? 0) + 1 },
      };
    case "focusMessage":
      return {
        ...state,
        focusMessage: {
          threadId: action.threadId,
          messageId: action.messageId,
          matchText: action.matchText,
          nonce: (state.focusMessage?.nonce ?? 0) + 1,
          consumed: false,
        },
      };
    case "focusMessageConsumed":
      if (!state.focusMessage || state.focusMessage.nonce !== action.nonce) return state;
      return { ...state, focusMessage: { ...state.focusMessage, consumed: true } };
    case "unreadDividerDone":
      return state.unreadDivider?.threadId === action.threadId ? { ...state, unreadDivider: null } : state;
    case "openDataResult": {
      if (!state.bots.some((bot) => bot.id === action.botId)) return state;
      const selected = rootReducer(rootReducer(state, { type: "select", id: action.botId }), { type: "toggleComputer", open: true });
      return {
        ...selected,
        dataResultFocus: {
          botId: action.botId,
          id: action.cardId,
          requestId: (state.dataResultFocus?.requestId ?? 0) + 1,
          consumed: false,
        },
      };
    }
    case "dataResultFocusConsumed":
      return state.dataResultFocus?.requestId === action.requestId
        ? { ...state, dataResultFocus: { ...state.dataResultFocus, consumed: true } }
        : state;
    case "openSignIn": {
      if (!state.bots.some((bot) => bot.id === action.botId)) return state;
      const selected = rootReducer(rootReducer(state, { type: "select", id: action.botId }), { type: "toggleComputer", open: true });
      const { type: _, ...request } = action;
      return {
        ...selected,
        signInFocus: { ...request, requestId: (state.signInFocus?.requestId ?? 0) + 1, consumed: false },
      };
    }
    case "signInFocusConsumed":
      return state.signInFocus?.requestId === action.requestId
        ? { ...state, signInFocus: { ...state.signInFocus, consumed: true } }
        : state;
    case "toggleComputer": {
      const open = action.open ?? !state.computerOpen;
      return {
        ...state,
        selectedId: action.botId !== undefined && state.bots.some((bot) => bot.id === action.botId) ? action.botId : state.selectedId,
        computerOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleInspector": {
      const open = action.open ?? !state.inspectorOpen;
      return {
        ...state,
        inspectorOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleActivity": {
      const open = action.open ?? !state.activityOpen;
      if (open) {
        const remote = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
        const available = isUiExtensionAvailable("page", "activity", {
          mode: readAdvancedMode() ? "advanced" : "simple",
          surface: remote ? "paired" : (typeof window !== "undefined" && window.ogb ? "desktop" : "web"),
        });
        if (!available) {
          return state.activityOpen ? { ...state, activityOpen: false } : state;
        }
      }
      return {
        ...state,
        activityOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleNotifications": {
      const open = action.open ?? !state.notificationsOpen;
      return {
        ...state,
        notificationsOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "toggleNotificationsPinned":
      return { ...state, notificationsPinned: action.pinned ?? !state.notificationsPinned };
    case "toggleAppSettings": {
      const open = action.open ?? !state.appSettingsOpen;
      return {
        ...state,
        appSettingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        appSettingsSection: action.section ?? (open ? "overview" : state.appSettingsSection),
        appSettingsCloudLink: action.cloudLink && open ? state.appSettingsCloudLink + 1 : 0,
        appSettingsPhonePairing: action.phonePairing && open ? state.appSettingsPhonePairing + 1 : 0,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        pluginsOpen: open ? false : state.pluginsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleShortcuts":
      return { ...state, shortcutsOpen: action.open ?? !state.shortcutsOpen };
    case "openCloudAdd":
      return {
        ...state,
        cloudAdd: state.cloudAdd ?? { source: action.source, ...(action.signIn ? { signIn: true as const } : {}) },
        cloudHowTo: false,
      };
    case "closeCloudAdd":
      return state.cloudAdd ? { ...state, cloudAdd: null } : state;
    case "cloudHowTo":
      return state.cloudHowTo === action.open ? state : { ...state, cloudHowTo: action.open };
    case "toggleTour": {
      const open = action.open ?? !state.tourOpen;
      return { ...state, tourOpen: open, appSettingsOpen: open ? false : state.appSettingsOpen };
    }
    case "toggleWelcome": {
      const open = action.open ?? !state.welcomeOpen;
      return {
        ...state,
        welcomeOpen: open,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        shortcutsOpen: open ? false : state.shortcutsOpen,
      };
    }
    case "dataSheet":
      return {
        ...state,
        dataSheets: { ...state.dataSheets, [action.sheet.botId]: action.sheet },
        ...(action.tables ? { dataTables: { ...state.dataTables, [action.sheet.botId]: action.tables } } : {}),
      };
    case "dataView":
      return { ...state, dataView: action.view };
    case "modelVariantRuntime": {
      const event = action.event;
      if (!event.turnId) return state;
      const owner = state.bots.find((bot) => bot.threadId === event.threadId || bot.tasks?.some((task) => task.threadId === event.threadId));
      if (!owner) return state;
      const selection = currentTaskBot(owner, event.threadId).modelSelection;
      if (
        selection.instanceId !== event.providerInstanceId ||
        !state.instances.find((instance) => instance.instanceId === selection.instanceId)?.capabilities?.modelVariants
      ) {
        return state;
      }
      const previous = state.modelVariantSessions[event.threadId];
      if (event.type === "turn.started") {
        if (previous && (previous.turnId === event.turnId || Date.parse(previous.startedAt) > Date.parse(event.createdAt))) return state;
        return {
          ...state,
          modelVariantSessions: {
            ...state.modelVariantSessions,
            [event.threadId]: {
              instanceId: selection.instanceId,
              model: selection.model,
              turnId: event.turnId,
              startedAt: event.createdAt,
              acceptingUpdates: true,
            },
          },
        };
      }
      if (!previous?.acceptingUpdates || previous.turnId !== event.turnId || previous.instanceId !== selection.instanceId || previous.model !== selection.model) {
        return state;
      }
      if (event.type === "session.model-variants" && event.model === selection.model) {
        return {
          ...state,
          modelVariantSessions: { ...state.modelVariantSessions, [event.threadId]: { ...previous, variants: event.variants } },
        };
      }
      if (event.type === "turn.completed") {
        return {
          ...state,
          modelVariantSessions: { ...state.modelVariantSessions, [event.threadId]: { ...previous, acceptingUpdates: false } },
        };
      }
      return state;
    }
    case "setModel":
      if (action.threadId) {
        const picked = rootReducer(state, {
          type: "updateTask",
          botId: action.botId,
          threadId: action.threadId,
          patch: { modelSelection: action.selection, resetApprovalToAsk: action.resetApprovalToAsk },
        });
        return updateBot(picked, action.botId, (bot) => ({
          ...bot,
          tasks: bot.tasks?.map((task) =>
            task.threadId !== action.threadId
              ? task
              : { ...task, followsBotModel: Boolean(action.updateBotDefault) || sameModelSelection(action.selection, bot.modelSelection) },
          ),
        }));
      }
      return reconcileModelVariantSessions(updateBot(state, action.botId, (b) => ({ ...b, modelSelection: action.selection })));
    case "updateTask": {
      const patch = taskPatchFields(action.patch);
      return reconcileModelVariantSessions(
        updateBot(state, action.botId, (bot) => ({
          ...bot,
          tasks: (bot.tasks ?? [{ threadId: bot.threadId, title: "New thread", createdAt: Date.now() }]).map((task) =>
            task.threadId === action.threadId ? { ...task, ...patch } : task,
          ),
        })),
      );
    }
    case "updateBot": {
      const mascotChanged =
        Object.prototype.hasOwnProperty.call(action.patch, "color") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotExpression");
      const animated = mascotChanged ? withMascotMotion(state, action.botId, "customize") : state;
      const target = animated.bots.find((bot) => bot.id === action.botId);
      const {
        acknowledgeLocalAuto: _localAck,
        applyToAllThreads: _allThreads,
        keepThreadModels: _keepThreadModels,
        threadId: _threadId,
        mainThreadChoice,
        statusAvatars,
        computer,
        connectorTools,
        connectorScopes,
        phoneApps,
        defaultBot,
        ...rest
      } = action.patch;
      const next = action.patch.chiefOfStaff ? { ...animated, bots: withOneChief(animated.bots, { ...target, ...rest, id: action.botId }) } : animated;
      const botPatch: Partial<Bot> = {
        ...rest,
        ...(phoneApps !== undefined && { phoneApps: phoneApps ?? undefined }),
        ...(typeof mainThreadChoice === "string" && { mainThreadId: mainThreadChoice }),
      };
      if (statusAvatars !== undefined) botPatch.statusAvatars = mergeBotStatusAvatars(target?.statusAvatars, statusAvatars);
      if (computer === null) botPatch.computer = undefined;
      else if (computer !== undefined) botPatch.computer = computer;
      if (defaultBot === null) botPatch.defaultBot = undefined;
      else if (defaultBot !== undefined) botPatch.defaultBot = defaultBot;
      if (connectorTools === null) botPatch.connectorTools = undefined;
      else if (connectorTools !== undefined) botPatch.connectorTools = connectorTools;
      if (connectorScopes === null) botPatch.connectorScopes = undefined;
      else if (connectorScopes !== undefined) botPatch.connectorScopes = connectorScopes;
      return updateBot(next, action.botId, (b) => ({ ...b, ...botPatch }));
    }
    case "newBot":
      return action.preserveSelection ? state : { ...state, settingsOpen: false, appSettingsOpen: false, pluginsOpen: false, shortcutsOpen: false };
    case "patchGroup":
      return {
        ...state,
        groups: state.groups.map((g) => (g.id === action.groupId ? { ...g, ...action.patch } : g)),
      };
    case "groupDeleted": {
      const groups = state.groups.filter((g) => g.id !== action.groupId);
      const selectedId = state.selectedId === action.groupId ? (state.bots[0]?.id ?? "") : state.selectedId;
      return { ...state, groups, selectedId };
    }
    case "createRoutine":
    case "updateRoutine":
    case "deleteRoutine":
    case "runRoutine":
    case "cancelRoutineRun":
    case "markRoutineRunSeen":
    case "markAllRoutineRunsSeen":
    case "loadDataSheet":
      return state;
    default:
      return null;
  }
}
