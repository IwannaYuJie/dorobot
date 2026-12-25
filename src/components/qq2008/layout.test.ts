// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeAppPreview, openAppPreview } from "@/lib/app-preview";
import { BOT_STATUS_AVATAR_KEYS, STATUS_AVATAR_BORED_AFTER_MS } from "@/lib/bot-status-avatar";
import { setLayoutPreference, startLayoutMode } from "@/lib/layout-mode";
import { setAdvancedMode } from "@/lib/interface-mode";
import { setShowThreads } from "@/lib/thread-preferences";
import { CustomThemesSettings } from "../CustomThemesSettings";
import { themeCssProblem, themeFileSchema } from "../../../shared/theme";
import { wearTheme, wornTheme } from "@/lib/theme/runtime";
import * as media from "@/lib/live-call-media";
import { closeInbox, setInboxView } from "@/state/inbox";
import { initialState, type Bot, type Group } from "@/state/store";
import { StoreContext, type StoreValue } from "@/state/store-context";
import { requestFilesAndLinks } from "@/lib/files-and-links";
import { requestThreadBookmarks } from "@/lib/bookmark-drawer";
import { requestTaskBoardDrawer } from "@/lib/task-board-drawer";
import { Sidebar } from "../Sidebar";
import { ChatView } from "../ChatView";
import { friendList, qqChief } from "./Friends";
import { CHANNELS_SECTION_ID, partitionSidebarBots } from "@/lib/sidebar-layout";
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
  setAdvancedMode(false);
  setShowThreads(false);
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

