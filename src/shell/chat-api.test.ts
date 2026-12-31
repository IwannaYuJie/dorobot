// @vitest-environment happy-dom
import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  failedComposerSends,
  forgetFailedComposerSend,
  markDraftEdited,
  restoredSendId,
} from "@/lib/drafts";
import { createAppStore } from "@/state/app-store";
import {
  initialState,
  reducer,
  runtimeFrameAction,
  visibleMessages,
  type Action,
  type AppState,
  type Bot,
  type Group,
} from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import {
  chatDraftKey,
  createChatShellApi,
  useChatShellApi,
  type ChatShellApi,
  type ChatShellSnapshot,
} from "./chat-api";
import { clearThreadAnchors, readThreadAnchor, resolveThreadAnchor, saveThreadAnchor } from "./chat-position";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => { map.delete(key); },
    setItem: (key, value) => { map.set(key, value); },
  };
}

function makeBot(over: Partial<Bot> = {}): Bot {
  return {
    id: "bot-a",
    threadId: "t-1",
    mainThreadId: "t-1",
    name: "Alpha",
    title: "Helper",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    busy: false,
    modelSelection: { instanceId: "fake", model: "m1" },
    messages: [
      { id: "m-1", role: "user", kind: "text", text: "Hello", at: 10, parentId: null },
      { id: "m-2", role: "bot", kind: "text", text: "Hi there", at: 20, parentId: "m-1" },
    ],
    activeLeafId: "m-2",
    tasks: [
      { threadId: "t-1", title: "Main", createdAt: 1 },
      { threadId: "t-2", title: "Follow up", createdAt: 2, unread: true },
    ],
    ...over,
  } as Bot;
}

function makeGroup(over: Partial<Group> = {}): Group {
  return {
    id: "group-a",
    name: "Studio",
    threadId: "gt-1",
    memberIds: ["bot-a"],
    messages: [
      { id: "gm-1", role: "user", kind: "text", text: "Room hello", at: 10, parentId: null },
    ],
    tasks: [
      { threadId: "gt-1", title: "Main room", createdAt: 1 },
    ],
    ...over,
  } as Group;
}

function makeSource(state: Partial<AppState> = {}) {
  const dispatched: Action[] = [];
  const store = createAppStore<AppState, Action, never>(
    reducer,
    { ...initialState, connected: true, hydrated: true, bots: [makeBot()], selectedId: "bot-a", ...state },
    (flush) => { flush(); return () => {}; },
  );
  const source: StoreSource = {
    getState: store.getState,
    subscribe: store.subscribe,
    dispatch: (action) => {
      dispatched.push(action);
      store.dispatch(action);
    },
    flushBotPatches: vi.fn(async () => null),
    refreshInstances: vi.fn(async () => {}),
    refreshModels: vi.fn(async () => {}),
  };
  return { store, source, dispatched };
}

beforeEach(() => {
  clearThreadAnchors();
});

afterEach(() => {
  clearThreadAnchors();
  vi.restoreAllMocks();
});

interface BaselineCheckpoint {
  readonly label: string;
  readonly action: Action;
  readonly expected: {
    readonly threadId: string;
    readonly switchingTo: string | null;
    readonly activeLeafId: string | null;
    readonly visible: readonly (readonly [string, string | undefined, string | null])[];
    readonly bgEventsT2: number;
    readonly activeView: AppState["activeView"];
    readonly settingsOpen: boolean;
    readonly selectedId: string | null;
  };
}

