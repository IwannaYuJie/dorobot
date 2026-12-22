// @vitest-environment happy-dom
import { setLayoutPreference } from "./layout-mode";
import { applySkinChoice } from "./skins";
import { beforeEach, expect, it, vi } from "vitest";
import { settleDoroLook } from "./doro-look";
import { loadTheme, resetLook, startTheme, takeOffTheme, wearTheme } from "./theme/runtime";

it("applies a cached QQ theme on an existing Doro installation before the first render", () => {
  localStorage.setItem("omb-doro-look", "paper-1");
  localStorage.setItem("omb-theme", JSON.stringify({ id: "qq-2008-classic", theme: { name: "QQ", skin: "daylight" } }));
  settleDoroLook();
  startTheme();
  expect(document.documentElement.dataset.layout).toBe("qq2008");
  wearTheme(null);
  expect(document.documentElement.dataset.layout).toBeUndefined();
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

it("starts with the QQ layout and keeps it after the first empty theme response", async () => {
  settleDoroLook();
  startTheme();
  expect(document.documentElement.dataset.layout).toBe("qq2008");
  expect(document.documentElement.dataset.skin).toBe("daylight");
  vi.stubGlobal("fetch", async () => Response.json({ id: null, theme: null }));
  try { await loadTheme(); } finally { vi.unstubAllGlobals(); }
  expect(document.documentElement.dataset.layout).toBe("qq2008");
  localStorage.setItem("omb-skin", "system");
  startTheme();
  expect(document.documentElement.dataset.layout).toBe("qq2008");
  wearTheme(null);
  startTheme();
  expect(document.documentElement.dataset.layout).toBeUndefined();
});

it("replaces the old automatic paper choice while respecting a chosen layout", () => {
  localStorage.setItem("omb-doro-look", "paper-1");
  localStorage.setItem("omb-skin", "paper");
  settleDoroLook();
  startTheme();
  expect(document.documentElement.dataset.layout).toBe("qq2008");
  localStorage.setItem("doro-layout", "modern");
  settleDoroLook();
  expect(document.documentElement.dataset.layout).toBeUndefined();
});

it("resets a custom theme and modern layout to classic QQ, including after a reload", async () => {
  settleDoroLook();
  startTheme();
  setLayoutPreference("modern");
  wearTheme({ id: "night", theme: { name: "Night", skin: "midnight" } });
  const fetch = vi.fn(async () => Response.json({ id: null, theme: null }));
  vi.stubGlobal("fetch", fetch);
  try {
    resetLook();
    expect(fetch).toHaveBeenCalledWith("/api/themes/active", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ id: null, skin: "system" }),
    }));
    expect(localStorage.getItem("doro-layout")).toBe("follow");
    expect(document.documentElement.dataset.layout).toBe("qq2008");
    startTheme();
    await loadTheme();
    expect(document.documentElement.dataset.theme).toBe("qq-2008-classic");
    expect(document.documentElement.dataset.layout).toBe("qq2008");
    setLayoutPreference("modern");
    expect(document.documentElement.dataset.layout).toBeUndefined();
    setLayoutPreference("follow");
    for (const skin of ["midnight", "daylight"] as const) {
      applySkinChoice(skin);
      takeOffTheme();
      await loadTheme();
      expect(document.documentElement.dataset.skin).toBe(skin);
      expect(document.documentElement.dataset.layout).toBeUndefined();
    }
  } finally { vi.unstubAllGlobals(); }
});
