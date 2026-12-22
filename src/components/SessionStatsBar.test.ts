// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatsSnapshot } from "../../shared/session-stats";
import { loadLocale, setLocale } from "@/lib/i18n";
import { PHONE_LAYOUT } from "@/lib/use-media-query";
import { en, localeChoices } from "@/locales";
import {
  clearSessionStatsStoreForTest,
  formatCompactTokens,
  formatDurationMs,
  formatTps,
  handleSessionStatsFrame,
  setSessionStatsClockForTest,
} from "@/state/session-stats";
import type { Action, AppState, Bot, Message } from "@/state/store";
import { StoreContext, type StoreValue } from "@/state/store-context";
import { SessionStatsBar } from "./SessionStatsBar";

function makeSnapshot(overrides: Partial<SessionStatsSnapshot> = {}): SessionStatsSnapshot {
  return {
    threadId: "thread-demo",
    botId: "bot-1",
    groupId: null,
    model: "gpt-6.1-sol",
    busy: false,
    activeTurnId: null,
    activeStepStartedAt: null,
    activeFirstTokenAt: null,
    updatedAt: 1000,
    timing: {
      turns: 1,
      steps: 22,
      modelDurationMs: 508_000, // 8分28秒
      toolDurationMs: 43_200,   // 43.2秒
      generationDurationMs: 120_000,
      avgTtftMs: 18_300,        // 18.3秒
      lastTtftMs: 1_400,        // 1.4秒
      ttftSamples: 22,
      outputTps: 110,
      ...overrides.timing,
    },
    tokens: {
      totalTokens: 1_225_676,
      totalInputTokens: 1_212_000,
      uncachedInputTokens: 133_320,
      cachedReadTokens: 1_078_680,
      outputTokens: 13_676,
      reasoningTokens: 0,
      cacheHitPercent: 89,
      ...overrides.tokens,
    },
    context: {
      usedTokens: 110_000,
      windowTokens: 262_144,
      usedPercent: 42,
      systemPromptTokens: 1_400,
      toolDefinitionTokens: 7_400,
      messageTokens: 84_600,
      exactWindowUsage: true,
      ...overrides.context,
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

const renderBar = (props: Parameters<typeof SessionStatsBar>[0]) =>
  flushSync(() => root.render(createElement(SessionStatsBar, props)));

const capsule = (id: "timing" | "tokens" | "context") =>
  container.querySelector<HTMLButtonElement>(`[data-stats-capsule="${id}"]`);

const popover = () =>
  container.querySelector<HTMLElement>("[data-stats-popover]");

const click = (el: Element | null) => {
  if (!el) throw new Error("Expected element to click");
  flushSync(() => (el as HTMLElement).click());
};

beforeEach(async () => {
  clearSessionStatsStoreForTest();
  setSessionStatsClockForTest(null);
  await loadLocale("zh");
  setLocale("zh");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 404 })));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  clearSessionStatsStoreForTest();
  setSessionStatsClockForTest(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLocale("en");
});

describe("SessionStatsBar formatting helpers", () => {
  it("formats compact tokens matching spec examples", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(850)).toBe("850");
    expect(formatCompactTokens(1_400)).toBe("1.4K");
    expect(formatCompactTokens(7_400)).toBe("7.4K");
    expect(formatCompactTokens(84_600)).toBe("84.6K");
    expect(formatCompactTokens(110_000)).toBe("110K");
    expect(formatCompactTokens(262_144)).toBe("262K");
    expect(formatCompactTokens(1_000_000)).toBe("1M");
    expect(formatCompactTokens(1_225_676)).toBe("1.2M");
  });

  it("formats durations and TPS cleanly", () => {
    expect(formatDurationMs(null)).toBe("--");
    expect(formatDurationMs(0)).toBe("0秒");
    expect(formatDurationMs(800)).toBe("0.8秒");
    expect(formatDurationMs(18_300)).toBe("18.3秒");
    expect(formatDurationMs(43_200)).toBe("43.2秒");
    expect(formatDurationMs(508_000)).toBe("8分28秒");
    expect(formatDurationMs(4_320_000)).toBe("1小时12分");

    expect(formatTps(null)).toBe("-- tok/s");
    expect(formatTps(0)).toBe("-- tok/s");
    expect(formatTps(38.5)).toBe("38.5 tok/s");
    expect(formatTps(110.4)).toBe("110 tok/s");
  });
});

