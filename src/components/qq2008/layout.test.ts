// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeAppPreview, openAppPreview } from "@/lib/app-preview";
import { BOT_STATUS_AVATAR_KEYS, STATUS_AVATAR_BORED_AFTER_MS } from "@/lib/bot-status-avatar";
import { setLayoutPreference, startLayoutMode } from "@/lib/layout-mode";
import { CustomThemesSettings } from "../CustomThemesSettings";
import { themeCssProblem, themeFileSchema } from "../../../shared/theme";
import { wearTheme, wornTheme } from "@/lib/theme/runtime";
import * as media from "@/lib/live-call-media";
import { closeInbox, setInboxView } from "@/state/inbox";
import { initialState, type Bot } from "@/state/store";
import { StoreContext, type StoreValue } from "@/state/store-context";
import { requestFilesAndLinks } from "@/lib/files-and-links";
import { requestThreadBookmarks } from "@/lib/bookmark-drawer";
import { requestTaskBoardDrawer } from "@/lib/task-board-drawer";
import { Sidebar } from "../Sidebar";
import { ChatView } from "../ChatView";
import { friendList } from "./Friends";
import { partitionSidebarBots } from "@/lib/sidebar-layout";
import { QQProfileProvider } from "./Profile";
import { QQTools } from "./Chat";
import { QQShow } from "./Show";

vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));

const theme = { id: "qq-2008-classic", theme: { name: "QQ", skin: "daylight" as const } };
const bot: Bot = {
  id: "chief", name: "Doro", title: "Chief", threadId: "main", color: "green", description: "",
  modelSelection: { instanceId: "test", model: "default" }, notifications: true, unread: false, messages: [],
  singleWindowMode: true, pinnedMainThreadId: "main", chiefOfStaff: true,
  tasks: [{ threadId: "main", createdAt: 10, title: "Main" }, { threadId: "other", createdAt: 30, title: "Other" }],
};
let root: Root, host: HTMLElement, stop: () => void;
const layout = () => document.documentElement.dataset.layout;
const show = () => host.querySelector(".qq-show");
const draw = (sidePanelOpen = false, inForkPanel = false) => act(() => root.render(h(StoreContext, {
  value: { state: { ...initialState, bots: [bot], selectedId: bot.id }, dispatch: vi.fn() } as unknown as StoreValue,
  children: h(QQProfileProvider, { children: h(ChatView, { bot, sidePanelOpen, inForkPanel }) }),
})));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(this.classList.contains("chat-column") ? 200 : 0, 0, 960, 600);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  stop = startLayoutMode();
  wearTheme(theme);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  closeInbox();
  setInboxView(null);
  closeAppPreview();
  wearTheme(null);
  stop();
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("follows only the classic theme and keeps the modern preference after a restart", () => {
  expect(layout()).toBe("qq2008");
  wearTheme({ ...theme, id: "another" });
  expect(layout()).toBeUndefined();
  wearTheme(theme);
  setLayoutPreference("modern");
  stop();
  stop = startLayoutMode();
  expect(layout()).toBeUndefined();
  setLayoutPreference("follow");
  expect(layout()).toBe("qq2008");
  wearTheme(null);
  expect(layout()).toBeUndefined();
});

it("keeps safe-look modern through theme frames", () => {
  history.replaceState(null, "", "/?safe-look");
  wearTheme(theme);
  expect(layout()).toBeUndefined();
  history.replaceState(null, "", "/");
  wearTheme(theme);
  expect(layout()).toBeUndefined();
});

it("orders each contact once and ignores locked history in recents", () => {
  const other = { ...bot, id: "second", chiefOfStaff: false, section: "Team", pinned: true,
    singleWindowMode: false, tasks: [{ threadId: "new", title: "New", createdAt: 5, updatedAt: 20 }] };
  const department = { ...other, id: "third", pinned: false, chiefOfStaff: true, tasks: [] };
  const parts = partitionSidebarBots([other, department, bot, { ...bot, id: "hidden", hidden: true }]);
  expect(friendList(parts, false)).toEqual([bot, other, department]);
  expect(friendList(parts, true)).toEqual([other, bot]);
});

