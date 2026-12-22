// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreContext, StoreProvider, initialState, reducer, useStore, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...(await original<typeof import("@/lib/interface-mode")>()),
  useAdvancedMode: () => uiState.advanced,
}));
const uiState = vi.hoisted(() => ({ showThreads: true, advanced: true }));
vi.mock("@/lib/thread-preferences", async (original) => ({
  ...(await original<typeof import("@/lib/thread-preferences")>()),
  useShowThreads: () => uiState.showThreads,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { packaged: false } }, ready: true }),
}));
vi.mock("@/lib/live-call-media", async (original) => {
  const actual = await original<typeof import("@/lib/live-call-media")>();
  return { ...actual, useLiveMedia: actual.liveMedia };
});

import { BotListItem, botRowProps, type BotRowProps } from "./Sidebar";
import { useChatMoreItems } from "./ChatMoreMenu";
import { BotEditorContext } from "./bot-settings/BotEditorContext";
import { IdentitySection } from "./bot-settings/IdentitySection";
import { BotConversations } from "./bot-panel/Conversations";
import { DetailsTab } from "./bot-panel/DetailsTab";
import { BotContextMenu } from "./SidebarBotMenu";
import { SidebarNewChatPanel } from "./SidebarNewChatPanel";
import { BotActivityPicker, TaskPicker } from "./TaskPicker";
import { SidebarBotActivity, crossBotAttentionThreads, crossBotPinnedThreads, threadsWaitingOnPerson, threadsWhenTreeHidden } from "./SidebarBotActivity";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeBot = (extra: Partial<Bot> = {}): Bot => ({
  id: "cos",
  threadId: "th-main",
  mainThreadId: "th-main",
  name: "主控",
  title: "Chief",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "claude", model: "m" },
  messages: [{ id: "m1", role: "bot", kind: "text", text: "Hi", at: 1 }],
  tasks: [
    { threadId: "th-main", title: "Main", createdAt: 10 },
    { threadId: "th-sub", title: "Sub", createdAt: 5 },
  ],
  ...extra,
});

