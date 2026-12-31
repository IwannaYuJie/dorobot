// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUICK_PHRASES_MAX, type QuickPhrase } from "../../shared/quick-phrases";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  phrases: [] as QuickPhrase[],
  liveListeners: new Set<{ onFrame: (frame: { kind: string; at?: number }) => void; onMissedFrames?: () => void }>(),
  apiMock: vi.fn(),
}));

vi.mock("@/state/api", () => ({
  api: (...args: unknown[]) => fixture.apiMock(...args),
}));

vi.mock("@/lib/live-events", () => ({
  listenLiveFrames: (listener: { onFrame: (frame: { kind: string; at?: number }) => void; onMissedFrames?: () => void }) => {
    fixture.liveListeners.add(listener);
    return () => fixture.liveListeners.delete(listener);
  },
}));

const { resetQuickPhrasesStoreForTest } = await import("@/state/quick-phrases");
const {
  QuickPhrasePopover,
  canAddQuickPhrase,
  filterQuickPhrases,
  insertPhraseAtSelection,
  moveQuickPhraseOrder,
  shouldIgnoreQuickPhraseKey,
} = await import("./QuickPhrasePopover");

const makePhrase = (index: number, over: Partial<QuickPhrase> = {}): QuickPhrase => ({
  id: `qp-${index}`,
  title: `Phrase ${index}`,
  content: `Content for phrase ${index}`,
  order: index,
  createdAt: "2026-11-29T00:00:00Z",
  updatedAt: "2026-11-29T00:00:00Z",
  ...over,
});

describe("quick phrase helpers", () => {
  it("inserts phrase at caret position and replaces selected range", () => {
    expect(insertPhraseAtSelection("Hello world", "beautiful ", 6, 6)).toEqual({
      text: "Hello beautiful world",
      caret: 16,
    });
    expect(insertPhraseAtSelection("Hello world", "Doro", 6, 11)).toEqual({
      text: "Hello Doro",
      caret: 10,
    });
    expect(insertPhraseAtSelection("abc", "!", null, undefined)).toEqual({
      text: "abc!",
      caret: 4,
    });
    expect(insertPhraseAtSelection("abc", "X", -5, 999)).toEqual({
      text: "X",
      caret: 1,
    });
  });

  it("filters phrases case-insensitively across title and content", () => {
    const list = [
      makePhrase(1, { title: "日报模板", content: "今日进度：\n1. 完成联调" }),
      makePhrase(2, { title: "Code Review", content: "Please check edge cases." }),
    ];
    expect(filterQuickPhrases(list, "")).toHaveLength(2);
    expect(filterQuickPhrases(list, "联调").map((p) => p.id)).toEqual(["qp-1"]);
    expect(filterQuickPhrases(list, "review").map((p) => p.id)).toEqual(["qp-2"]);
  });

  it("computes up/down reorder ids and respects boundaries", () => {
    const list = [makePhrase(1), makePhrase(2), makePhrase(3)];
    expect(moveQuickPhraseOrder(list, "qp-1", -1)).toBeNull();
    expect(moveQuickPhraseOrder(list, "qp-3", 1)).toBeNull();
    expect(moveQuickPhraseOrder(list, "qp-2", -1)).toEqual(["qp-2", "qp-1", "qp-3"]);
    expect(moveQuickPhraseOrder(list, "qp-2", 1)).toEqual(["qp-1", "qp-3", "qp-2"]);
  });

  it("enforces the 50 quick-phrase limit and IME composition guard", () => {
    expect(canAddQuickPhrase(49)).toBe(true);
    expect(canAddQuickPhrase(QUICK_PHRASES_MAX)).toBe(false);
    expect(shouldIgnoreQuickPhraseKey({ isComposing: true, keyCode: 13 }, false)).toBe(true);
    expect(shouldIgnoreQuickPhraseKey({ isComposing: false, keyCode: 229 }, false)).toBe(true);
    expect(shouldIgnoreQuickPhraseKey({ isComposing: false, keyCode: 13 }, true)).toBe(true);
    expect(shouldIgnoreQuickPhraseKey({ isComposing: false, keyCode: 13 }, false)).toBe(false);
  });
});