async function drawFriends(others: Bot[] = [], connected = false) {
  const dispatch = vi.fn();
  const running = { ...bot, tasks: [{ threadId: "main", title: "Main", createdAt: 10, busy: true }] };
  await act(async () => root.render(h(StoreContext, {
    value: { state: { ...initialState, connected, bots: [running, ...others] }, dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(), flushBotPatches: vi.fn() },
    children: h(QQProfileProvider, { children: h(Sidebar, { open: true, onClose: vi.fn() }) }),
  })));
  return { dispatch, footer: host.querySelector<HTMLElement>(".qq-footer")! };
}

function expectLamp(online: boolean) {
  const lamp = host.querySelector(".qq-lamp")!;
  expect(lamp.hasAttribute("data-off")).toBe(!online);
  expect(lamp.parentElement!.textContent).toBe(online ? "在线" : "连接中");
}

it("keeps the classic lamp online through a short interruption and cancels the timeout", async () => {
  vi.useFakeTimers();
  await drawFriends([], true);
  await drawFriends([], false);
  expectLamp(true);
  act(() => { vi.advanceTimersByTime(1_999); });
  expectLamp(true);
  await drawFriends([], true);
  act(() => { vi.advanceTimersByTime(2_000); });
  expectLamp(true);
});

it("shows connecting at two seconds on a fresh interruption and recovers immediately", async () => {
  vi.useFakeTimers();
  await drawFriends();
  expectLamp(false);
  await drawFriends([], true);
  expectLamp(true);
  await drawFriends([], false);
  act(() => { vi.advanceTimersByTime(1_999); });
  expectLamp(true);
  act(() => { vi.advanceTimersByTime(1); });
  expectLamp(false);
  await drawFriends([], true);
  expectLamp(true);
});

