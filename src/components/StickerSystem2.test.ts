import { lastLine } from "./sidebar-preview";
// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, InstanceInfo, Message } from "@/state/store";
import type { StickerPack, StickerRecord } from "../../shared/stickers";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  mobile: false,
  packs: [] as StickerPack[],
  stickers: [] as StickerRecord[],
  favoritedCalls: [] as Array<{ id: string; body: unknown }>,
  stealCalls: [] as unknown[],
  uploadCalls: [] as unknown[],
  failFavorite: false,
}));

const ENGINE = "engine-sticker-test";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/cloud-guest")>(),
  useCanWriteIn: () => true,
  useReactor: () => "user",
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("./CallView", () => ({ CallButton: () => null, CallOverlay: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    capabilities: {
      dictation: { available: false },
      host: { packaged: false, platform: "other" },
      localComputer: { available: false },
    },
    ready: true,
  }),
}));

const {
  deriveFavoriteStickers,
  deriveRecentStickers,
  filterStickersByQuery,
  loadStickers,
  matchStickerSuggestions,
  recordStickerUsageApi,
  resetStickersStoreForTest,
  toggleStickerFavoriteApi,
} = await import("@/state/stickers");
const { BotEditorStore, initialState } = await import("@/state/store");
const { restoreComposerDraft, failedComposerSends, forgetFailedComposerSend } = await import("@/lib/drafts");
const { ChatView } = await import("./ChatView");
const { RoomTextMessage } = await import("./RoomTextMessage");
const { StickerBubble } = await import("./StickerBubble");
const { StickerPickerPanel } = await import("./StickerPickerPanel");
const { default: StickerManageDrawer } = await import("./StickerManageDrawer");
const { StickerLibraryModal } = await import("./StickerLibraryModal");
const { Composer } = await import("./Composer");

const PACK_A: StickerPack = {
  id: "pack_a",
  name: "Doro",
  description: "",
  builtin: false,
  stickerCount: 2,
  createdAt: 1,
  updatedAt: 1,
};

function makeStickers(): StickerRecord[] {
  return [
    {
      id: "s1",
      packId: "pack_a",
      filename: "happy.png",
      mime: "image/png",
      ext: "png",
      bytes: 100,
      sha256: "hash1",
      keywords: "happy yay 开心 好耶",
      url: "https://example.com/s1.png",
      thumbUrl: "https://example.com/s1-thumb.png",
      favorite: false,
      useCount: 3,
      lastUsedAt: 300,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "s2",
      packId: "pack_a",
      filename: "slacking.gif",
      mime: "image/gif",
      ext: "gif",
      bytes: 120,
      sha256: "hash2",
      animated: true,
      keywords: "slack 摸鱼 躺平",
      url: "https://example.com/s2.gif",
      favorite: true,
      useCount: 1,
      lastUsedAt: 100,
      createdAt: 2,
      updatedAt: 2,
    },
  ];
}

const bot: Bot = {
  id: "doro",
  threadId: "doro-thread",
  name: "Doro",
  title: "",
  description: "",
  color: "purple",
  notifications: false,
  unread: false,
  busy: false,
  messages: [],
  approvalMode: "ask",
  modelSelection: { instanceId: ENGINE, model: "m" },
};

const room: Group = {
  id: "room-1",
  threadId: "room-thread-1",
  name: "Lounge",
  memberIds: [bot.id],
  defaultResponder: { kind: "member", botId: bot.id },
  bulletin: "",
  unread: false,
  createdAt: 1,
  setupCompletedAt: 1,
  messages: [],
};

let root: Root;
let container: HTMLDivElement;

const settle = () => new Promise((r) => setTimeout(r, 10));

function renderWithStore(node: React.ReactNode, messages: Message[] = []) {
  const b: Bot = { ...bot, messages, activeLeafId: messages.at(-1)?.id };
  const state: AppState = {
    ...initialState,
    connected: true,
    selectedId: b.id,
    bots: [b],
    groups: [room],
    instances: [{ instanceId: ENGINE, driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
    config: { ...initialState.config, stickersEnabled: true } as AppState["config"],
  };
  const value = {
    state,
    dispatch: fixture.dispatch,
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: node })));
}