describe("QuickPhrasePopover UI", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fixture.phrases = [
      makePhrase(1, { title: "问候", content: "你好，请帮我查看一下。" }),
      makePhrase(2, { title: "总结", content: "请列出关键结论与下一步。" }),
    ];
    fixture.apiMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/quick-phrases" && (!init?.method || init.method === "GET")) {
        return { phrases: fixture.phrases, max: QUICK_PHRASES_MAX };
      }
      if (path === "/api/quick-phrases/reorder" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { ids: string[] };
        const byId = new Map(fixture.phrases.map((p) => [p.id, p]));
        fixture.phrases = body.ids.map((id, idx) => ({ ...byId.get(id)!, order: idx }));
        return { phrases: fixture.phrases, max: QUICK_PHRASES_MAX };
      }
      return { phrases: fixture.phrases, max: QUICK_PHRASES_MAX };
    });
    resetQuickPhrasesStoreForTest();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    resetQuickPhrasesStoreForTest();
    vi.clearAllMocks();
  });

  it.each(["extension_disabled", "extension_unavailable"])("closes on %s and reads the same phrases after restore", async code => {
    const onInsert = vi.fn();
    await act(async () => root.render(createElement(QuickPhrasePopover, { onInsert })));
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-trigger"]')!;
    await act(async () => trigger.click());
    fixture.apiMock.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503, body: { code } }));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(trigger.disabled).toBe(true);
    expect(document.querySelector('[data-testid="quick-phrases-popover"]')).toBeNull();
    expect(onInsert).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(trigger.disabled).toBe(false);
    await act(async () => trigger.click());
    expect(document.querySelector('[data-testid="quick-phrase-item-qp-1"]')?.textContent).toContain("问候");
  });

  it("opens popover, searches, inserts phrase, and stays open on Escape during IME composition", async () => {
    const onInsert = vi.fn();
    await act(async () => {
      root.render(createElement(QuickPhrasePopover, { onInsert }));
    });

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-trigger"]')!;
    await act(async () => {
      trigger.click();
    });

    const popover = document.body.querySelector<HTMLElement>('[data-testid="quick-phrases-popover"]');
    expect(popover).not.toBeNull();
    expect(document.body.querySelector('[data-testid="quick-phrases-count"]')?.textContent).toBe("2 / 50");

    const search = document.body.querySelector<HTMLInputElement>('[data-testid="quick-phrases-search"]')!;
    await act(async () => {
      search.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="quick-phrases-popover"]')).not.toBeNull();

    await act(async () => {
      search.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });

    const firstInsertBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="quick-phrase-item-qp-1"] button')!;
    await act(async () => {
      firstInsertBtn.click();
    });
    expect(onInsert).toHaveBeenCalledWith("你好，请帮我查看一下。");
    expect(document.body.querySelector('[data-testid="quick-phrases-popover"]')).toBeNull();
  });

  it("disables adding when 50 phrases exist and refreshes on quick_phrases.updated live frame", async () => {
    fixture.phrases = Array.from({ length: QUICK_PHRASES_MAX }, (_, idx) => makePhrase(idx + 1));
    await act(async () => {
      root.render(createElement(QuickPhrasePopover, { onInsert: vi.fn() }));
    });

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-trigger"]')!;
    await act(async () => {
      trigger.click();
    });

    const addBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-add"]')!;
    expect(addBtn.disabled).toBe(true);
    expect(document.body.querySelector('[data-testid="quick-phrases-count"]')?.textContent).toBe("50 / 50");

    fixture.phrases = [makePhrase(1)];
    await act(async () => {
      for (const listener of fixture.liveListeners) {
        listener.onFrame({ kind: "quick_phrases.updated", at: Date.now() });
      }
    });
    expect(document.body.querySelector('[data-testid="quick-phrases-count"]')?.textContent).toBe("1 / 50");
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-add"]')!.disabled).toBe(false);
  });

  it("does not invoke onInsert while composer reports active IME composition", async () => {
    const onInsert = vi.fn();
    await act(async () => {
      root.render(createElement(QuickPhrasePopover, { isComposing: () => true, onInsert }));
    });

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="quick-phrases-trigger"]')!;
    await act(async () => {
      trigger.click();
    });
    const firstInsertBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="quick-phrase-item-qp-1"] button')!;
    await act(async () => {
      firstInsertBtn.click();
    });
    expect(onInsert).not.toHaveBeenCalled();
  });
});