it("keeps all three visible specialists in the heading when switching to recent contacts", async () => {
  const other = { ...bot, id: "second", name: "Recent peer", chiefOfStaff: false, singleWindowMode: false };
  await drawFriends([other, { ...other, id: "third", name: "Inactive peer", tasks: [] }]);
  const heading = () => host.querySelector(".qq-fold")!.textContent;
  expect(heading()).toBe("我的专员 (3)");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Inactive peer");
  const recent = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find(b => b.textContent === "最近联系人")!;
  await act(async () => recent.click());
  expect(recent.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Recent peer");
  expect(host.querySelector(".qq-list")!.textContent).not.toContain("Inactive peer");
  expect(heading()).toBe("我的专员 (3)");
});

it("opens the account menu, settings and search from the four classic buttons", async () => {
  const { dispatch, footer } = await drawFriends();
  const update = footer.previousElementSibling as HTMLButtonElement;
  expect(update.matches("[data-sidebar-update-button]")).toBe(true);
  act(() => update.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "updates" });
  const buttons = [...footer.querySelectorAll("button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["菜单", "消息", "设置", "查找"]);
  const [menu, , settings, search] = buttons;
  expect(menu.querySelector<HTMLElement>("[data-avatar]")?.style.width).toBe("18px");
  expect(menu.querySelector(".qq-kitten")).toBeTruthy();
  await act(async () => menu.click());
  expect(document.getElementById(menu.getAttribute("aria-controls")!)?.role).toBe("menu");
  await act(async () => menu.click());
  expect(settings.title).toBe("系统设置");
  act(() => settings.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "appearance" });
  expect(search.title).toBe("查找");
  act(() => search.click());
  expect(document.activeElement).toBe(host.querySelector(".qq-search input"));
});

it("anchors 9+ and the running dot to the inbox icon and toggles the inbox", async () => {
  setInboxView({ botId: null, threadId: null, anchor: null, rows: Array.from({ length: 12 }, (_, i) => ({
    id: String(i), kind: "message", tab: "info", unread: true, at: i, from: { name: "Doro" }, text: "Hello",
  })) });
  const { footer } = await drawFriends();
  const inbox = footer.querySelector<HTMLButtonElement>("[data-sidebar-inbox]")!;
  expect(inbox.className).not.toMatch(/mx-auto|mb-1|size-\[46px\]/);
  expect(inbox.title).toContain("12");
  expect(inbox.getAttribute("aria-label")).toBe(inbox.title);
  const icon = inbox.querySelector("svg")!.parentElement!;
  expect(icon).not.toBe(inbox);
  expect(icon.querySelector("[data-inbox-count]")?.textContent).toBe("9+");
  expect(icon.querySelector("[data-inbox-running]")).toBeTruthy();
  for (const pressed of ["true", "false"]) {
    await act(async () => inbox.click());
    expect(inbox.getAttribute("aria-pressed")).toBe(pressed);
  }
});

it("keeps live call controls in a separate row above the classic footer", async () => {
  vi.spyOn(media, "useLiveMedia").mockReturnValue({ ...media.liveMedia(), phase: "live", botId: bot.id, threadId: "other" });
  const { footer } = await drawFriends();
  expect(footer.previousElementSibling?.querySelector("[aria-keyshortcuts]")).toBeTruthy();
  expect(footer.querySelectorAll("button")).toHaveLength(4);
});

it("renders seven full portraits including alerting and falls back to busy", () => {
  const statusAvatars = Object.fromEntries(BOT_STATUS_AVATAR_KEYS.map((key, i) =>
    [key, "/api/attachments/00000000-0000-4000-8000-00000000000" + i + ".png"]));
  const signals: Record<typeof BOT_STATUS_AVATAR_KEYS[number], Partial<Bot>> = {
    idle: {}, working: { activity: "working" }, busy: { busy: true },
    alerting: { activity: "waiting-on-you" }, handoff: { waitingForTeammates: true },
    afk: { activity: "no-signal" }, bored: { turnStartedAt: Date.now() - STATUS_AVATAR_BORED_AFTER_MS - 1000 },
  };
  for (const key of [...BOT_STATUS_AVATAR_KEYS, "alerting" as const]) {
    const current = { ...bot, id: "ordinary", tasks: [], ...signals[key], statusAvatars: { ...statusAvatars } };
    act(() => root.render(h(QQShow, { bot: current, toggle: vi.fn() })));
    expect(host.querySelector(".qq-status")?.getAttribute("data-status")).toBe(key);
    expect(host.querySelector(".qq-portrait img")?.getAttribute("src")).toBe(statusAvatars[key] ?? statusAvatars.busy);
    if (key === "alerting") delete statusAvatars.alerting;
  }
});

it("toggles QQ portraits without replacing the composer", () => {
  draw();
  const textarea = host.querySelector("textarea");
  expect(textarea).toBeTruthy();
  expect(show()).toBeTruthy();
  act(() => host.querySelector<HTMLButtonElement>(".qq-show button")!.click());
  act(() => host.querySelector<HTMLButtonElement>(".qq-expand")!.click());
  act(() => setLayoutPreference("modern"));
  expect(show()).toBeNull();
  expect(host.querySelector("textarea")).toBe(textarea);
});

it("yields to each drawer or preview and restores the manual preference", () => {
  draw();
  for (const request of [requestTaskBoardDrawer, requestThreadBookmarks, requestFilesAndLinks]) {
    act(() => request("main"));
    expect(show()).toBeNull();
    act(() => request("main"));
    expect(show()).toBeTruthy();
  }
  act(() => openAppPreview({ title: "Local", url: "/test" }));
  expect(show()).toBeNull();
  act(() => closeAppPreview());
  expect(show()).toBeTruthy();
  expect(localStorage.getItem("doro-qq-show-collapsed")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".qq-show button")!.click());
  draw(true);
  expect(host.querySelector(".qq-expand")).toBeNull();
  draw();
  expect(show()).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".qq-expand")!.click());
  expect(show()).toBeTruthy();
});