beforeEach(async () => {
  fixture.dispatch.mockReset();
  fixture.mobile = false;
  fixture.packs = [PACK_A];
  fixture.stickers = makeStickers();
  fixture.favoritedCalls = [];
  fixture.stealCalls = [];
  fixture.uploadCalls = [];
  fixture.failFavorite = false;

  resetStickersStoreForTest();

  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: fixture.mobile ? q.includes("max-width: 767.98px") : !q.includes("max-width"),
    addEventListener() {},
    removeEventListener() {},
  }));

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url.endsWith("/api/stickers")) {
      return new Response(JSON.stringify({ ok: true, enabled: true, packs: fixture.packs, stickers: fixture.stickers }), { status: 200 });
    }
    const favMatch = url.match(/\/api\/stickers\/([^/]+)\/favorite$/);
    if (favMatch) {
      const id = decodeURIComponent(favMatch[1]!);
      fixture.favoritedCalls.push({ id, body });
      if (fixture.failFavorite) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      }
      const nextFav = Boolean(body?.favorite);
      fixture.stickers = fixture.stickers.map((s) => (s.id === id ? { ...s, favorite: nextFav } : s));
      return new Response(JSON.stringify({ ok: true, sticker: fixture.stickers.find((s) => s.id === id) }), { status: 200 });
    }
    const useMatch = url.match(/\/api\/stickers\/([^/]+)\/use$/);
    if (useMatch) {
      const id = decodeURIComponent(useMatch[1]!);
      fixture.stickers = fixture.stickers.map((s) =>
        s.id === id ? { ...s, useCount: (s.useCount ?? 0) + 1, lastUsedAt: Date.now() } : s,
      );
      return new Response(JSON.stringify({ ok: true, sticker: fixture.stickers.find((s) => s.id === id) }), { status: 200 });
    }
    if (url.endsWith("/api/stickers/from-chat")) {
      fixture.stealCalls.push(body);
      const id = body?.stickerId;
      fixture.stickers = fixture.stickers.map((s) => (s.id === id ? { ...s, favorite: true } : s));
      return new Response(JSON.stringify({ ok: true, sticker: fixture.stickers.find((s) => s.id === id) }), { status: 200 });
    }
    if (url.endsWith("/api/stickers/upload")) {
      fixture.uploadCalls.push(body);
      const uploaded: StickerRecord = {
        id: "s_uploaded",
        packId: body?.packId || "pack_a",
        filename: "pasted.png",
        mime: "image/png",
        ext: "png",
        bytes: 64,
        sha256: "hash_up",
        keywords: "pasted",
        url: "https://example.com/pasted.png",
        favorite: false,
        useCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      fixture.stickers = [uploaded, ...fixture.stickers];
      return new Response(JSON.stringify({ ok: true, imported: [uploaded], duplicates: 0, errors: [] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });

  await loadStickers(true);
  restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "", attachments: [] });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  const key = `bot:${bot.id}:${bot.threadId}`;
  for (const failed of failedComposerSends(key)) forgetFailedComposerSend(key, failed.id);
  container.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Sticker System 2.0", () => {
  it("derives favorites, recents, search filtering, and 1-12 char keyword suggestions", () => {
    const list = makeStickers();
    expect(deriveFavoriteStickers(list).map((s) => s.id)).toEqual(["s2"]);
    expect(deriveRecentStickers(list).map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(filterStickersByQuery("摸鱼", list).map((s) => s.id)).toEqual(["s2"]);
    expect(matchStickerSuggestions("happy", list).map((s) => s.id)).toEqual(["s1"]);
    expect(matchStickerSuggestions("/happy", list)).toEqual([]);
    expect(matchStickerSuggestions("@happy", list)).toEqual([]);
    expect(matchStickerSuggestions("a".repeat(13), list)).toEqual([]);
  });

  it("updates favorites optimistically and rolls back when API fails", async () => {
    fixture.failFavorite = true;
    await expect(toggleStickerFavoriteApi("s1", true)).rejects.toThrow();
    expect(fixture.stickers.find((s) => s.id === "s1")?.favorite).toBe(false);

    fixture.failFavorite = false;
    const updated = await toggleStickerFavoriteApi("s1", true);
    expect(updated.favorite).toBe(true);
    await recordStickerUsageApi("s2");
    expect(fixture.stickers.find((s) => s.id === "s2")?.useCount).toBe(2);
  });

  it("splits user and bot messages into standalone text + frameless sticker bubbles and hides unknown IDs", async () => {
    const msgs: Message[] = [
      { id: "m1", role: "user", kind: "text", text: "look here {{sticker:s1}}", at: 1 },
      { id: "m2", parentId: "m1", role: "bot", kind: "text", text: "nice one! {{sticker:s2}} {{sticker:missing_id}}", at: 2 },
      { id: "m3", parentId: "m2", role: "bot", kind: "text", text: "{{sticker:s1}}", at: 3 },
      { id: "m4", parentId: "m3", role: "bot", kind: "text", text: "`{{sticker:s1}}`", at: 4 },
    ];
    renderWithStore(createElement(ChatView, { bot: { ...bot, messages: msgs, activeLeafId: "m4" } }), msgs);
    await settle();

    // Standalone frameless sticker bubbles exist outside text bubbles
    const s1Bubbles = container.querySelectorAll('[data-testid="sticker-bubble-s1"]');
    expect(s1Bubbles.length).toBe(2);
    expect(container.querySelector('[data-testid="sticker-bubble-s2"]')).not.toBeNull();
    // Unknown sticker ID does not render an empty frame after load
    expect(container.querySelector('[data-testid="sticker-bubble-missing_id"]')).toBeNull();
    // Sticker bubbles are NOT inside text bubbles (bg-card / bg-bubble-user)
    for (const el of s1Bubbles) {
      expect(el.closest("[data-chat-bubble]")).toBeNull();
    }
    // Pure sticker m3 renders zero text bubble chrome inside its bubble stack
    const stacks = [...container.querySelectorAll(".doro-bubble-stack")];
    expect(stacks).toHaveLength(3);
    expect(stacks[2]!.querySelectorAll("[data-chat-bubble]")).toHaveLength(0);
  });

  it("renders dual bubbles in RoomTextMessage and sends +1 sticker to group", async () => {
    const msg: Message = {
      id: "rm1",
      role: "bot",
      kind: "text",
      text: "hello team {{sticker:s1}}",
      at: 10,
      from: { botId: bot.id, name: bot.name, color: bot.color },
    };
    renderWithStore(
      createElement(RoomTextMessage, {
        groupId: room.id,
        threadId: room.threadId,
        dm: false,
        pinned: false,
        working: false,
        message: msg,
        members: [bot],
        emerging: false,
        eager: false,
        onReply: () => {},
        canReact: false,
        phone: false,
        locale: "en",
        localVoice: false,
      }),
    );
    await settle();

    const bubble = container.querySelector('[data-testid="sticker-bubble-s1"]');
    expect(bubble).not.toBeNull();
    expect(bubble!.closest("[data-chat-bubble]")).toBeNull();

    const plusOneBtn = container.querySelector<HTMLButtonElement>('[data-testid="sticker-quick-plusone-s1"]')!;
    flushSync(() => plusOneBtn.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "sendGroup",
        groupId: room.id,
        text: "{{sticker:s1}}",
        stickerId: "s1",
      }),
    );
  });

  it("steals a chat sticker into favorites via hover quick pill and shows toast", async () => {
    const onSend = vi.fn();
    renderWithStore(createElement(StickerBubble, { id: "s1", side: "bot", onSendSticker: onSend }));
    await settle();

    const stealPill = container.querySelector<HTMLButtonElement>('[data-testid="sticker-quick-steal-s1"]')!;
    flushSync(() => stealPill.click());
    await settle();

    expect(fixture.stealCalls).toEqual([{ stickerId: "s1" }]);
    expect(document.body.querySelector('[data-testid="sticker-toast"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sticker-quick-steal-s1"]')?.className).toContain("saved");
  });

  it("opens viewport-clamped context menu on 430ms long-press and opens lightbox", async () => {
    vi.useFakeTimers();
    renderWithStore(createElement(StickerBubble, { id: "s1", side: "bot", onSendSticker: vi.fn() }));

    const bubble = container.querySelector<HTMLElement>('[data-testid="sticker-bubble-s1"]')!;
    flushSync(() => {
      bubble.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 9999, clientY: 9999, button: 0 }));
    });
    flushSync(() => {
      vi.advanceTimersByTime(440);
    });

    const menu = document.body.querySelector<HTMLElement>('[data-testid="sticker-ctx-menu"]');
    expect(menu).not.toBeNull();
    expect(Number.parseFloat(menu!.style.left)).toBeLessThanOrEqual(window.innerWidth);
    expect(Number.parseFloat(menu!.style.top)).toBeLessThanOrEqual(window.innerHeight);

    const zoomBtn = menu!.querySelector<HTMLButtonElement>('[data-testid="sticker-ctx-zoom"]')!;
    flushSync(() => zoomBtn.click());

    const lightbox = document.body.querySelector('[data-testid="sticker-lightbox"]');
    expect(lightbox).not.toBeNull();
    expect(lightbox!.textContent).toContain("{{sticker:s1}}");
  });

  it("omits the sticker picker toggle button from the Composer toolbar on desktop and mobile", async () => {
    renderWithStore(createElement(Composer, { bot }));
    await settle();
    expect(container.querySelector('[data-testid="composer-sticker-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="sticker-picker-panel"]')).toBeNull();

    fixture.mobile = true;
    renderWithStore(createElement(Composer, { bot }));
    await settle();
    expect(container.querySelector('[data-testid="composer-sticker-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="sticker-picker-panel"]')).toBeNull();
  });

  it("filters by search, switches tabs, and triggers selection on desktop StickerPickerPanel", async () => {
    const onSelectSticker = vi.fn();
    const onClose = vi.fn();
    renderWithStore(
      createElement(StickerPickerPanel, {
        open: true,
        mobile: false,
        onClose,
        onSelectSticker,
        onOpenManage: vi.fn(),
      }),
    );
    await settle();

    const panel = container.querySelector('[data-testid="sticker-picker-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute("data-mobile")).toBeNull();

    const favTab = container.querySelector<HTMLButtonElement>('[data-testid="sticker-tab-favorites"]')!;
    flushSync(() => favTab.click());
    expect(container.querySelector('[data-testid="sticker-picker-item-s2"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sticker-picker-item-s1"]')).toBeNull();

    const search = container.querySelector<HTMLInputElement>('[data-testid="sticker-picker-search"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      setter.call(search, "happy");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const itemS1 = container.querySelector<HTMLButtonElement>('[data-testid="sticker-picker-item-s1"]')!;
    expect(itemS1).not.toBeNull();
    flushSync(() => itemS1.click());

    expect(onSelectSticker).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }));
  });

  it("renders bottom-docked panel on mobile (390px) and opens StickerManageDrawer", async () => {
    fixture.mobile = true;
    const onOpenManage = vi.fn();
    renderWithStore(
      createElement(StickerPickerPanel, {
        open: true,
        mobile: true,
        onClose: vi.fn(),
        onSelectSticker: vi.fn(),
        onOpenManage,
      }),
    );
    await settle();

    const panel = container.querySelector('[data-testid="sticker-picker-panel"]');
    expect(panel?.getAttribute("data-mobile")).toBe("true");

    flushSync(() => container.querySelector<HTMLButtonElement>('[data-testid="sticker-tab-manage"]')!.click());
    expect(onOpenManage).toHaveBeenCalledOnce();

    renderWithStore(createElement(StickerManageDrawer, { open: true, onClose: vi.fn() }));
    await settle();
    expect(document.body.querySelector('[data-testid="sticker-manage-drawer"]')).not.toBeNull();
  });

  it("shows keyword suggestion strip while typing and sends sticker + clears input on click", async () => {
    renderWithStore(createElement(Composer, { bot }));
    await settle();

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    flushSync(() => {
      setter.call(textarea, "happy");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const chip = container.querySelector<HTMLButtonElement>('[data-testid="sticker-suggest-chip-s1"]');
    expect(chip).not.toBeNull();
    flushSync(() => chip!.click());

    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        text: "{{sticker:s1}}",
        stickerId: "s1",
      }),
    );
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  });

  it.each(["untouched", "edited", "erased"])("isolates failed sticker retries with %s input", async (scenario) => {
    const key = `bot:${bot.id}:${bot.threadId}`;
    restoreComposerDraft(key, { text: "happy", attachments: [] });
    renderWithStore(createElement(Composer, { bot }));
    await settle();
    flushSync(() => container.querySelector<HTMLButtonElement>('[data-testid="sticker-suggest-chip-s1"]')!.click());
    const send = fixture.dispatch.mock.calls.find(([a]) => a.stickerId)?.[0];
    const input = container.querySelector("textarea")!;
    const edit = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (scenario !== "untouched") edit("new");
    if (scenario === "erased") edit("");
    flushSync(() => send.onError());
    expect(input.value).toBe(scenario === "edited" ? "new" : scenario === "erased" ? "" : "happy");
    expect(failedComposerSends(key)[0]).toMatchObject({ stickerId: "s1", sendId: send.sendId, threadId: bot.threadId });
    const retry = container.querySelector<HTMLButtonElement>(".text-danger button")!;
    flushSync(() => retry.click());
    expect(fixture.dispatch.mock.calls.at(-1)?.[0]).toMatchObject({ stickerId: "s1", sendId: send.sendId, threadId: bot.threadId });
  });

  it.each(["ready", "locked", "switched"])("checks paste upload destination when %s", async (scenario) => {
    renderWithStore(createElement(Composer, { bot }));
    await settle();

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "cat.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
        types: ["Files"],
        getData: () => "",
      },
    });
    flushSync(() => {
      textarea.dispatchEvent(pasteEvent);
    });

    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-testid="sticker-paste-confirm"]');
    expect(confirmBtn).not.toBeNull();
    flushSync(() => confirmBtn!.click());
    if (scenario !== "ready") {
      renderWithStore(createElement(Composer, { bot: scenario === "locked"
        ? { ...bot, awaitingThreadSnapshot: true } : { ...bot, threadId: "another" } }));
    }
    await vi.waitFor(() => expect(fixture.uploadCalls).toHaveLength(1));
    await settle();
    if (scenario !== "ready") {
      expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ stickerId: "s_uploaded" }));
      return;
    }

    expect(fixture.uploadCalls.length).toBe(1);
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        text: "{{sticker:s_uploaded}}",
        stickerId: "s_uploaded",
      }),
    );
  });

  it("formats {{sticker:...}} tags as localized label in sidebar conversation previews", () => {
    const bot = { id: "bot-1", name: "Bot" } as any;
    const pure = lastLine(bot, [{ id: "m1", kind: "text", role: "bot", text: "{{sticker:preset_v2_happy}}", at: 1 } as any], [], false);
    expect(pure).not.toContain("{{sticker:");
    expect(pure).toMatch(/^\[.+\]$/);
    const mixed = lastLine(bot, [{ id: "m2", kind: "text", role: "bot", text: "Hello {{sticker:preset_v2_happy}}", at: 2 } as any], [], false);
    expect(mixed).not.toContain("{{sticker:");
    expect(mixed).toContain("Hello");
  });

  it("paginates StickerLibraryModal (120 per page), uses thumbUrl with lazy decoding, and resets on pack switch", async () => {
    const pack1: StickerPack = { id: "big_1", name: "Big Pack 1", description: "", builtin: false, stickerCount: 145, createdAt: 1, updatedAt: 1 };
    const pack2: StickerPack = { id: "big_2", name: "Big Pack 2", description: "", builtin: false, stickerCount: 130, createdAt: 2, updatedAt: 2 };
    const makeBatch = (packId: string, count: number): StickerRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `${packId}_s${i}`,
        packId,
        filename: `s${i}.png`,
        mime: "image/png",
        ext: "png",
        bytes: 100,
        sha256: `sha_${packId}_${i}`,
        keywords: `kw_${i}`,
        url: `https://example.com/${packId}/full_${i}.png`,
        thumbUrl: i === 0 ? undefined : `https://example.com/${packId}/thumb_${i}.png`,
        favorite: false,
        useCount: 0,
        createdAt: i,
        updatedAt: i,
      }));
    fixture.packs = [pack1, pack2];
    fixture.stickers = [...makeBatch("big_1", 145), ...makeBatch("big_2", 130)];
    resetStickersStoreForTest();
    await loadStickers();

    renderWithStore(createElement(StickerLibraryModal, { open: true, onClose: vi.fn() }));
    await settle();

    const modal = document.body.querySelector('[data-testid="sticker-library-modal"]')!;
    expect(modal).not.toBeNull();
    const initialCards = modal.querySelectorAll('[data-testid^="sticker-card-"]');
    expect(initialCards.length).toBe(120);

    const imgs = Array.from(modal.querySelectorAll("img"));
    expect(imgs.length).toBe(120);
    // Falls back to url when thumbUrl is missing, uses thumbUrl when present
    expect(imgs[0]!.getAttribute("src")).toBe("https://example.com/big_1/full_0.png");
    expect(imgs[1]!.getAttribute("src")).toBe("https://example.com/big_1/thumb_1.png");
    expect(imgs.every((img) => img.getAttribute("loading") === "lazy" && img.getAttribute("decoding") === "async")).toBe(true);

    const loadMoreBtn = modal.querySelector<HTMLButtonElement>('[data-testid="sticker-library-load-more"]')!;
    expect(loadMoreBtn).not.toBeNull();
    flushSync(() => loadMoreBtn.click());
    expect(modal.querySelectorAll('[data-testid^="sticker-card-"]').length).toBe(145);
    expect(modal.querySelector('[data-testid="sticker-library-load-more"]')).toBeNull();

    // Switching packs resets visible count back to 120
    const pack2Btn = Array.from(modal.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Big Pack 2"))!;
    flushSync(() => pack2Btn.click());
    await settle();
    expect(modal.querySelectorAll('[data-testid^="sticker-card-"]').length).toBe(120);
    expect(modal.querySelector('[data-testid="sticker-library-load-more"]')).not.toBeNull();
  });

  it("paginates StickerManageDrawer (120 per page), adds lazy/async image attributes, and resets on pack switch", async () => {
    const pack1: StickerPack = { id: "drawer_1", name: "Drawer Pack 1", description: "", builtin: false, stickerCount: 135, createdAt: 1, updatedAt: 1 };
    const pack2: StickerPack = { id: "drawer_2", name: "Drawer Pack 2", description: "", builtin: false, stickerCount: 125, createdAt: 2, updatedAt: 2 };
    const makeBatch = (packId: string, count: number): StickerRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `${packId}_s${i}`,
        packId,
        filename: `s${i}.png`,
        mime: "image/png",
        ext: "png",
        bytes: 100,
        sha256: `sha_${packId}_${i}`,
        keywords: `kw_${i}`,
        url: `https://example.com/${packId}/full_${i}.png`,
        thumbUrl: `https://example.com/${packId}/thumb_${i}.png`,
        favorite: false,
        useCount: 0,
        createdAt: i,
        updatedAt: i,
      }));
    fixture.packs = [pack1, pack2];
    fixture.stickers = [...makeBatch("drawer_1", 135), ...makeBatch("drawer_2", 125)];
    resetStickersStoreForTest();
    await loadStickers();

    renderWithStore(createElement(StickerManageDrawer, { open: true, onClose: vi.fn() }));
    await settle();

    const drawer = document.body.querySelector('[data-testid="sticker-manage-drawer"]')!;
    expect(drawer).not.toBeNull();
    expect(drawer.querySelectorAll('[data-testid^="sticker-manage-item-"]').length).toBe(120);

    const imgs = Array.from(drawer.querySelectorAll("img.doro-sticker-manage-thumb"));
    expect(imgs.length).toBe(120);
    expect(imgs.every((img) =>
      img.getAttribute("src")?.includes("/thumb_")
      && img.getAttribute("loading") === "lazy"
      && img.getAttribute("decoding") === "async",
    )).toBe(true);

    const loadMoreBtn = drawer.querySelector<HTMLButtonElement>('[data-testid="sticker-manage-load-more"]')!;
    expect(loadMoreBtn).not.toBeNull();
    flushSync(() => loadMoreBtn.click());
    expect(drawer.querySelectorAll('[data-testid^="sticker-manage-item-"]').length).toBe(135);
    expect(drawer.querySelector('[data-testid="sticker-manage-load-more"]')).toBeNull();

    const pack2Pill = Array.from(drawer.querySelectorAll("button.doro-sticker-pack-pill"))
      .find((btn) => btn.textContent?.trim() === "Drawer Pack 2") as HTMLButtonElement;
    flushSync(() => pack2Pill.click());
    await settle();
    expect(drawer.querySelectorAll('[data-testid^="sticker-manage-item-"]').length).toBe(120);
    expect(drawer.querySelector('[data-testid="sticker-manage-load-more"]')).not.toBeNull();
  });
});