describe("SessionStatsBar UI & popovers", () => {
  it("renders default empty stats before any output", () => {
    renderBar({ threadId: "empty-thread", botId: "bot-1" });
    expect(capsule("timing")?.textContent).toBe("0 轮 0 步 · -- tok/s");
    expect(capsule("tokens")?.textContent).toBe("0 tok · 缓存命中 --");
    expect(capsule("context")?.textContent).toBe("0%");
    expect(popover()).toBeNull();
  });

  it("fetches initial snapshot from /api/threads/:threadId/stats and renders all 3 capsules", async () => {
    const snap = makeSnapshot({ threadId: "t-fetch" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(snap), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    renderBar({ threadId: "t-fetch", botId: "bot-1" });
    await vi.waitFor(() => {
      expect(capsule("context")?.textContent).toBe("42%");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/t-fetch/stats?botId=bot-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(capsule("timing")?.textContent).toContain("1 轮 22 步");
    expect(capsule("timing")?.textContent).toContain("首字 1.4秒");
    expect(capsule("timing")?.textContent).toContain("110 tok/s");
    expect(capsule("timing")?.querySelector(".hidden")).toBeNull();
    expect(capsule("timing")?.textContent).toBe("1 轮 22 步 · 首字 1.4秒 · 110 tok/s");
    expect(capsule("tokens")?.textContent).toBe("1.2M tok · 缓存命中 89%");

    const bar = container.querySelector<HTMLElement>("[data-session-stats-bar]");
    expect(bar?.className).toContain("flex-nowrap");
    expect(bar?.className).toContain("justify-center");
    expect(bar?.className).toContain("gap-x-2");
    expect(bar?.className).not.toContain("flex-wrap");
    expect(bar?.className).not.toContain("justify-end");
    expect(bar?.className).not.toContain("gap-y-1");

    expect(capsule("timing")?.parentElement?.className).toContain("min-w-0");
    expect(capsule("timing")?.parentElement?.className).toContain("shrink");
    expect(capsule("timing")?.className).toContain("min-w-0");
    expect(capsule("timing")?.className).toContain("shrink");
    expect(capsule("timing")?.querySelector("span")?.className).toContain("truncate");

    expect(capsule("tokens")?.parentElement?.className).toContain("min-w-0");
    expect(capsule("tokens")?.parentElement?.className).toContain("shrink");
    expect(capsule("tokens")?.className).toContain("min-w-0");
    expect(capsule("tokens")?.className).toContain("shrink");
    expect(capsule("tokens")?.querySelector("span")?.className).toContain("truncate");

    expect(capsule("context")?.parentElement?.className).toContain("shrink-0");
    expect(capsule("context")?.className).toContain("shrink-0");
  });

  it("passes groupId when rendering inside a group room", async () => {
    const snap = makeSnapshot({ threadId: "room-thread", botId: null, groupId: "room-1" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(snap), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    renderBar({ threadId: "room-thread", groupId: "room-1" });
    await vi.waitFor(() => {
      expect(capsule("context")?.textContent).toBe("42%");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/room-thread/stats?groupId=room-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("opens, switches, and dismisses the 3 popovers cleanly", () => {
    const snap = makeSnapshot({
      threadId: "t-pop",
      tokens: {
        totalTokens: 1_225_676,
        totalInputTokens: 1_212_000,
        uncachedInputTokens: 133_320,
        cachedReadTokens: 1_078_680,
        outputTokens: 13_676,
        reasoningTokens: 420,
        cacheHitPercent: 89,
      },
    });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "t-pop", stats: snap });
    renderBar({ threadId: "t-pop", botId: "bot-1" });

    // 1. Open Timing popover
    click(capsule("timing"));
    expect(capsule("timing")?.getAttribute("aria-expanded")).toBe("true");
    expect(popover()?.textContent).toContain("会话统计");
    expect(popover()?.textContent).toContain("模型用时");
    expect(popover()?.textContent).toContain("8分28秒");
    expect(popover()?.textContent).toContain("工具调用用时");
    expect(popover()?.textContent).toContain("43.2秒");
    expect(popover()?.textContent).toContain("首 token 平均 (TTFT)");
    expect(popover()?.textContent).toContain("18.3秒");
    expect(popover()?.textContent).toContain("最近首字耗时");
    expect(popover()?.textContent).toContain("1.4秒");
    expect(popover()?.textContent).toContain("输出速度 (TPS)");
    expect(popover()?.textContent).toContain("110 tok/s");

    // 2. Switch directly to Token popover
    click(capsule("tokens"));
    expect(capsule("timing")?.getAttribute("aria-expanded")).toBe("false");
    expect(capsule("tokens")?.getAttribute("aria-expanded")).toBe("true");
    expect(popover()?.textContent).toContain("Token 用量");
    expect(popover()?.textContent).toContain("1,225,676 tok");
    expect(popover()?.textContent).toContain("缓存命中");
    expect(popover()?.textContent).toContain("89%");
    expect(popover()?.textContent).toContain("未缓存输入");
    expect(popover()?.textContent).toContain("133,320 tok");
    expect(popover()?.textContent).toContain("缓存读取");
    expect(popover()?.textContent).toContain("1,078,680 tok");
    expect(popover()?.textContent).toContain("输出");
    expect(popover()?.textContent).toContain("13,676 tok");
    expect(popover()?.textContent).toContain("思考输出");
    expect(popover()?.textContent).toContain("420 tok");

    // 3. Switch directly to Context popover
    click(capsule("context"));
    expect(capsule("tokens")?.getAttribute("aria-expanded")).toBe("false");
    expect(capsule("context")?.getAttribute("aria-expanded")).toBe("true");
    expect(popover()?.textContent).toContain("上下文已用");
    expect(popover()?.textContent).toContain("42%");
    expect(popover()?.textContent).toContain("~110K / 262K");
    expect(popover()?.textContent).toContain("系统提示词");
    expect(popover()?.textContent).toContain("~1.4K");
    expect(popover()?.textContent).toContain("工具定义");
    expect(popover()?.textContent).toContain("~7.4K");
    expect(popover()?.textContent).toContain("对话消息");
    expect(popover()?.textContent).toContain("~84.6K");

    // 4. Click same capsule closes
    click(capsule("context"));
    expect(popover()).toBeNull();

    // 5. Escape key closes
    click(capsule("timing"));
    expect(popover()).not.toBeNull();
    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(popover()).toBeNull();

    // 6. Outside pointerdown closes
    click(capsule("tokens"));
    expect(popover()).not.toBeNull();
    flushSync(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(popover()).toBeNull();
  });

  it("colors context ring amber at >=80% and red at >=92%", () => {
    handleSessionStatsFrame({
      kind: "thread.stats.updated",
      threadId: "t-warn",
      stats: makeSnapshot({
        threadId: "t-warn",
        context: {
          usedTokens: 82_000,
          windowTokens: 100_000,
          usedPercent: 82,
          systemPromptTokens: 2_000,
          toolDefinitionTokens: 5_000,
          messageTokens: 75_000,
          exactWindowUsage: true,
        },
      }),
    });
    renderBar({ threadId: "t-warn" });
    expect(capsule("context")?.querySelector("svg")?.getAttribute("class")).toContain("text-warning");

    flushSync(() => {
      handleSessionStatsFrame({
        kind: "thread.stats.updated",
        threadId: "t-warn",
        stats: makeSnapshot({
          threadId: "t-warn",
          context: {
            usedTokens: 95_000,
            windowTokens: 100_000,
            usedPercent: 95,
            systemPromptTokens: 2_000,
            toolDefinitionTokens: 5_000,
            messageTokens: 88_000,
            exactWindowUsage: true,
          },
        }),
      });
    });
    expect(capsule("context")?.querySelector("svg")?.getAttribute("class")).toContain("text-danger");
  });


});


describe("SessionStatsBar mobile PHONE_LAYOUT mode", () => {
  const stubPhoneViewport = (width = 375) => {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_LAYOUT,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
  };

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
  });

  it("renders centered single-row compact capsules and omits TTFT/redundant labels", () => {
    stubPhoneViewport(390);
    handleSessionStatsFrame({
      kind: "thread.stats.updated",
      threadId: "t-mobile",
      stats: makeSnapshot({
        threadId: "t-mobile",
        timing: {
          turns: 10,
          steps: 121,
          modelDurationMs: 120_000,
          toolDurationMs: 12_000,
          generationDurationMs: 60_000,
          avgTtftMs: 1_400,
          lastTtftMs: 1_400,
          ttftSamples: 10,
          outputTps: 54,
        },
        tokens: {
          totalTokens: 8_500_000,
          totalInputTokens: 8_400_000,
          uncachedInputTokens: 924_000,
          cachedReadTokens: 7_476_000,
          outputTokens: 100_000,
          reasoningTokens: 0,
          cacheHitPercent: 89,
        },
        context: {
          usedTokens: 5_242,
          windowTokens: 262_144,
          usedPercent: 2,
          systemPromptTokens: 1_400,
          toolDefinitionTokens: 2_000,
          messageTokens: 1_842,
          exactWindowUsage: true,
        },
      }),
    });

    renderBar({ threadId: "t-mobile", botId: "bot-1" });

    const bar = container.querySelector<HTMLElement>("[data-session-stats-bar]");
    expect(bar?.className).toContain("flex-nowrap");
    expect(bar?.className).toContain("justify-center");
    expect(bar?.className).toContain("overflow-visible");
    expect(bar?.className).not.toContain("flex-wrap");
    expect(bar?.className).not.toContain("justify-end");

    expect(capsule("timing")?.textContent).toBe("10轮121步 · 54 tok/s");
    expect(capsule("timing")?.textContent).not.toContain("首字");
    expect(capsule("tokens")?.textContent).toBe("8.5M · 缓存 89%");
    expect(capsule("tokens")?.textContent).not.toContain("命中");
    expect(capsule("tokens")?.textContent).not.toContain("tok ·");
    expect(capsule("context")?.textContent).toBe("2%");

    // Capsule 1 & 2 allow shrinking + ellipsis truncation; Capsule 3 never shrinks
    expect(capsule("timing")?.parentElement?.className).toContain("min-w-0");
    expect(capsule("timing")?.parentElement?.className).toContain("shrink");
    expect(capsule("timing")?.querySelector("span")?.className).toContain("truncate");
    expect(capsule("tokens")?.parentElement?.className).toContain("min-w-0");
    expect(capsule("tokens")?.parentElement?.className).toContain("shrink");
    expect(capsule("tokens")?.querySelector("span")?.className).toContain("truncate");
    expect(capsule("context")?.parentElement?.className).toContain("shrink-0");
    expect(capsule("context")?.className).toContain("shrink-0");
  });

  it("handles extreme long numbers cleanly in compact mode", () => {
    stubPhoneViewport(360);
    handleSessionStatsFrame({
      kind: "thread.stats.updated",
      threadId: "t-extreme",
      stats: makeSnapshot({
        threadId: "t-extreme",
        timing: {
          turns: 99,
          steps: 999,
          modelDurationMs: 900_000,
          toolDurationMs: 40_000,
          generationDurationMs: 300_000,
          avgTtftMs: 2_100,
          lastTtftMs: 1_900,
          ttftSamples: 99,
          outputTps: 210,
        },
        tokens: {
          totalTokens: 99_900_000,
          totalInputTokens: 99_000_000,
          uncachedInputTokens: 1_980_000,
          cachedReadTokens: 97_020_000,
          outputTokens: 900_000,
          reasoningTokens: 0,
          cacheHitPercent: 98,
        },
        context: {
          usedTokens: 262_144,
          windowTokens: 262_144,
          usedPercent: 100,
          systemPromptTokens: 2_000,
          toolDefinitionTokens: 10_000,
          messageTokens: 250_144,
          exactWindowUsage: true,
        },
      }),
    });

    renderBar({ threadId: "t-extreme", botId: "bot-1" });
    expect(capsule("timing")?.textContent).toBe("99轮999步 · 210 tok/s");
    expect(capsule("tokens")?.textContent).toBe("99.9M · 缓存 98%");
    expect(capsule("context")?.textContent).toBe("100%");
  });

  it("decouples animation from ClampedPopover positioning shell and clamps all 3 popovers inside [12, 363] at 375px", () => {
    stubPhoneViewport(375);
    handleSessionStatsFrame({
      kind: "thread.stats.updated",
      threadId: "t-clamp",
      stats: makeSnapshot({ threadId: "t-clamp" }),
    });
    renderBar({ threadId: "t-clamp", botId: "bot-1" });

    // Simulate realistic mobile positions for left/center/right capsules before clamping
    const protoRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.className.includes("left-0")) {
        return { left: 4, right: 268, top: 400, bottom: 600, width: 264, height: 200, x: 4, y: 400, toJSON() {} } as DOMRect;
      }
      if (this.className.includes("left-1/2")) {
        return { left: 120, right: 384, top: 400, bottom: 600, width: 264, height: 200, x: 120, y: 400, toJSON() {} } as DOMRect;
      }
      if (this.className.includes("right-0")) {
        return { left: 103, right: 367, top: 400, bottom: 600, width: 264, height: 200, x: 103, y: 400, toJSON() {} } as DOMRect;
      }
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    });

    try {
      // 1. Left-aligned timing popover (raw left=4 -> shifts +8px to [12, 276])
      click(capsule("timing"));
      let dialog = popover();
      let shell = dialog?.parentElement;
      expect(dialog?.className).toContain("animate-pop-in");
      expect(dialog?.className).toContain("max-w-[calc(100vw-24px)]");
      expect(shell?.className).not.toContain("animate-pop-in");
      expect(shell?.style.transform).toBe("translateX(8px)");

      // 2. Center-aligned tokens popover (raw right=384 > 363 -> shifts -21px)
      click(capsule("tokens"));
      dialog = popover();
      shell = dialog?.parentElement;
      expect(dialog?.className).toContain("animate-pop-in");
      expect(shell?.className).not.toContain("animate-pop-in");
      expect(shell?.style.transform).toBe("translateX(calc(-50% + -21px))");

      // 3. Right-aligned context popover (raw right=367 > 363 -> shifts -4px)
      click(capsule("context"));
      dialog = popover();
      shell = dialog?.parentElement;
      expect(dialog?.className).toContain("animate-pop-in");
      expect(shell?.className).not.toContain("animate-pop-in");
      expect(shell?.style.transform).toBe("translateX(-4px)");
    } finally {
      protoRect.mockRestore();
    }
  });
});

describe("SessionStatsBar hideTurnsSteps (single-window main thread)", () => {
  it("hides turns/steps without stray separator on desktop with TTFT and preserves timing popover", () => {
    const snap = makeSnapshot({ threadId: "t-sw-desktop" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "t-sw-desktop", stats: snap });

    renderBar({ threadId: "t-sw-desktop", botId: "chief", hideTurnsSteps: true });
    expect(capsule("timing")?.textContent).toBe("首字 1.4秒 · 110 tok/s");
    expect(capsule("timing")?.textContent).not.toContain("轮");
    expect(capsule("timing")?.textContent).not.toContain("步");
    expect(capsule("tokens")?.textContent).toBe("1.2M tok · 缓存命中 89%");
    expect(capsule("context")?.textContent).toBe("42%");

    click(capsule("timing"));
    expect(capsule("timing")?.getAttribute("aria-expanded")).toBe("true");
    expect(popover()?.textContent).toContain("会话统计");
    expect(popover()?.textContent).toContain("110 tok/s");
  });

  it("hides turns/steps cleanly on desktop when TTFT is absent", () => {
    renderBar({ threadId: "t-sw-empty", botId: "chief", hideTurnsSteps: true });
    expect(capsule("timing")?.textContent).toBe("-- tok/s");
    expect(capsule("timing")?.textContent?.startsWith("·")).toBe(false);
  });

  it("hides compact turns/steps cleanly on mobile PHONE_LAYOUT without leading dot", () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_LAYOUT,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    try {
      const snap = makeSnapshot({ threadId: "t-sw-mobile" });
      handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "t-sw-mobile", stats: snap });

      renderBar({ threadId: "t-sw-mobile", botId: "chief", hideTurnsSteps: true });
      expect(capsule("timing")?.textContent).toBe("110 tok/s");
      expect(capsule("tokens")?.textContent).toBe("1.2M · 缓存 89%");
      expect(capsule("context")?.textContent).toBe("42%");

      // Normal chats keep turns/steps intact on mobile
      renderBar({ threadId: "t-sw-mobile", botId: "normal", hideTurnsSteps: false });
      expect(capsule("timing")?.textContent).toBe("1轮22步 · 110 tok/s");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
    }
  });
});

describe("SessionStatsBar 16-locale coverage", () => {
  it("provides all sessionStats.* translation keys in all 16 locales", async () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("sessionStats."));
    expect(keys.length).toBeGreaterThanOrEqual(24);

    for (const choice of localeChoices) {
      const pack = choice.code === "en" ? en : await loadLocale(choice.code).then(async () => {
        const mod = await import(`../locales/${choice.code}.json`);
        return mod.default as Record<string, string>;
      });
      for (const key of keys) {
        const value = (pack as Record<string, unknown>)[key];
        expect(typeof value, `${choice.code}.${key}`).toBe("string");
        expect(String(value).trim().length, `${choice.code}.${key} non-empty`).toBeGreaterThan(0);
      }
      expect((pack as Record<string, string>)["sessionStats.turnsStepsCompact"]).toContain("{turns}");
      expect((pack as Record<string, string>)["sessionStats.turnsStepsCompact"]).toContain("{steps}");
      expect((pack as Record<string, string>)["sessionStats.cacheHitCompact"]).toContain("{rate}");
    }
  });
});

