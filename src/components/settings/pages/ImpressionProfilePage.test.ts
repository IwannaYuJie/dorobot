// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { SettingsLook } from "@/components/SettingsPrimitives";
import type { ImpressionProfileResponse, ImpressionRefreshResponse } from "../../../../shared/impression-profile";

const apiMock = vi.hoisted(() => vi.fn());

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: apiMock,
  };
});

import { ApiError } from "@/state/store";
import { ImpressionProfilePage } from "./ImpressionProfilePage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeProfileResponse(over: Partial<ImpressionProfileResponse> = {}): ImpressionProfileResponse {
  return {
    available: true,
    botId: "cos",
    botName: "示例助手",
    helperConfigured: true,
    helperModel: "codex/gpt-6.1-terra",
    refreshing: false,
    cooldownRemainingMs: 0,
    profile: {
      version: 1,
      botId: "cos",
      enabled: true,
      updatedAt: "2026-11-19T08:00:00.000Z",
      lastScannedAt: "2026-11-19T08:00:00.000Z",
      tags: ["直爽务实", "纸质笔记", "TypeScript"],
      items: [
        {
          id: "item-1",
          category: "personality",
          text: "喜欢直接先看结论，再看细节",
          locked: false,
          source: "auto",
          createdAt: "2026-11-18T10:00:00.000Z",
          updatedAt: "2026-11-19T08:00:00.000Z",
        },
        {
          id: "item-2",
          category: "habits",
          text: "习惯用纸质笔记整理清单",
          locked: true,
          source: "manual",
          createdAt: "2026-11-18T10:00:00.000Z",
          updatedAt: "2026-11-18T10:00:00.000Z",
        },
      ],
      excluded: [
        {
          id: "ex-1",
          category: "interests",
          text: "定期整理书架",
          excludedAt: "2026-11-18T12:00:00.000Z",
        },
      ],
      changelog: [
        {
          id: "chg-1",
          at: "2026-11-19T08:00:00.000Z",
          trigger: "manual",
          summary: "Revised work preference after recent chats",
          ops: [
            {
              op: "update",
              category: "personality",
              itemId: "item-1",
              before: "喜欢详细铺垫背景后再给结论",
              after: "喜欢直接先看结论，再看细节",
              reason: "用户近期明确要求先给结果",
            },
            {
              op: "add",
              category: "recentFocus",
              itemId: "item-3",
              after: "正在打磨个人印象档案功能",
            },
          ],
        },
      ],
    },
    ...over,
  };
}

let host: HTMLDivElement;
let root: Root;

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const renderPage = async () => {
  await act(async () => {
    root.render(
      createElement(
        SettingsLook.Provider,
        { value: true },
        createElement(ImpressionProfilePage),
      ),
    );
  });
  await flush();
};

const remountPage = async () => {
  act(() => {
    root.unmount();
  });
  root = createRoot(host);
  await renderPage();
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.mockReset();
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});

