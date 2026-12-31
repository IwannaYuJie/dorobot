// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount as mountChatHeadExtension } from "../../extensions/chat-head/index.ts";
import { setLocale } from "@/lib/i18n";
import { ChatHeadPill } from "@/components/ChatHeadPill";
import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import type { UiExtensionManifest } from "../../shared/plugin-api/ui";
import { createUiCatalogStore } from "./catalog";
import { createChatHeadBridge, projectChatHeadSnapshot } from "./chat-head";
import { UiCatalogProvider } from "./slots";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mountReact(node: ReturnType<typeof createElement>) {
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  flushSync(() => root!.render(node));
}

async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
}

function makeBot(over: Partial<Bot> = {}): Bot {
  return {
    id: "bot-head",
    threadId: "t-main",
    mainThreadId: "t-main",
    name: "Atlas",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    busy: false,
    modelSelection: { instanceId: "fake", model: "m1" },
    messages: [],
    tasks: [{ threadId: "t-main", title: "Main", createdAt: 1 }],
    ...over,
  } as unknown as Bot;
}

const chatHeadManifest: UiExtensionManifest = {
  id: "chat-head",
  version: "1.0.0",
  hostApi: { min: 1, max: 1 },
  kind: "ui",
  slot: "chat-head",
  entry: "/assets/extensions/chat-head/1.0.0/index.js",
  styles: [],
};

function makeCatalogLoader() {
  const fetchImpl = (async () =>
    new Response("export function mount(){}", {
      status: 200,
      headers: { "content-type": "text/javascript" },
    })) as typeof fetch;
  const importModule = async () => ({ mount: mountChatHeadExtension });
  return { fetchImpl, importModule };
}

function renderPillWithExtension(bot: Bot, avatarState: "idle" | "working" = "idle") {
  const store = createUiCatalogStore([chatHeadManifest]);
  const storeValue = {
    state: { ...initialState, bots: [bot], selectedId: bot.id } as AppState,
    dispatch: vi.fn(),
    flushBotPatches: vi.fn(),
    refreshInstances: vi.fn(),
    refreshModels: vi.fn(),
  };
  mountReact(
    createElement(
      StoreContext.Provider,
      { value: storeValue as never },
      createElement(
        UiCatalogProvider,
        { store, autoLoad: false, loader: makeCatalogLoader() },
        createElement(ChatHeadPill, {
          bot,
          avatar: { state: avatarState, motion: "none", motionKey: 0, animated: false },
          privacy: null,
          onToggle: vi.fn(),
        }),
      ),
    ),
  );
}