async function drawFriends(
  others: Bot[] = [],
  connected = false,
  groups: Group[] = [],
  dispatch = vi.fn(),
  options: { bots?: Bot[]; selectedId?: string } = {},
) {
  const running = { ...bot, tasks: [{ threadId: "main", title: "Main", createdAt: 10, busy: true }] };
  const allBots = options.bots ?? [running, ...others];
  const selectedId = options.selectedId !== undefined ? options.selectedId : initialState.selectedId;
  await act(async () => root.render(h(StoreContext, {
    value: { state: { ...initialState, connected, bots: allBots, groups, selectedId }, dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(), flushBotPatches: vi.fn() },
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

it("keeps only non-chief specialists in the heading when switching to recent contacts while pinning chief above", async () => {
  const other = { ...bot, id: "second", name: "Recent peer", chiefOfStaff: false, singleWindowMode: false };
  await drawFriends([other, { ...other, id: "third", name: "Inactive peer", tasks: [] }]);
  const heading = () => host.querySelector(".qq-fold")!.textContent;
  expect(host.querySelector(".qq-chief")?.textContent).toContain("Doro");
  expect(heading()).toBe("我的专员 (2)");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Inactive peer");
  expect(host.querySelector(".qq-list")!.textContent).not.toContain("Doro");
  const recent = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find(b => b.textContent === "最近联系人")!;
  await act(async () => recent.click());
  expect(recent.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".qq-chief")?.textContent).toContain("Doro");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Recent peer");
  expect(host.querySelector(".qq-list")!.textContent).not.toContain("Inactive peer");
  expect(host.querySelector(".qq-list")!.textContent).not.toContain("Doro");
  expect(heading()).toBe("我的专员 (2)");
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

const makeGroup = (id: string, name: string, memberIds: string[], extra: Partial<Group> = {}): Group => ({
  id,
  threadId: `${id}-thread`,
  name,
  memberIds,
  defaultResponder: { kind: "mentions" },
  bulletin: "",
  unread: false,
  createdAt: 100,
  messages: [],
  ...extra,
});

it("在 Doro 2008 团队群聊折叠栏中展示已有非 DM 普通群聊并支持点击进入", async () => {
  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const helium: Bot = { ...bot, id: "helium", name: "Gemini Helium", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const existingGroup = makeGroup("grp-kimi-helium", "Kimi × Gemini Helium 群聊", [kimi.id, helium.id]);
  const { dispatch } = await drawFriends([kimi, helium], true, [existingGroup]);

  const roomsToggle = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find((btn) => btn.textContent?.includes("团队群聊 / 房间"))!;
  expect(roomsToggle).toBeTruthy();
  await act(async () => { roomsToggle.click(); });

  const roomList = host.querySelector(".qq-list")!;
  expect(roomList.textContent).not.toContain("暂无房间");
  expect(roomList.textContent).toContain("Kimi × Gemini Helium 群聊");

  const roomRow = [...roomList.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Kimi × Gemini Helium 群聊"))!;
  expect(roomRow).toBeTruthy();
  await act(async () => { roomRow.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: existingGroup.id });
});

it("在 Doro 2008 中可通过加号菜单新建群聊并在群组更新后立即展示", async () => {
  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const existingGroup = makeGroup("grp-existing", "Kimi × Gemini Helium 群聊", [bot.id, kimi.id]);
  const dispatch = vi.fn();
  await drawFriends([kimi], true, [existingGroup], dispatch);

  const plusBtn = host.querySelector<HTMLButtonElement>('button[aria-label="New or share"]')!;
  expect(plusBtn).toBeTruthy();
  await act(async () => { plusBtn.click(); });

  const newGroupItem = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((btn) => btn.textContent?.includes("New group chat"))!;
  expect(newGroupItem).toBeTruthy();
  await act(async () => { newGroupItem.click(); });

  const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Group chat name"]')!;
  expect(nameInput).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "后端联调群");
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const kimiPick = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Kimi K3.2 Flash") && !btn.closest(".qq-roster"))!;
  expect(kimiPick).toBeTruthy();
  await act(async () => { kimiPick.click(); });

  const submitBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Create group chat · 1 bot"))!;
  expect(submitBtn).toBeTruthy();
  await act(async () => { submitBtn.click(); });

  expect(dispatch).toHaveBeenCalledWith({
    type: "createGroup",
    memberIds: [kimi.id],
    name: "后端联调群",
    section: undefined,
  });

  const createdGroup = makeGroup("grp-created", "后端联调群", [kimi.id]);
  await drawFriends([kimi], true, [existingGroup, createdGroup], dispatch);

  const roomsToggle = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find((btn) => btn.textContent?.includes("团队群聊 / 房间"))!;
  await act(async () => { roomsToggle.click(); });
  const roomList = host.querySelector(".qq-list")!;
  expect(roomList.textContent).toContain("Kimi × Gemini Helium 群聊");
  expect(roomList.textContent).toContain("后端联调群");
});

it("在默认（现代）主题下展示非 DM 普通群聊并支持新增群聊更新与加号菜单新建入口", async () => {
  wearTheme(null);
  expect(layout()).toBeUndefined();

  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const existingGroup = makeGroup("grp-kimi-helium", "Kimi × Gemini Helium 群聊", [bot.id, kimi.id]);
  const dispatch = vi.fn();
  await drawFriends([kimi], true, [existingGroup], dispatch);

  expect(host.querySelector(".qq-roster")).toBeNull();
  expect(host.querySelector(".qq-chief")).toBeNull();
  expect(host.textContent).toContain("Doro");
  const groupSection = host.querySelector(`[data-sidebar-section-id="${CHANNELS_SECTION_ID}"]`);
  expect(groupSection).toBeTruthy();
  expect(groupSection!.textContent).toContain("Kimi × Gemini Helium 群聊");

  const addedGroup = makeGroup("grp-new-modern", "模型对比群", [kimi.id]);
  await drawFriends([kimi], true, [existingGroup, addedGroup], dispatch);
  const updatedSection = host.querySelector(`[data-sidebar-section-id="${CHANNELS_SECTION_ID}"]`);
  expect(updatedSection!.textContent).toContain("Kimi × Gemini Helium 群聊");
  expect(updatedSection!.textContent).toContain("模型对比群");

  const plusBtn = host.querySelector<HTMLButtonElement>('button[aria-label="New or share"]')!;
  expect(plusBtn).toBeTruthy();
  await act(async () => { plusBtn.click(); });
  const menuItems = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((btn) => btn.textContent?.trim() ?? "");
  expect(menuItems.some((text) => text.includes("New group chat"))).toBe(true);
});

function setSearchInput(value: string) {
  const input = host.querySelector<HTMLInputElement>(".qq-search input")!;
  expect(input).toBeTruthy();
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("在 Doro 2008 中主控常驻 AI 好友下方且独立于手风琴，打开群聊/最近联系人/收起专员后均可见并可一击返回", async () => {
  const chief: Bot = {
    ...bot,
    id: "chief-main",
    name: "首席主控",
    title: "团队总管",
    chiefOfStaff: true,
    unread: true,
    activity: "working",
    singleWindowMode: true,
    tasks: [{ threadId: "main", title: "Main", createdAt: 10, busy: true }],
  };
  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", title: "高速助手", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const helium: Bot = { ...bot, id: "helium", name: "Gemini Helium", title: "群聊助手", chiefOfStaff: false, singleWindowMode: false, tasks: [{ threadId: "h1", title: "Recent", createdAt: 20 }] };
  const group = makeGroup("grp-kimi-helium", "Kimi × Gemini Helium 群聊", [kimi.id, helium.id]);
  const dispatch = vi.fn();

  await drawFriends([], true, [group], dispatch, { bots: [chief, kimi, helium], selectedId: chief.id });

  const roster = host.querySelector(".qq-roster")!;
  const children = [...roster.children];
  const titleIdx = children.findIndex((el) => el.classList.contains("qq-strip") && el.textContent === "AI 好友");
  const chiefIdx = children.findIndex((el) => el.classList.contains("qq-chief"));
  const friendsFoldIdx = children.findIndex((el) => el.classList.contains("qq-fold") && el.textContent?.startsWith("我的专员"));
  expect(titleIdx).toBe(0);
  expect(chiefIdx).toBe(1);
  expect(friendsFoldIdx).toBe(2);

  const chiefBox = host.querySelector<HTMLElement>(".qq-chief")!;
  expect(chiefBox.closest(".qq-list")).toBeNull();
  const chiefRow = chiefBox.querySelector<HTMLElement>(`[data-sidebar-bot-row="${chief.id}"]`)!;
  expect(chiefRow).toBeTruthy();
  expect(chiefRow.getAttribute("aria-current")).toBe("page");
  expect(chiefRow.querySelector('[data-testid="chief-crown"]')).toBeTruthy();
  expect(chiefRow.querySelector("[data-avatar]")).toBeTruthy();
  expect(chiefRow.querySelector('[data-testid="bot-role"]')?.textContent).toContain("团队总管");
  expect(host.querySelectorAll(`[data-sidebar-bot-row="${chief.id}"]`)).toHaveLength(1);
  expect(host.querySelector(".qq-fold")!.textContent).toBe("我的专员 (2)");
  expect(host.querySelector(".qq-list")!.textContent).not.toContain(chief.name);

  // 切换到群聊并进入群聊会话后，主控仍常驻且单击主行一击返回主控对话
  const roomsFold = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find((btn) => btn.textContent?.includes("团队群聊 / 房间"))!;
  await act(async () => { roomsFold.click(); });
  expect(roomsFold.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".qq-chief")).toBeTruthy();
  const roomBtn = [...host.querySelectorAll<HTMLButtonElement>(".qq-list button")].find((btn) => btn.textContent?.includes(group.name))!;
  await act(async () => { roomBtn.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: group.id });

  dispatch.mockClear();
  await drawFriends([], true, [group], dispatch, { bots: [chief, kimi, helium], selectedId: group.id });
  const chiefRowInRoom = host.querySelector<HTMLElement>(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)!;
  expect(chiefRowInRoom).toBeTruthy();
  expect(chiefRowInRoom.getAttribute("aria-current")).toBeNull();
  await act(async () => { chiefRowInRoom.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: chief.id });

  // 切换到最近联系人后主控仍常驻且不重复
  const recentFold = [...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].find((btn) => btn.textContent?.includes("最近联系人"))!;
  await act(async () => { recentFold.click(); });
  expect(recentFold.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)).toBeTruthy();
  expect(host.querySelectorAll(`[data-sidebar-bot-row="${chief.id}"]`)).toHaveLength(1);

  // 收起当前展开的手风琴（所有分组均折叠）后主控依然常驻可见
  await act(async () => { recentFold.click(); });
  expect([...host.querySelectorAll<HTMLButtonElement>(".qq-fold")].every((btn) => btn.getAttribute("aria-expanded") === "false")).toBe(true);
  expect(host.querySelector(".qq-list")).toBeNull();
  expect(host.querySelector(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)).toBeTruthy();
});

it("在 Doro 2008 中主控保留右键/操作菜单与子线程展开收起，且主行与子线程区同级分离", async () => {
  setAdvancedMode(true);
  setShowThreads(true);
  const chief: Bot = {
    ...bot,
    id: "chief-threads",
    name: "总管主控",
    title: "统筹调度",
    chiefOfStaff: true,
    singleWindowMode: false,
    threadId: "t-main",
    tasks: [
      { threadId: "t-main", title: "主控主线", createdAt: 10 },
      { threadId: "t-ops", title: "排查线上日志", createdAt: 20, unread: true },
      { threadId: "t-rel", title: "发版预检队列", createdAt: 30 },
    ],
  };
  const worker: Bot = { ...bot, id: "worker-1", name: "运维专员", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const dispatch = vi.fn();

  await drawFriends([], true, [], dispatch, { bots: [chief, worker], selectedId: chief.id });

  const chiefBox = host.querySelector<HTMLElement>(".qq-chief")!;
  expect(chiefBox).toBeTruthy();

  // 打开操作菜单（更多按钮），验证菜单弹出并可按 Escape 关闭
  vi.useFakeTimers();
  const actionsBtn = chiefBox.querySelector<HTMLButtonElement>(`[data-bot-actions="${chief.id}"]`)!;
  expect(actionsBtn).toBeTruthy();
  await act(async () => { actionsBtn.click(); });
  const btnMenu = document.querySelector<HTMLElement>('[role="menu"][data-bot-menu]');
  expect(btnMenu).toBeTruthy();
  expect(btnMenu!.textContent).toContain("Edit Profile");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
  expect(document.querySelector('[role="menu"][data-bot-menu]')).toBeNull();

  // 右键触发同样独立弹出菜单
  const chiefRow = chiefBox.querySelector<HTMLElement>(`[data-sidebar-bot-row="${chief.id}"]`)!;
  await act(async () => {
    chiefRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 90 }));
  });
  const ctxMenu = document.querySelector<HTMLElement>('[role="menu"][data-bot-menu]');
  expect(ctxMenu).toBeTruthy();
  expect(ctxMenu!.textContent).toContain("Edit Profile");
  vi.useRealTimers();

  // 展开与收起子线程，验证主行 .group 与子线程 [role="group"] 为 .qq-chief 直接子节点（主行不随子线程滚出）
  const toggleBtn = chiefBox.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  expect(toggleBtn).toBeTruthy();
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { toggleBtn.click(); });
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

  const threadGroup = chiefBox.querySelector<HTMLElement>(':scope > [role="group"]')!;
  const mainGroup = chiefBox.querySelector<HTMLElement>(":scope > .group")!;
  expect(mainGroup).toBeTruthy();
  expect(threadGroup).toBeTruthy();
  expect(threadGroup.contains(mainGroup)).toBe(false);
  expect(threadGroup.textContent).toContain("排查线上日志");
  expect(threadGroup.textContent).toContain("发版预检队列");
  const opsThreadBtn = [...threadGroup.querySelectorAll<HTMLElement>('[role="button"], button')].find((el) => el.textContent?.includes("排查线上日志"))!;
  expect(opsThreadBtn).toBeTruthy();
  await act(async () => { opsThreadBtn.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: chief.id, threadId: "t-ops" });

  // 收起子线程
  await act(async () => { toggleBtn.click(); });
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  expect(chiefBox.querySelector(':scope > [role="group"]')).toBeNull();
});

it("在 Doro 2008 中搜索命中主控或其子线程时显示主控栏，不命中隐藏，清空立即恢复", async () => {
  setAdvancedMode(true);
  setShowThreads(true);
  const chief: Bot = {
    ...bot,
    id: "chief-search",
    name: "星芒总管",
    title: "全局主控",
    chiefOfStaff: true,
    singleWindowMode: false,
    threadId: "t-main",
    tasks: [
      { threadId: "t-main", title: "日常调度", createdAt: 10 },
      { threadId: "t-sub", title: "双隧道提速专项", createdAt: 20 },
    ],
  };
  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", title: "高速模型", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  await drawFriends([], true, [], vi.fn(), { bots: [chief, kimi], selectedId: chief.id });

  // 1) 命中主控名称 -> 主控栏显示且不在 .qq-list 重复
  await setSearchInput("星芒");
  expect(host.querySelector(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)).toBeTruthy();
  expect(host.querySelectorAll(`[data-sidebar-bot-row="${chief.id}"]`)).toHaveLength(1);
  expect(host.querySelector(".qq-list")!.textContent).not.toContain("星芒总管");

  // 2) 命中主控子线程标题 -> 主控栏显示并展开命中子线程
  await setSearchInput("双隧道提速");
  expect(host.querySelector(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)).toBeTruthy();
  expect(host.querySelector('.qq-chief > [role="group"]')?.textContent).toContain("双隧道提速专项");

  // 3) 仅命中其他专员，不命中主控 -> 主控栏隐藏，其他专员在列表显示
  await setSearchInput("Kimi");
  expect(host.querySelector(".qq-chief")).toBeNull();
  expect(host.querySelector(".qq-list")!.textContent).toContain("Kimi K3.2 Flash");

  // 4) 完全不命中 -> 主控栏隐藏
  await setSearchInput("不存在的关键词xyz");
  expect(host.querySelector(".qq-chief")).toBeNull();

  // 5) 清空搜索 -> 主控栏立即恢复常驻，手风琴恢复
  await setSearchInput("");
  expect(host.querySelector(`.qq-chief [data-sidebar-bot-row="${chief.id}"]`)).toBeTruthy();
  expect(host.querySelector(".qq-fold")!.textContent).toBe("我的专员 (1)");
});

it("无主控时不渲染空框，且 qqChief 支持置顶主控去重识别", async () => {
  const kimi: Bot = { ...bot, id: "kimi", name: "Kimi K3.2 Flash", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  const helium: Bot = { ...bot, id: "helium", name: "Gemini Helium", chiefOfStaff: false, singleWindowMode: false, tasks: [] };
  await drawFriends([], true, [], vi.fn(), { bots: [kimi, helium], selectedId: kimi.id });

  expect(host.querySelector(".qq-chief")).toBeNull();
  expect(host.querySelector(".qq-fold")!.textContent).toBe("我的专员 (2)");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Kimi K3.2 Flash");
  expect(host.querySelector(".qq-list")!.textContent).toContain("Gemini Helium");

  // universalPins 下置顶的主控也能被 qqChief 识别且不重复
  const pinnedChief: Bot = { ...bot, id: "pinned-chief", name: "置顶主控", chiefOfStaff: true, pinned: true, singleWindowMode: true, tasks: [] };
  const parts = partitionSidebarBots([pinnedChief, kimi], { universalPins: true });
  expect(qqChief(parts)?.id).toBe("pinned-chief");
});