describe("chat-reducer and view-reducer parity against baseline 8998404b4 golden trace", () => {
  it("matches independent baseline checkpoints step-by-step and proves pre-snapshot replay before hydrate", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const start: AppState = {
      ...initialState,
      bots: [makeBot()],
      selectedId: "bot-a",
      connected: true,
      hydrated: true,
    };

    const m1 = ["m-1", "Hello", null] as const;
    const m2 = ["m-2", "Hi there", null] as const;
    const m3 = ["m-3", "Ship phase 3", "send-1"] as const;
    const t2Replayed = [
      ["t2-root", "Start t2", null],
      ["t2-early-1", "Early frame 1 patched", null],
      ["t2-early-2", "Early frame 2", null],
    ] as const;

    const checkpoints: readonly BaselineCheckpoint[] = [
      {
        label: "optimistic send",
        action: { type: "send", botId: "bot-a", threadId: "t-1", text: "Ship phase 3", sendId: "send-1" },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "optimistic-send-1",
          visible: [m1, m2, ["optimistic-send-1", "Ship phase 3", "send-1"]],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "server echo reconciliation",
        action: {
          type: "messageAdded",
          threadId: "t-1",
          message: { id: "m-3", role: "user", kind: "text", text: "Ship phase 3", at: 30, parentId: "m-2", sendId: "send-1" },
        },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "failed optimistic send inserted",
        action: { type: "send", botId: "bot-a", threadId: "t-1", text: "Will fail", sendId: "send-fail" },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "optimistic-send-fail",
          visible: [m1, m2, m3, ["optimistic-send-fail", "Will fail", "send-fail"]],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "failed optimistic send removed",
        action: { type: "optimisticMessageRemoved", threadId: "t-1", sendId: "send-fail" },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "alternate branch added",
        action: {
          type: "messageAdded",
          threadId: "t-1",
          message: { id: "m-3b", role: "user", kind: "text", text: "Alt branch", at: 35, parentId: "m-2" },
        },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "switch to alternate branch",
        action: { type: "switchBranch", botId: "bot-a", threadId: "t-1", messageId: "m-3b" },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "m-3b",
          visible: [m1, m2, ["m-3b", "Alt branch", null]],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "switch back to original branch",
        action: { type: "switchBranch", botId: "bot-a", threadId: "t-1", messageId: "m-3" },
        expected: {
          threadId: "t-1",
          switchingTo: null,
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "start switchTask to t-2",
        action: { type: "switchTask", botId: "bot-a", threadId: "t-2" },
        expected: {
          threadId: "t-1",
          switchingTo: "t-2",
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "buffer pre-snapshot frame 1",
        action: {
          type: "messageAdded",
          threadId: "t-2",
          message: { id: "t2-early-1", role: "bot", kind: "text", text: "Early frame 1", at: 41, parentId: "t2-root" },
        },
        expected: {
          threadId: "t-1",
          switchingTo: "t-2",
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 1,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "buffer pre-snapshot frame 1 patch",
        action: {
          type: "messagePatched",
          threadId: "t-2",
          message: { id: "t2-early-1", role: "bot", kind: "text", text: "Early frame 1 patched", at: 42, parentId: "t2-root" },
        },
        expected: {
          threadId: "t-1",
          switchingTo: "t-2",
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 2,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "buffer pre-snapshot frame 2",
        action: {
          type: "messageAdded",
          threadId: "t-2",
          message: { id: "t2-early-2", role: "bot", kind: "text", text: "Early frame 2", at: 43, parentId: "t2-early-1" },
        },
        expected: {
          threadId: "t-1",
          switchingTo: "t-2",
          activeLeafId: "m-3",
          visible: [m1, m2, m3],
          bgEventsT2: 3,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "taskSwitched replays buffered pre-snapshot frames before hydrate",
        action: {
          type: "taskSwitched",
          bot: {
            ...makeBot(),
            threadId: "t-2",
            messages: [{ id: "t2-root", role: "user", kind: "text", text: "Start t2", at: 40, parentId: null }],
            activeLeafId: "t2-root",
          },
        },
        expected: {
          threadId: "t-2",
          switchingTo: null,
          activeLeafId: "t2-early-2",
          visible: t2Replayed,
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "interleaved toggleSettings",
        action: { type: "toggleSettings", open: true, section: "model" },
        expected: {
          threadId: "t-2",
          switchingTo: null,
          activeLeafId: "t2-early-2",
          visible: t2Replayed,
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: true,
          selectedId: "bot-a",
        },
      },
      {
        label: "interleaved showBookmarks",
        action: { type: "showBookmarks" },
        expected: {
          threadId: "t-2",
          switchingTo: null,
          activeLeafId: "t2-early-2",
          visible: t2Replayed,
          bgEventsT2: 0,
          activeView: "bookmarks",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
      {
        label: "interleaved select back to chat",
        action: { type: "select", id: "bot-a" },
        expected: {
          threadId: "t-2",
          switchingTo: null,
          activeLeafId: "t2-early-2",
          visible: t2Replayed,
          bgEventsT2: 0,
          activeView: "chat",
          settingsOpen: false,
          selectedId: "bot-a",
        },
      },
    ];

    let actual = start;
    for (const step of checkpoints) {
      actual = reducer(actual, step.action);
      const bot = actual.bots[0]!;
      expect(
        {
          threadId: bot.threadId,
          switchingTo: bot.switchingTo ?? null,
          activeLeafId: bot.activeLeafId ?? null,
          visible: visibleMessages(bot).map((m) => [m.id, m.text, m.sendId ?? null]),
          bgEventsT2: actual.backgroundThreadEvents["t-2"]?.length ?? 0,
          activeView: actual.activeView,
          settingsOpen: actual.settingsOpen,
          selectedId: actual.selectedId,
        },
        step.label,
      ).toEqual(step.expected);
    }

    // Assert buffered replay result explicitly before invoking hydrate.
    expect(actual.backgroundThreadEvents["t-2"]).toBeUndefined();
    expect(visibleMessages(actual.bots[0]!).map((m) => [m.id, m.text])).toEqual([
      ["t2-root", "Start t2"],
      ["t2-early-1", "Early frame 1 patched"],
      ["t2-early-2", "Early frame 2"],
    ]);

    // Separate re-hydration check preserving current navigation without masking earlier replay assertions.
    actual = reducer(actual, {
      type: "hydrate",
      bots: [
        {
          ...makeBot(),
          threadId: "t-2",
          messages: [
            { id: "t2-root", role: "user", kind: "text", text: "Start t2", at: 40, parentId: null },
            { id: "t2-early-1", role: "bot", kind: "text", text: "Early frame 1 patched", at: 42, parentId: "t2-root" },
            { id: "t2-early-2", role: "bot", kind: "text", text: "Early frame 2", at: 43, parentId: "t2-early-1" },
          ],
          activeLeafId: "t2-early-2",
        },
      ],
      groups: [],
      computerControl: {},
      preserveNavigation: true,
    });
    expect(actual.activeView).toBe("chat");
    expect(actual.bots[0]!.threadId).toBe("t-2");
    expect(actual.bots[0]!.activeLeafId).toBe("t2-early-2");
  });

  it("maps runtime variant events through runtimeFrameAction cleanly", () => {
    const started = runtimeFrameAction({
      type: "turn.started",
      eventId: "e1",
      provider: "codex",
      providerInstanceId: "fake",
      threadId: "t-1",
      turnId: "turn-1",
      createdAt: "2026-12-30T00:00:00.000Z",
    });
    expect(started?.type).toBe("modelVariantRuntime");
    const ignored = runtimeFrameAction({
      type: "item.started",
      eventId: "e2",
      provider: "codex",
      threadId: "t-1",
      createdAt: "2026-12-30T00:00:01.000Z",
      itemId: "i1",
      itemType: "tool",
      title: "read",
    });
    expect(ignored).toBeNull();
  });
});

describe("ChatShellApi narrow slice, draft recovery, scroll anchors and StrictMode safety", () => {
  it("isolates per-thread drafts and scroll anchors without writing full AppState to storage", () => {
    const storage = memoryStorage();
    const { store, source } = makeSource();
    const api = createChatShellApi(source, { storage });

    api.setDraft("Draft for thread 1", "t-1");
    api.setDraft("Draft for thread 2", "t-2");
    saveThreadAnchor("bot-a", "t-1", { atEnd: false, rowId: "m-1", offsetWithinRow: 18 });
    saveThreadAnchor("bot-a", "t-2", { atEnd: true });

    expect(api.getDraft("t-1")).toBe("Draft for thread 1");
    expect(api.getDraft("t-2")).toBe("Draft for thread 2");
    expect(api.snapshot().draft).toBe("Draft for thread 1");
    expect(api.resolveAnchor("t-1")).toEqual({ atEnd: false, messageId: "m-1", offsetWithinRow: 18 });

    store.dispatch({
      type: "taskSwitched",
      bot: {
        ...makeBot(),
        threadId: "t-2",
        messages: [{ id: "t2-m1", role: "user", kind: "text", text: "In t2", at: 50, parentId: null }],
        activeLeafId: "t2-m1",
      },
    });
    expect(api.snapshot().threadId).toBe("t-2");
    expect(api.snapshot().draft).toBe("Draft for thread 2");
    expect(api.resolveAnchor("t-2")).toEqual({ atEnd: true, messageId: null, offsetWithinRow: 0 });

    store.dispatch({ type: "taskSwitched", bot: makeBot() });
    expect(api.snapshot().threadId).toBe("t-1");
    expect(api.snapshot().draft).toBe("Draft for thread 1");
    expect(api.resolveAnchor("t-1")).toEqual({ atEnd: false, messageId: "m-1", offsetWithinRow: 18 });

    expect(storage.getItem("omb-app-state")).toBeNull();
    expect(chatDraftKey("bot", "bot-a", "t-1")).toBe("bot:bot-a:t-1");
    expect(readThreadAnchor("bot-a", "t-1")).toEqual({ atEnd: false, rowId: "m-1", offsetWithinRow: 18 });
    expect(resolveThreadAnchor("bot-a", "t-1", [{ id: "other" }])).toEqual({ atEnd: true, messageId: null, offsetWithinRow: 0 });
    api.dispose();
  });

  it("restores draft and retry sendId when direct or group send fails without overwriting newer edits", () => {
    const storage = memoryStorage();
    const { store, source, dispatched } = makeSource({
      bots: [makeBot({ id: "bot-recover", threadId: "t-recover", mainThreadId: "t-recover" })],
      groups: [makeGroup({ id: "group-recover", threadId: "gt-recover" })],
      selectedId: "bot-recover",
    });

    // 1. Direct bot chat failure restores original draft and preserves sendId for retry.
    const botKey = chatDraftKey("bot", "bot-recover", "t-recover");
    markDraftEdited(botKey);
    const botApi = createChatShellApi(source, { ownerKind: "bot", ownerId: "bot-recover", storage });
    const botSnapshots: ChatShellSnapshot[] = [];
    const unsubBot = botApi.subscribe((snap) => botSnapshots.push(snap));

    botApi.setDraft("Direct draft to recover");
    const firstBotSend = botApi.send({ text: "Direct draft to recover" });
    expect(firstBotSend).not.toBeNull();
    expect(botApi.getDraft()).toBe("");
    const botSendAction = dispatched.find((action) => action.type === "send");
    expect(botSendAction && "onError" in botSendAction ? typeof botSendAction.onError : "missing").toBe("function");

    // Simulate failed network request removing optimistic message and firing onError.
    store.dispatch({ type: "optimisticMessageRemoved", threadId: "t-recover", sendId: firstBotSend!.sendId });
    if (botSendAction && botSendAction.type === "send") botSendAction.onError?.();

    expect(botApi.getDraft()).toBe("Direct draft to recover");
    expect(botApi.snapshot().draft).toBe("Direct draft to recover");
    expect(botSnapshots[botSnapshots.length - 1]?.draft).toBe("Direct draft to recover");
    expect(restoredSendId(botKey)).toBe(firstBotSend!.sendId);

    // Retrying reuses the preserved sendId automatically.
    const retriedBotSend = botApi.send({ text: botApi.getDraft() });
    expect(retriedBotSend).toEqual({ sendId: firstBotSend!.sendId });

    // 2. If user types a new draft before the failed send settles, onError must not overwrite it.
    botApi.setDraft("Brand new user edit");
    const retrySendAction = dispatched.filter((action) => action.type === "send")[1];
    store.dispatch({ type: "optimisticMessageRemoved", threadId: "t-recover", sendId: firstBotSend!.sendId });
    if (retrySendAction && retrySendAction.type === "send") retrySendAction.onError?.();

    expect(botApi.getDraft()).toBe("Brand new user edit");
    expect(botApi.snapshot().draft).toBe("Brand new user edit");
    const queuedOutbox = failedComposerSends(botKey);
    expect(queuedOutbox.some((entry) => entry.sendId === firstBotSend!.sendId && entry.text === "Direct draft to recover")).toBe(true);
    for (const entry of queuedOutbox) forgetFailedComposerSend(botKey, entry.id);

    unsubBot();
    botApi.dispose();

    // 3. Group chat failure also restores original draft and preserves sendId for retry.
    const groupKey = chatDraftKey("group", "group-recover", "gt-recover");
    markDraftEdited(groupKey);
    const groupApi = createChatShellApi(source, { ownerKind: "group", ownerId: "group-recover", storage });
    groupApi.setDraft("Group draft to recover");
    const firstGroupSend = groupApi.send({ text: "Group draft to recover" });
    expect(firstGroupSend).not.toBeNull();
    expect(groupApi.getDraft()).toBe("");
    const groupSendAction = dispatched.find((action) => action.type === "sendGroup");
    expect(groupSendAction && "onError" in groupSendAction ? typeof groupSendAction.onError : "missing").toBe("function");

    store.dispatch({ type: "optimisticMessageRemoved", threadId: "gt-recover", sendId: firstGroupSend!.sendId });
    if (groupSendAction && groupSendAction.type === "sendGroup") groupSendAction.onError?.();

    expect(groupApi.getDraft()).toBe("Group draft to recover");
    expect(groupApi.snapshot().draft).toBe("Group draft to recover");
    expect(restoredSendId(groupKey)).toBe(firstGroupSend!.sendId);

    const retriedGroupSend = groupApi.send({ text: groupApi.getDraft() });
    expect(retriedGroupSend).toEqual({ sendId: firstGroupSend!.sendId });
    groupApi.dispose();
  });

  it("exposes only narrow commands and snapshots, cleans subscriptions on unmount, and prevents duplicate sends after refresh", () => {
    const storage = memoryStorage();
    const { store, source, dispatched } = makeSource();
    const api = createChatShellApi(source, { storage });

    expect("dispatch" in api).toBe(false);
    expect("getState" in api).toBe(false);
    expect("bots" in api.snapshot()).toBe(false);

    const seen: ChatShellSnapshot[] = [];
    const unsub = api.subscribe((snap) => seen.push(snap));

    store.dispatch({ type: "toggleShortcuts", open: true });
    expect(seen).toHaveLength(0);

    api.setDraft("Hello again");
    const first = api.send({ text: "Hello again", sendId: "idem-send-1" });
    expect(first).toEqual({ sendId: "idem-send-1" });
    expect(api.getDraft()).toBe("");
    expect(dispatched.filter((a) => a.type === "send")).toHaveLength(1);

    store.dispatch({
      type: "hydrate",
      bots: [
        makeBot({
          messages: [
            ...makeBot().messages,
            { id: "m-committed", role: "user", kind: "text", text: "Hello again", at: 99, parentId: "m-2", sendId: "idem-send-1" },
          ],
          activeLeafId: "m-committed",
        }),
      ],
      groups: [],
      computerControl: {},
    });
    const duplicate = api.send({ text: "Hello again", sendId: "idem-send-1" });
    expect(duplicate).toBeNull();
    expect(dispatched.filter((a) => a.type === "send")).toHaveLength(1);

    const countBeforeUnsub = seen.length;
    unsub();
    store.dispatch({ type: "connected", value: false });
    expect(seen).toHaveLength(countBeforeUnsub);
    api.dispose();

    let hookApi: ChatShellApi | null = null;
    const hookNotified = vi.fn();
    function Probe() {
      hookApi = useChatShellApi({ storage });
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    flushSync(() => root.render(createElement(StoreSourceContext, { value: source }, createElement(Probe))));
    expect(hookApi).not.toBeNull();
    hookApi!.subscribe(hookNotified);
    store.dispatch({ type: "connected", value: true });
    expect(hookNotified).toHaveBeenCalledTimes(1);
    flushSync(() => root.unmount());
    host.remove();
    store.dispatch({ type: "connected", value: false });
    expect(hookNotified).toHaveBeenCalledTimes(1);
  });

  it("recreates a live ChatShellApi across React StrictMode effect replay and disposes cleanly on unmount", async () => {
    const storage = memoryStorage();
    const { store, source, dispatched } = makeSource();
    let hookApi: ChatShellApi | null = null;
    const notified = vi.fn();

    function StrictProbe() {
      hookApi = useChatShellApi({ storage });
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    flushSync(() =>
      root.render(
        createElement(StrictMode, null, createElement(StoreSourceContext, { value: source }, createElement(StrictProbe))),
      ),
    );
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hookApi).not.toBeNull();
    hookApi!.subscribe(notified);
    store.dispatch({ type: "connected", value: false });
    expect(notified).toHaveBeenCalledTimes(1);

    const sent = hookApi!.send({ text: "StrictMode send", sendId: "strict-send-1" });
    expect(sent).toEqual({ sendId: "strict-send-1" });
    expect(dispatched.some((action) => action.type === "send" && action.sendId === "strict-send-1")).toBe(true);
    const countBeforeUnmount = notified.mock.calls.length;
    expect(countBeforeUnmount).toBeGreaterThanOrEqual(2);

    flushSync(() => root.unmount());
    host.remove();
    store.dispatch({ type: "connected", value: true });
    expect(notified).toHaveBeenCalledTimes(countBeforeUnmount);
  });
});