describe("SessionStatsBar recent scope & baseline reset", () => {
  it("renders recent scope badge, lifetime reference row, and handles baseline reset click flow", async () => {
    const initial = makeSnapshot({
      threadId: "t-reset-ui",
      tokens: {
        totalTokens: 120_000,
        totalInputTokens: 110_000,
        uncachedInputTokens: 11_000,
        cachedReadTokens: 99_000,
        outputTokens: 10_000,
        reasoningTokens: 0,
        cacheHitPercent: 90,
        scope: {
          reason: "rolling",
          windowTurns: 20,
          includedTurns: 20,
          resetAt: null,
          freshStartAt: null,
        },
        lifetime: {
          totalTokens: 9_600_000,
          totalInputTokens: 9_000_000,
          uncachedInputTokens: 1_440_000,
          cachedReadTokens: 7_560_000,
          outputTokens: 600_000,
          reasoningTokens: 0,
          cacheHitPercent: 84,
        },
      },
    });
    const resetSnap = makeSnapshot({
      threadId: "t-reset-ui",
      tokens: {
        totalTokens: 0,
        totalInputTokens: 0,
        uncachedInputTokens: 0,
        cachedReadTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheHitPercent: null,
        scope: {
          reason: "reset",
          windowTurns: 20,
          includedTurns: 0,
          resetAt: 1_700_000_000_000,
          freshStartAt: null,
        },
        lifetime: initial.tokens.lifetime,
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/stats/reset") && init?.method === "POST") {
        return new Response(JSON.stringify(resetSnap), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(initial), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "t-reset-ui", stats: initial });
    renderBar({ threadId: "t-reset-ui", botId: "chief", hideTurnsSteps: true });

    expect(capsule("tokens")?.textContent).toBe("120K tok · 缓存命中 90%");
    click(capsule("tokens"));
    expect(popover()?.querySelector("[data-stats-token-scope]")?.textContent).toBe("近 20 轮");
    expect(popover()?.querySelector("[data-stats-lifetime-row]")?.textContent).toContain("历史累计");
    expect(popover()?.querySelector("[data-stats-lifetime-row]")?.textContent).toContain("9.6M tok · 84%");

    const resetBtn = popover()?.querySelector<HTMLButtonElement>("[data-stats-reset-baseline]");
    expect(resetBtn).not.toBeNull();
    expect(resetBtn?.textContent).toContain("重置统计基线");
    expect(resetBtn?.disabled).toBe(false);

    click(resetBtn ?? null);
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/threads/t-reset-ui/stats/reset"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(capsule("tokens")?.textContent).toBe("0 tok · 缓存命中 --");
    expect(popover()?.querySelector("[data-stats-token-scope]")?.textContent).toBe("已重置 · 等待新轮次");
    expect(popover()?.querySelector("[data-stats-lifetime-row]")?.textContent).toContain("9.6M tok · 84%");
    expect(popover()?.querySelector("[data-stats-reset-baseline]")?.textContent).toContain("已重置基线");
  });

  it("shows topic scope copy and handles reset failure gracefully on mobile layout", async () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_LAYOUT,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ error: "server error" }), { status: 500 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }));
    try {
      const topicSnap = makeSnapshot({
        threadId: "t-topic-mobile",
        tokens: {
          totalTokens: 50_000,
          totalInputTokens: 45_000,
          uncachedInputTokens: 4_500,
          cachedReadTokens: 40_500,
          outputTokens: 5_000,
          reasoningTokens: 0,
          cacheHitPercent: 90,
          scope: {
            reason: "topic",
            windowTurns: 20,
            includedTurns: 4,
            resetAt: null,
            freshStartAt: 1_700_000_000_000,
          },
        },
      });
      handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "t-topic-mobile", stats: topicSnap });
      renderBar({ threadId: "t-topic-mobile", botId: "chief", hideTurnsSteps: true });

      expect(capsule("tokens")?.textContent).toBe("50K · 缓存 90%");
      click(capsule("tokens"));
      expect(popover()?.className).toContain("max-w-[calc(100vw-24px)]");
      expect(popover()?.querySelector("[data-stats-token-scope]")?.textContent).toBe("当前话题 · 4 轮");

      click(popover()?.querySelector("[data-stats-reset-baseline]") ?? null);
      await new Promise((r) => setTimeout(r, 0));
      flushSync(() => {});
      expect(popover()?.querySelector("[data-stats-reset-baseline]")?.textContent).toContain("重置失败");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
    }
  });
});