it("keeps fork panels free of both portraits", () => {
  draw(false, true);
  expect(host.querySelector(".qq-show, .qq-tools")).toBeNull();
});

it("offers files and links only inside the existing More menu even in a narrow chat", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
  draw();
  const header = host.querySelector('[data-look="chat-header"]')!;
  expect(header.textContent).not.toContain("Files and links");
  const trigger = header.querySelector('[data-testid="chat-more"]')!.closest("button")!;
  act(() => trigger.click());
  const item = document.querySelector<HTMLButtonElement>('[data-menu-key="files-and-links"]')!;
  expect(item.textContent).toContain("Files and links");
  act(() => item.click());
  expect(host.querySelector('[data-doro-side-drawer="files-and-links"]')?.textContent).toContain("No files or links");
});

it("hides the show when the actual chat is narrow on a wide screen", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(610);
  draw();
  expect(show()).toBeNull();
});


it("shares toolbar and tab actions with the existing file, computer and quota controls", () => {
  const onFile = vi.fn(), onComputer = vi.fn(), onQuota = vi.fn(), onChat = vi.fn();
  act(() => root.render(h(QQTools, { threadId: bot.threadId, board: false, bookmarks: false,
    count: 0, computer: true, onFile, onComputer, onQuota, onChat, children: null })));
  const click = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!.click();
  for (const name of ["传文件", "文件", "工具", "看电脑", "额度", "聊天"]) click(name);
  expect(onFile).toHaveBeenCalledTimes(2);
  expect(onComputer).toHaveBeenCalledTimes(2);
  expect(onQuota).toHaveBeenCalledOnce();
  expect(onChat).toHaveBeenCalledOnce();
});

it("falls back to the ordinary avatar after a failed status image and bounces both portraits", () => {
  const avatarUrl = "/api/attachments/00000000-0000-4000-8000-000000000011.png";
  const current = { ...bot, id: "ordinary", tasks: [], avatarUrl, statusAvatars: { idle: "/api/attachments/00000000-0000-4000-8000-000000000012.png" } };
  act(() => root.render(h(QQShow, { bot: current, toggle: vi.fn() })));
  const image = host.querySelector<HTMLImageElement>(".qq-portrait img")!;
  expect(image.getAttribute("src")).toBe(current.statusAvatars.idle);
  act(() => { image.dispatchEvent(new Event("error")); });
  expect(image.getAttribute("src")).toBe(avatarUrl);
  const animate = vi.fn();
  const figures = host.querySelectorAll<HTMLElement>(".qq-figure");
  expect(figures.length).toBe(2);
  for (const figure of figures) {
    figure.animate = animate;
    figure.click();
  }
  expect(animate).toHaveBeenCalledTimes(2);
});

it("creates the validated blue theme once and activates the existing edited copy on reuse", async () => {
  wearTheme(null);
  const writes: string[] = [];
  let file: typeof theme.theme | undefined;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      writes.push(path);
      if (path === "/api/themes/qq-2008-classic") file = JSON.parse(String(init.body)).theme;
      return Response.json({});
    }
    if (path === "/api/themes/active") return Response.json({ id: theme.id, theme: file });
    if (path === "/api/themes/history") return Response.json({ items: [] });
    return Response.json({ themes: file ? [{ id: theme.id, name: file.name, assets: [] }] : [] });
  });
  await act(async () => { root.render(h(CustomThemesSettings)); });
  expect(layout()).toBeUndefined();
  expect(writes).toEqual([]);
  const choose = () => act(async () => {
    [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("QQ 2008"))!.click();
  });
  await choose();
  const preset = themeFileSchema.parse(file);
  expect(preset.accent).toBe("#1f81d0");
  expect(themeCssProblem(preset.css!)).toBeNull();
  expect(layout()).toBe("qq2008");
  file = { name: "Custom blue", skin: "daylight" };
  await choose();
  expect(wornTheme()?.theme).toEqual(file);
  expect(writes).toEqual(["/api/themes/qq-2008-classic", "/api/themes/active", "/api/themes/active"]);
});