describe("ImpressionProfilePage", () => {
  it("loads the profile and renders ownership, tags, 5 categories, and locked items", async () => {
    apiMock.mockResolvedValueOnce(makeProfileResponse());
    await renderPage();

    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile");
    expect(host.querySelector("[data-impression-profile-page]")).not.toBeNull();
    expect(host.textContent).toContain("Exclusive to 示例助手");
    expect(host.textContent).toContain("codex/gpt-6.1-terra");
    expect(host.querySelectorAll("[data-impression-tag]").length).toBe(3);
    for (const cat of ["personality", "interests", "habits", "workStyle", "recentFocus"]) {
      expect(host.querySelector(`[data-settings-block="${cat}"]`)).not.toBeNull();
    }
    expect(host.querySelector('[data-impression-locked-badge="item-2"]')).not.toBeNull();
  });

  it("toggles auto-update switch via PATCH /api/impression-profile/settings", async () => {
    const initial = makeProfileResponse();
    const toggled = makeProfileResponse();
    toggled.profile!.enabled = false;
    apiMock.mockResolvedValueOnce(initial).mockResolvedValueOnce(toggled);

    await renderPage();
    const sw = host.querySelector<HTMLButtonElement>("[data-impression-enabled-switch]")!;
    expect(sw.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      sw.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/settings", {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("handles manual refresh cooldown countdown, 429 retryAfterMs, and missing helper state", async () => {
    vi.useFakeTimers();
    const initial = makeProfileResponse();
    const afterRefresh = makeProfileResponse({ cooldownRemainingMs: 30_000 });
    const refreshRes: ImpressionRefreshResponse = {
      changed: true,
      summary: "Updated 1 item",
      opsCount: 1,
      state: afterRefresh,
    };
    apiMock.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshRes);

    await renderPage();
    const btn = host.querySelector<HTMLButtonElement>("[data-impression-refresh]")!;
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/refresh", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(host.querySelector("[data-impression-refresh-notice]")?.textContent).toContain("Updated 1 item");
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain("30s");

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(btn.textContent).toContain("28s");

    // 429 retryAfterMs path on fresh mount
    apiMock.mockReset();
    apiMock
      .mockResolvedValueOnce(makeProfileResponse())
      .mockRejectedValueOnce(new ApiError("Too many requests", 429, { retryAfterMs: 12_000 }));
    await remountPage();
    const btn2 = host.querySelector<HTMLButtonElement>("[data-impression-refresh]")!;
    await act(async () => {
      btn2.click();
    });
    await flush();
    expect(btn2.disabled).toBe(true);
    expect(host.querySelector("[data-impression-refresh-notice]")?.textContent).toContain("12s");

    // Helper unconfigured disables refresh
    apiMock.mockReset();
    apiMock.mockResolvedValueOnce(makeProfileResponse({ helperConfigured: false, helperModel: null }));
    await remountPage();
    expect(host.querySelector<HTMLButtonElement>("[data-impression-refresh]")!.disabled).toBe(true);
    expect(host.querySelector("[data-impression-helper-missing]")).not.toBeNull();
  });

  it("supports inline add, inline edit, and lock toggle", async () => {
    const initial = makeProfileResponse();
    const afterAdd = makeProfileResponse();
    afterAdd.profile!.items.push({
      id: "item-new",
      category: "interests",
      text: "喜欢风景摄影",
      locked: false,
      source: "manual",
      createdAt: "2026-11-19T09:00:00.000Z",
      updatedAt: "2026-11-19T09:00:00.000Z",
    });
    const afterEdit = structuredClone(afterAdd);
    afterEdit.profile!.items[2]!.text = "非常喜欢风景摄影";
    const afterLock = structuredClone(afterEdit);
    afterLock.profile!.items[2]!.locked = true;

    apiMock
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterAdd)
      .mockResolvedValueOnce(afterEdit)
      .mockResolvedValueOnce(afterLock);

    await renderPage();

    // Inline add
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-add="interests"]')!.click();
    });
    const addInput = host.querySelector<HTMLInputElement>('[data-impression-add-input="interests"]')!;
    await act(async () => {
      setInputValue(addInput, "喜欢风景摄影");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-add-save="interests"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items", {
      method: "POST",
      body: JSON.stringify({ category: "interests", text: "喜欢风景摄影" }),
    });
    expect(host.querySelector('[data-impression-item="item-new"]')).not.toBeNull();

    // Inline edit
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-edit="item-new"]')!.click();
    });
    const editInput = host.querySelector<HTMLInputElement>('[data-impression-edit-input="item-new"]')!;
    await act(async () => {
      setInputValue(editInput, "非常喜欢风景摄影");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-edit-save="item-new"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items/item-new", {
      method: "PATCH",
      body: JSON.stringify({ text: "非常喜欢风景摄影" }),
    });
    expect(host.textContent).toContain("非常喜欢风景摄影");

    // Lock toggle
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-lock="item-new"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items/item-new", {
      method: "PATCH",
      body: JSON.stringify({ locked: true }),
    });
    expect(host.querySelector('[data-impression-locked-badge="item-new"]')).not.toBeNull();
  });

  it("defaults primary delete to fade out (exclude=false) and exposes never-remember (exclude=true) in secondary menu", async () => {
    const initial = makeProfileResponse();
    const afterForget = makeProfileResponse();
    afterForget.profile!.items = afterForget.profile!.items.filter((i) => i.id !== "item-1");

    const afterNever = makeProfileResponse();
    afterNever.profile!.items = [];
    afterNever.profile!.excluded.push({
      id: "ex-2",
      category: "habits",
      text: "习惯用纸质笔记整理清单",
      excludedAt: "2026-11-19T09:10:00.000Z",
    });

    apiMock
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterForget)
      .mockResolvedValueOnce(afterNever);
    await renderPage();

    // Primary delete button triggers fade-out (?exclude=false)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-delete="item-1"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items/item-1?exclude=false", {
      method: "DELETE",
    });
    expect(host.querySelector('[data-impression-item="item-1"]')).toBeNull();

    // Secondary overflow menu triggers never-remember (?exclude=true)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-more="item-2"]')!.click();
    });
    const neverBtn = host.querySelector<HTMLButtonElement>('[data-impression-never-remember="item-2"]');
    expect(neverBtn).not.toBeNull();
    await act(async () => {
      neverBtn!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items/item-2?exclude=true", {
      method: "DELETE",
    });
    expect(host.querySelector('[data-impression-item="item-2"]')).toBeNull();
  });

  it("renders heat status badges (permanent / active / cooling) and collapsed dormant list with one-click recall", async () => {
    const days10 = Array.from({ length: 10 }, (_, idx) => `2026-11-${String(10 + idx).padStart(2, "0")}`);
    const initial = makeProfileResponse();
    initial.profile!.activeDays = days10;
    initial.profile!.items = [
      {
        id: "perm-1",
        category: "personality",
        text: "直接先给结论",
        locked: false,
        source: "auto",
        createdAt: "2026-11-10T08:00:00.000Z",
        updatedAt: "2026-11-10T08:00:00.000Z",
        seenDays: 2,
        lastSeenDay: "2026-11-10",
      },
      {
        id: "active-1",
        category: "interests",
        text: "练习国际象棋",
        locked: false,
        source: "auto",
        createdAt: "2026-11-10T08:00:00.000Z",
        updatedAt: "2026-11-19T08:00:00.000Z",
        seenDays: 5,
        lastSeenDay: "2026-11-19",
      },
      {
        id: "cooling-1",
        category: "interests",
        text: "偶尔欣赏彩色版画",
        locked: false,
        source: "auto",
        createdAt: "2026-11-10T08:00:00.000Z",
        updatedAt: "2026-11-11T08:00:00.000Z",
        seenDays: 1,
        lastSeenDay: "2026-11-11",
      },
      {
        id: "dormant-1",
        category: "recentFocus",
        text: "已淡出的旧话题",
        locked: false,
        source: "auto",
        createdAt: "2026-11-01T08:00:00.000Z",
        updatedAt: "2026-11-05T08:00:00.000Z",
        seenDays: 1,
        lastSeenDay: "2026-11-05",
        dormantSince: "2026-11-18",
      },
    ];
    const afterRecall = structuredClone(initial);
    delete afterRecall.profile!.items[3]!.dormantSince;
    afterRecall.profile!.items[3]!.lastSeenDay = "2026-11-19";

    apiMock.mockResolvedValueOnce(initial).mockResolvedValueOnce(afterRecall);
    await renderPage();

    expect(host.querySelector('[data-impression-heat-badge="perm-1"]')?.getAttribute("data-impression-heat-status")).toBe("permanent");
    expect(host.querySelector('[data-impression-heat-badge="active-1"]')?.getAttribute("data-impression-heat-status")).toBe("active");
    expect(host.querySelector('[data-impression-heat-badge="cooling-1"]')?.getAttribute("data-impression-heat-status")).toBe("cooling");
    expect(host.querySelector('[data-impression-heat-badge="cooling-1"]')?.textContent).toContain("8");

    // Dormant item is NOT in active categories and dormant section starts collapsed
    expect(host.querySelector('[data-impression-item="dormant-1"]')).toBeNull();
    expect(host.querySelector('[data-impression-dormant-entry="dormant-1"]')).toBeNull();

    // Expand dormant section and click Recall
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-settings-disclosure="impression-dormant"] button')!.click();
    });
    expect(host.querySelector('[data-impression-dormant-entry="dormant-1"]')).not.toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-resurrect="dormant-1"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/items/dormant-1/resurrect", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(host.querySelector('[data-impression-item="dormant-1"]')).not.toBeNull();
  });

  it("keeps changelog and excluded lists collapsed by default and supports expand, restore, and remove", async () => {
    const initial = makeProfileResponse();
    const afterRestore = makeProfileResponse();
    afterRestore.profile!.excluded = [];
    afterRestore.profile!.items.push({
      id: "item-restored",
      category: "interests",
      text: "定期整理书架",
      locked: false,
      source: "manual",
      createdAt: "2026-11-19T09:15:00.000Z",
      updatedAt: "2026-11-19T09:15:00.000Z",
    });

    apiMock.mockResolvedValueOnce(initial).mockResolvedValueOnce(afterRestore);
    await renderPage();

    // Collapsed initially
    expect(host.querySelector("[data-impression-changelog-entry]")).toBeNull();
    expect(host.querySelector("[data-impression-excluded-entry]")).toBeNull();

    // Expand changelog
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-settings-disclosure="impression-changelog"] button')!.click();
    });
    expect(host.querySelector('[data-impression-changelog-entry="chg-1"]')).not.toBeNull();
    expect(host.querySelector('[data-impression-op="update"] [data-impression-op-before]')?.textContent).toContain("喜欢详细铺垫背景后再给结论");
    expect(host.querySelector('[data-impression-op="update"] [data-impression-op-after]')?.textContent).toContain("喜欢直接先看结论，再看细节");
    expect(host.textContent).toContain("用户近期明确要求先给结果");

    // Expand excluded and restore
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-settings-disclosure="impression-excluded"] button')!.click();
    });
    expect(host.querySelector('[data-impression-excluded-entry="ex-1"]')).not.toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-impression-restore="ex-1"]')!.click();
    });
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/impression-profile/excluded/ex-1/restore", {
      method: "POST",
      body: JSON.stringify({ restoreItem: true }),
    });
    expect(host.querySelector('[data-impression-item="item-restored"]')).not.toBeNull();
  });

  it("renders unavailable and load-error retry states cleanly", async () => {
    apiMock
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(makeProfileResponse({ available: false, profile: null, botId: null, botName: null }));
    await renderPage();
    expect(host.textContent).toContain("Couldn’t load your impression profile.");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    });
    await flush();
    expect(host.textContent).toContain("No lead bot available");
  });
});