beforeEach(() => {
  setLocale("en");
});

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe("chat-head extension avatar parity with Avatar.tsx", () => {
  it("renders status avatars, crop radius, zoom/focus positioning, and two-step image error fallback to mascot in host-mounted ChatHeadPill", async () => {
    const bot = makeBot({
      avatarCrop: "rounded",
      avatarUrl: "/api/attachments/primary-avatar.png",
      statusAvatars: {
        idle: "/api/attachments/idle-avatar.png",
        working: "/api/attachments/working-avatar.png",
      },
      avatarZoom: 1.8,
      avatarFocusX: 0.25,
      avatarFocusY: 0.75,
    });

    renderPillWithExtension(bot, "working");
    await flush();

    const extPill = container!.querySelector<HTMLElement>('[data-chathead-extension="chat-head"]');
    expect(extPill).not.toBeNull();

    const pictureWrap = extPill!.querySelector<HTMLElement>('[data-avatar="picture"][data-avatar-kind="bot"]');
    expect(pictureWrap).not.toBeNull();
    expect(pictureWrap!.getAttribute("data-status-avatar")).toBe("working");
    expect(pictureWrap!.style.borderRadius).toBe("22%");

    const workingImg = pictureWrap!.querySelector<HTMLImageElement>("img");
    expect(workingImg).not.toBeNull();
    expect(workingImg!.getAttribute("src")).toBe("/api/attachments/working-avatar.png");
    expect(workingImg!.style.objectPosition).toBe("25% 75%");
    expect(workingImg!.style.transform).toBe("scale(1.8)");
    expect(workingImg!.style.transformOrigin).toBe("25% 75%");

    // Step 1 error fallback: broken status avatar falls back to primary avatarUrl before mascot.
    flushSync(() => {
      workingImg!.dispatchEvent(new Event("error"));
    });
    const primaryImg = extPill!.querySelector<HTMLImageElement>('[data-avatar="picture"] img');
    expect(primaryImg).not.toBeNull();
    expect(primaryImg!.getAttribute("src")).toBe("/api/attachments/primary-avatar.png");

    // Step 2 error fallback: broken primary avatarUrl falls back to mascot (not plain initials text).
    flushSync(() => {
      primaryImg!.dispatchEvent(new Event("error"));
    });
    expect(extPill!.querySelector('[data-avatar="picture"]')).toBeNull();
    const mascot = extPill!.querySelector<HTMLElement>('[data-avatar="mascot"][data-avatar-kind="bot"]');
    expect(mascot).not.toBeNull();
    expect(mascot!.querySelector("svg")).not.toBeNull();
  });

  it("renders mascot instead of initials or flat image when avatarCrop is mascot", async () => {
    const bot = makeBot({
      avatarCrop: "mascot",
      avatarUrl: "/api/attachments/primary-avatar.png",
      statusAvatars: { idle: "/api/attachments/idle-avatar.png" },
    });

    const snap = projectChatHeadSnapshot({
      bot,
      avatarState: "idle",
      privacy: null,
      open: false,
      pendingQueued: {},
    });
    expect(snap.avatar.mode).toBe("mascot");
    expect(snap.avatar.url).toBeNull();
    expect(snap.avatar.crop).toBe("mascot");

    renderPillWithExtension(bot, "idle");
    await flush();

    const extPill = container!.querySelector<HTMLElement>('[data-chathead-extension="chat-head"]');
    expect(extPill).not.toBeNull();
    expect(extPill!.querySelector('[data-avatar="picture"]')).toBeNull();
    const mascot = extPill!.querySelector<HTMLElement>('[data-avatar="mascot"][data-avatar-kind="bot"]');
    expect(mascot).not.toBeNull();
    expect(mascot!.querySelector("svg")).not.toBeNull();
  });

  it("preserves status avatar, crop/zoom/focus, and two-step onError fallback in standalone extension mode without mountAvatar", () => {
    const bot = makeBot({
      avatarCrop: "square",
      avatarUrl: "/api/attachments/primary-face.webp",
      statusAvatars: {
        working: "/api/attachments/working-face.webp",
      },
      avatarZoom: 2.2,
      avatarFocusX: 0.8,
      avatarFocusY: 0.2,
    });
    const snap = projectChatHeadSnapshot({
      bot,
      avatarState: "working",
      privacy: null,
      open: false,
      pendingQueued: {},
    });
    expect(snap.avatar).toMatchObject({
      mode: "image",
      url: "/api/attachments/working-face.webp",
      fallbackUrl: "/api/attachments/primary-face.webp",
      statusKey: "working",
      crop: "square",
      radius: "0",
      zoom: 2.2,
      focusX: 0.8,
      focusY: 0.2,
    });

    const host = document.createElement("div");
    document.body.append(host);
    const bridge = createChatHeadBridge(snap, vi.fn());
    const dispose = mountChatHeadExtension(host, bridge.api);

    try {
      const wrap = host.querySelector<HTMLElement>('[data-avatar="picture"][data-avatar-kind="bot"]');
      expect(wrap).not.toBeNull();
      expect(wrap!.getAttribute("data-status-avatar")).toBe("working");
      expect(["0", "0px"]).toContain(wrap!.style.borderRadius);

      const firstImg = wrap!.querySelector<HTMLImageElement>("img")!;
      expect(firstImg.getAttribute("src")).toBe("/api/attachments/working-face.webp");
      expect(firstImg.style.objectPosition).toBe("80% 20%");
      expect(firstImg.style.transform).toBe("scale(2.2)");
      expect(firstImg.style.transformOrigin).toBe("80% 20%");

      firstImg.dispatchEvent(new Event("error"));
      const fallbackImg = host.querySelector<HTMLImageElement>('[data-avatar="picture"] img')!;
      expect(fallbackImg.getAttribute("src")).toBe("/api/attachments/primary-face.webp");

      fallbackImg.dispatchEvent(new Event("error"));
      expect(host.querySelector('[data-avatar="picture"]')).toBeNull();
      const mascot = host.querySelector<HTMLElement>('[data-avatar="mascot"][data-avatar-kind="bot"]');
      expect(mascot).not.toBeNull();
      expect(mascot!.querySelector("svg")).not.toBeNull();
    } finally {
      dispose();
      host.remove();
    }
  });
});