describe("SessionStatsBar manual compact entry & states", () => {
  function makeStoreValue(options: {
    bots?: Bot[];
    forkPanel?: AppState["forkPanel"];
    dispatch?: ReturnType<typeof vi.fn<(action: Action) => void>>;
  } = {}): { value: StoreValue; dispatch: ReturnType<typeof vi.fn<(action: Action) => void>> } {
    const dispatch = options.dispatch ?? vi.fn<(action: Action) => void>();
    const state = {
      bots: options.bots ?? [],
      groups: [],
      forkPanel: options.forkPanel ?? null,
    } as unknown as AppState;
    const value: StoreValue = {
      state,
      dispatch,
      flushBotPatches: vi.fn(async () => null),
      refreshInstances: vi.fn(async () => {}),
      refreshModels: vi.fn(async () => {}),
    };
    return { value, dispatch };
  }

  function makeMsg(id: string, role: Message["role"], kind: Message["kind"], compaction?: Message["compaction"]): Message {
    return {
      id,
      role,
      kind,
      text: kind === "text" ? id : "",
      at: 1000,
      ...(compaction ? { compaction } : {}),
    } as Message;
  }

  function makeBot(overrides: Partial<Bot> = {}): Bot {
    return {
      id: "bot-1",
      threadId: "thread-main",
      name: "Doro",
      title: "",
      description: "",
      notifications: false,
      color: "blue",
      unread: false,
      busy: false,
      modelSelection: { instanceId: "inst-1", model: "gpt-6.1-sol" },
      messages: [makeMsg("u1", "user", "text"), makeMsg("b1", "bot", "text")],
      tasks: [{ threadId: "thread-main", title: "Main", createdAt: 1000, busy: false, activity: "idle" }],
      ...overrides,
    } as Bot;
  }

  const renderWithStore = (storeValue: StoreValue, props: Parameters<typeof SessionStatsBar>[0]) =>
    flushSync(() =>
      root.render(createElement(StoreContext.Provider, { value: storeValue }, createElement(SessionStatsBar, props))),
    );

  it("shows permanent compact button and cache hint in 1:1 popover even below 80%, and hides it in group chats", () => {
    const snap = makeSnapshot({ threadId: "thread-main", context: { usedTokens: 40_000, windowTokens: 200_000, usedPercent: 20, systemPromptTokens: 2_000, toolDefinitionTokens: 3_000, messageTokens: 35_000, exactWindowUsage: true } });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });

    const { value } = makeStoreValue({ bots: [makeBot()] });
    renderWithStore(value, { threadId: "thread-main", botId: "bot-1" });
    click(capsule("context"));

    const compactBtn = popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]");
    expect(compactBtn).not.toBeNull();
    expect(compactBtn?.disabled).toBe(false);
    expect(compactBtn?.textContent).toContain("立即压缩");
    expect(popover()?.querySelector("[data-stats-compact-hint]")?.textContent).toContain("压缩后下一轮会整体重读");

    // Group chat must NOT render the permanent compact button.
    const groupSnap = makeSnapshot({ threadId: "group-thread-1", botId: null, groupId: "group-1" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "group-thread-1", stats: groupSnap });
    renderWithStore(value, { threadId: "group-thread-1", botId: "bot-1", groupId: "group-1" });
    click(capsule("context"));
    expect(popover()?.querySelector("[data-stats-compact-now]")).toBeNull();
  });

  it("submits the component threadId rather than bot.threadId when compacting a forked thread", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/bots/bot-1/compact") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, threadId: "thread-fork" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const forkSnap = makeSnapshot({ threadId: "thread-fork" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-fork", stats: forkSnap });

    const bot = makeBot({
      threadId: "thread-main",
      tasks: [
        { threadId: "thread-main", title: "Main", createdAt: 1000, busy: false, activity: "idle" },
        { threadId: "thread-fork", title: "Fork", createdAt: 2000, busy: false, activity: "idle" },
      ],
    });
    const { value } = makeStoreValue({
      bots: [bot],
      forkPanel: {
        kind: "bot",
        ownerId: "bot-1",
        threadId: "thread-fork",
        messages: [makeMsg("fu1", "user", "text"), makeMsg("fb1", "bot", "text")],
        loading: false,
      } as AppState["forkPanel"],
    });

    renderWithStore(value, { threadId: "thread-fork", botId: "bot-1" });
    click(capsule("context"));
    click(popover()?.querySelector("[data-stats-compact-now]") ?? null);
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});

    const compactCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/bots/bot-1/compact");
    expect(compactCall).toBeDefined();
    expect(JSON.parse(String(compactCall?.[1]?.body))).toEqual({ threadId: "thread-fork" });
  });

  it("dispatches a visible notice and displays inline feedback when backend returns skipped: true", async () => {
    const skipMsg = "没有可压缩的内容（默认保留最近 2 轮原文）";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/bots/bot-1/compact" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, skipped: true, reason: "no_foldable_messages", message: skipMsg }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const snap = makeSnapshot({ threadId: "thread-main" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });
    const { value, dispatch } = makeStoreValue({ bots: [makeBot()] });

    renderWithStore(value, { threadId: "thread-main", botId: "bot-1" });
    click(capsule("context"));
    click(popover()?.querySelector("[data-stats-compact-now]") ?? null);
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});

    expect(dispatch).toHaveBeenCalledWith({
      type: "notice",
      notice: { kind: "note", botName: null, text: skipMsg },
    });
    expect(popover()?.querySelector("[data-stats-compact-notice]")?.textContent).toBe(skipMsg);
    const btn = popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]");
    expect(btn?.disabled).toBe(false);
    expect(btn?.textContent).toContain("立即压缩");
  });

  it("maps 409 thread_busy to localized busy message and keeps button recoverable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/bots/bot-1/compact" && init?.method === "POST") {
        return new Response(JSON.stringify({ error: "this thread is already working", code: "thread_busy" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const snap = makeSnapshot({ threadId: "thread-main" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });
    const { value, dispatch } = makeStoreValue({ bots: [makeBot()] });

    renderWithStore(value, { threadId: "thread-main", botId: "bot-1" });
    click(capsule("context"));
    click(popover()?.querySelector("[data-stats-compact-now]") ?? null);
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});

    expect(dispatch).toHaveBeenCalledWith({
      type: "error",
      message: "请先停止这个机器人的本轮回复",
    });
    const btn = popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]");
    expect(btn?.textContent).toContain("立即压缩");
    expect(btn?.disabled).toBe(false);
  });

  it("keeps compacting state across 202 -> busy -> idle lifecycle and recovers on background failure", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/bots/bot-1/compact" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, threadId: "thread-main" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const snap = makeSnapshot({ threadId: "thread-main" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });
    const idleStore = makeStoreValue({ bots: [makeBot({ busy: false })] });

    renderWithStore(idleStore.value, { threadId: "thread-main", botId: "bot-1", busy: false });
    click(capsule("context"));
    click(popover()?.querySelector("[data-stats-compact-now]") ?? null);
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});

    // Even after 202 resolves (pending === false), awaiting_busy keeps "正在压缩…" disabled without flickering.
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.textContent).toContain("正在压缩…");
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.disabled).toBe(true);

    // Backend marks task busy during background summarization -> remains "正在压缩…".
    const busyStore = makeStoreValue({
      bots: [makeBot({ busy: true, tasks: [{ threadId: "thread-main", title: "Main", createdAt: 1000, busy: true, activity: "working" }] })],
    });
    renderWithStore(busyStore.value, { threadId: "thread-main", botId: "bot-1", busy: true });
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.textContent).toContain("正在压缩…");
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.disabled).toBe(true);

    // If background summarization fails and returns to idle with no compaction card, button recovers cleanly.
    renderWithStore(idleStore.value, { threadId: "thread-main", botId: "bot-1", busy: false });
    await new Promise((r) => setTimeout(r, 0));
    flushSync(() => {});
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.textContent).toContain("立即压缩");
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.disabled).toBe(false);
  });

  it("mutes the context ring and shows next-turn update hint after compaction until the next bot reply", () => {
    const snap = makeSnapshot({
      threadId: "thread-main",
      context: { usedTokens: 176_000, windowTokens: 200_000, usedPercent: 88, systemPromptTokens: 2_000, toolDefinitionTokens: 4_000, messageTokens: 170_000, exactWindowUsage: true },
    });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });

    const compactedMsgs = [
      makeMsg("u1", "user", "text"),
      makeMsg("b1", "bot", "text"),
      makeMsg("c1", "bot", "compaction", { summary: "Earlier summary", firstKeptId: "u1", foldedThroughId: "b1", tokensBefore: 176_000, by: "person" }),
    ];
    const compactedStore = makeStoreValue({ bots: [makeBot({ messages: compactedMsgs })] });
    renderWithStore(compactedStore.value, { threadId: "thread-main", botId: "bot-1" });

    const cap = capsule("context");
    expect(cap?.getAttribute("data-compacted")).toBe("true");
    expect(cap?.querySelector("svg")?.getAttribute("class")).toContain("text-ink-tertiary");
    expect(cap?.querySelector("span")?.className).toContain("text-ink-tertiary");

    click(cap);
    expect(popover()?.querySelector("[data-stats-compacted-hint]")?.textContent).toBe("已压缩，下一轮对话后更新占用");
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.disabled).toBe(true);

    // After a new bot reply arrives, ring restores warning tone, hint disappears, and compact button re-enables.
    const nextTurnStore = makeStoreValue({
      bots: [makeBot({ messages: [...compactedMsgs, makeMsg("u2", "user", "text"), makeMsg("b2", "bot", "text")] })],
    });
    renderWithStore(nextTurnStore.value, { threadId: "thread-main", botId: "bot-1" });
    expect(capsule("context")?.getAttribute("data-compacted")).toBeNull();
    expect(capsule("context")?.querySelector("svg")?.getAttribute("class")).toContain("text-warning");
    expect(popover()?.querySelector("[data-stats-compacted-hint]")).toBeNull();
    expect(popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]")?.disabled).toBe(false);
  });

  it("disables compact button with busy tooltip during an ordinary bot turn", () => {
    const snap = makeSnapshot({ threadId: "thread-main" });
    handleSessionStatsFrame({ kind: "thread.stats.updated", threadId: "thread-main", stats: snap });
    const busyStore = makeStoreValue({
      bots: [makeBot({ busy: true, tasks: [{ threadId: "thread-main", title: "Main", createdAt: 1000, busy: true, activity: "working" }] })],
    });
    renderWithStore(busyStore.value, { threadId: "thread-main", botId: "bot-1", busy: true });
    click(capsule("context"));

    const btn = popover()?.querySelector<HTMLButtonElement>("[data-stats-compact-now]");
    expect(btn?.disabled).toBe(true);
    expect(btn?.textContent).toContain("立即压缩");
    expect(btn?.getAttribute("title")).toBe("请先停止这个机器人的本轮回复");
  });
});