describe("singleWindowMode UI convergence", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    uiState.advanced = true;
    uiState.showThreads = true;
    if (root) act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  it("hides sub-thread expansion and new-thread '+' button only when bot.singleWindowMode is true", () => {
    const BotRow = (BotListItem as unknown as { type: (props: BotRowProps) => ReactElement }).type;
    const baseState = { ...initialState, activeView: "chat" as const, selectedId: "cos" };
    const sharedOpts = {
      query: "",
      density: "comfortable" as const,
      onMenu: vi.fn(),
    };

    const normalHtml = renderToStaticMarkup(
      createElement(BotRow, botRowProps(baseState, vi.fn(), makeBot({ singleWindowMode: false }), sharedOpts)),
    );
    expect(normalHtml).toContain("New thread");

    const swHtml = renderToStaticMarkup(
      createElement(BotRow, botRowProps(baseState, vi.fn(), makeBot({ singleWindowMode: true }), sharedOpts)),
    );
    expect(swHtml).not.toContain("New thread");
    expect(swHtml).not.toContain('data-thread="th-sub"');
  });

  it("hides new-thread and threads items in useChatMoreItems when singleWindowMode is true", () => {
    uiState.showThreads = false;
    const captured: Record<string, string[]> = {};
    function Probe({ label, profile }: { label: string; profile: Bot }) {
      const { items } = useChatMoreItems(profile);
      captured[label] = items.map((item) => item.key);
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement(Probe, { label: "sw", profile: makeBot({ singleWindowMode: true }) }),
          createElement(Probe, { label: "normal", profile: makeBot({ singleWindowMode: false }) }),
        ),
      );
    });

    expect(captured.sw).not.toContain("new-thread");
    expect(captured.sw).not.toContain("threads");
    expect(captured.normal).toContain("new-thread");
    expect(captured.normal).toContain("threads");
  });

  it("renders single-window toggle in IdentitySection and patches singleWindowMode", () => {
    const patch = vi.fn();
    const bot = makeBot({ singleWindowMode: false });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement(
            BotEditorContext.Provider,
            { value: { request: vi.fn(), draft: false } },
            createElement(IdentitySection, {
              bot,
              patch,
              activeState: "idle",
              mascotMotion: null,
            }),
          ),
        ),
      );
    });

    const sw = host.querySelector<HTMLButtonElement>('[data-testid="bot-single-window-switch"]');
    expect(sw).not.toBeNull();
    act(() => sw!.click());
    expect(patch).toHaveBeenCalledWith({ singleWindowMode: true });
  });

  it("hides BotConversations list and new-conversation button when singleWindowMode is true", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement(BotConversations, { bot: makeBot({ singleWindowMode: true }) }),
        ),
      );
    });
    expect(host.querySelector("[data-panel-card=\"conversations\"]")).toBeNull();
    expect(host.querySelector("[data-conversations-new]")).toBeNull();

    act(() => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement(BotConversations, { bot: makeBot({ singleWindowMode: false }) }),
        ),
      );
    });
    expect(host.querySelector("[data-panel-card=\"conversations\"]")).not.toBeNull();
    expect(host.querySelector("[data-conversations-new]")).not.toBeNull();
  });

  it("redirects SidebarNewChatPanel click on singleWindowMode bot to openBot instead of newTask", () => {
    uiState.showThreads = true;
    const onClose = vi.fn();
    const dispatchSpy = vi.fn();
    const swBot = makeBot({ id: "cos", singleWindowMode: true, pinnedMainThreadId: "th-main", threadId: "th-main" });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot] }, dispatch: dispatchSpy, flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement(SidebarNewChatPanel, {
            anchor: null,
            onClose,
            onNewGroup: vi.fn(),
          }),
        ),
      );
    });

    const row = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("主控"));
    expect(row).toBeDefined();
    expect(row!.getAttribute("aria-label")).toContain(". Open");
    act(() => row!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "newTask" }));
  });

  it("hides newThread, viewThreads, setMain, and deleteAll in BotContextMenu when singleWindowMode is true", () => {
    uiState.advanced = false;
    uiState.showThreads = false;
    const swBot = makeBot({ id: "cos", singleWindowMode: true, threadId: "th-main" });
    const normalBot = makeBot({ id: "normal", name: "Normal", singleWindowMode: false, threadId: "th-sub", mainThreadId: "th-main" });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot, normalBot], selectedId: "cos" }, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement(BotContextMenu, {
            menu: { botId: "cos", x: 10, y: 10 },
            onClose: vi.fn(),
            onArchive: vi.fn(),
            onDelete: vi.fn(),
            onMoveToSection: vi.fn(),
            onNewFolder: vi.fn(),
            onNewTaskFolder: vi.fn(),
          }),
        ),
      );
    });

    const swMenuText = document.body.textContent ?? "";
    expect(swMenuText).not.toContain("New thread");
    expect(swMenuText).not.toContain("View threads");
    expect(swMenuText).not.toContain("Set as main thread");
    expect(swMenuText).not.toContain("Delete all conversations");
    expect(swMenuText).toContain("New context");

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot, normalBot], selectedId: "normal" }, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement(BotContextMenu, {
            menu: { botId: "normal", x: 10, y: 10 },
            onClose: vi.fn(),
            onArchive: vi.fn(),
            onDelete: vi.fn(),
            onMoveToSection: vi.fn(),
            onNewFolder: vi.fn(),
            onNewTaskFolder: vi.fn(),
          }),
        ),
      );
    });

    const normalMenuText = document.body.textContent ?? "";
    expect(normalMenuText).toContain("New thread");
    expect(normalMenuText).toContain("View threads");
    expect(normalMenuText).toContain("Set as main thread");
  });

  it("intercepts newTask dispatch on a singleWindowMode bot without calling POST /api/bots/:id/tasks", () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchSpy);
    const swBot = makeBot({ id: "cos", singleWindowMode: true, pinnedMainThreadId: "th-main", threadId: "th-main" });
    let capturedDispatch: ReturnType<typeof useStore>["dispatch"] | null = null;
    function Harness() {
      const { dispatch } = useStore();
      capturedDispatch = dispatch;
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(createElement(StoreProvider, null, createElement(Harness)));
    });
    act(() => {
      capturedDispatch!({ type: "botPatched", bot: swBot });
    });
    fetchSpy.mockClear();
    const onCreated = vi.fn();
    act(() => {
      capturedDispatch!({ type: "newTask", botId: "cos", onCreated });
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    const createCalls = fetchSpy.mock.calls.filter(([url]) => typeof url === "string" && url.endsWith("/api/bots/cos/tasks"));
    expect(createCalls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it("DetailsTab hides BotConversations and renders single-window status + start-fresh button when singleWindowMode is true", () => {
    const swBot = makeBot({ id: "cos", singleWindowMode: true, threadId: "th-main" });
    const derived = {
      botRoutines: [],
      botApps: [],
      botFiles: [],
      mcpServers: [],
    } as unknown as Parameters<typeof DetailsTab>[0]["derived"];

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot], selectedId: "cos" }, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement(DetailsTab, { bot: swBot, derived, onOpen: vi.fn() }),
        ),
      );
    });

    expect(host.querySelector("[data-panel-card=\"conversations\"]")).toBeNull();
    expect(host.querySelector("[data-conversations-new]")).toBeNull();
    expect(host.querySelector("[data-panel-card=\"single-window\"]")).not.toBeNull();
    expect(host.querySelector("[data-testid=\"details-start-fresh\"]")).not.toBeNull();
  });

  it("hides TaskPicker and leaves newTask navigation to openBot when singleWindowMode is true", () => {
    uiState.showThreads = true;
    const swBot = makeBot({
      id: "cos",
      singleWindowMode: true,
      pinnedMainThreadId: "th-main",
      threadId: "th-sub",
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot], selectedId: "cos" }, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement(TaskPicker, { bot: swBot }),
        ),
      );
    });
    expect(host.innerHTML).toBe("");

    const next = reducer({ ...initialState, bots: [swBot], activeView: "task-board" }, { type: "newTask", botId: "cos" });
    expect(next.activeView).toBe("chat");
    expect(next.selectedId).toBe("cos");
    expect(next.bots[0]).toMatchObject({ threadId: "th-sub", pinnedMainThreadId: "th-main" });
  });

  it("shows a pending card in global attention without exposing the single-window thread list", () => {
    const bot = makeBot({ singleWindowMode: true, pinnedMainThreadId: "th-main", tasks: [
      { threadId: "th-main", title: "Main", createdAt: 1 },
      { threadId: "ask", title: "Review", createdAt: 2, activity: "waiting-on-you", busy: false },
      { threadId: "run", title: "Run", createdAt: 3, activity: "waiting-on-you", routineRunId: "r" },
      { threadId: "other", title: "Problems to look at", createdAt: 4, busy: true, unread: true },
    ] });
    expect(crossBotAttentionThreads([bot], {}).map(entry => entry.task.threadId)).toEqual(["ask"]);
    expect(threadsWaitingOnPerson(bot, {})).toEqual([]);
    expect(threadsWhenTreeHidden(bot, {})).toEqual([]);
  });

  it("hides BotActivityPicker, SidebarBotActivity, and cross-bot pinned subthreads for singleWindowMode bots even when legacy threads are unread or pinned", () => {
    uiState.showThreads = false;
    const swBot = makeBot({
      id: "cos",
      singleWindowMode: true,
      pinnedMainThreadId: "th-main",
      threadId: "th-main",
      tasks: [
        { threadId: "th-main", title: "Permanent Main", createdAt: 200, updatedAt: 300 },
        { threadId: "th-old-unread", title: "Legacy Unread", createdAt: 100, updatedAt: 150, unread: true, pinned: true },
      ],
    });

    expect(threadsWhenTreeHidden(swBot, {})).toEqual([]);
    expect(threadsWaitingOnPerson(swBot, {})).toEqual([]);
    expect(crossBotPinnedThreads([swBot], [], {})).toEqual([]);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        createElement(
          StoreContext.Provider,
          { value: { state: { ...initialState, bots: [swBot], selectedId: "cos" }, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } },
          createElement("div", null,
            createElement(BotActivityPicker, { bot: swBot }),
            createElement(SidebarBotActivity, { bot: swBot, rowThreadId: "th-main", density: "comfortable", pendingQueued: {}, dispatch: vi.fn() }),
          ),
        ),
      );
    });

    expect(host.querySelector("[data-background-activity]")).toBeNull();
    expect(host.querySelector("[data-sidebar-bot-activity]")).toBeNull();
  });
});
