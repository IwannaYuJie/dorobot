import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "@/state/store";
import { reloadApp, restoreAppReload } from "./app-reload";

const original = "https://doro.example/chat?test=1#message";
const current = () => ({
  selectedId: "bot-2", activeView: "chat",
  bots: [{ id: "bot-1", threadId: "thread-1" }, { id: "bot-2", threadId: "thread-2" }], groups: [],
}) as unknown as AppState;

beforeEach(() => {
  vi.stubGlobal("location", Object.assign(new URL(original), { reload: vi.fn() }));
  vi.stubGlobal("history", {
    state: { other: 1 },
    replaceState(data: unknown, _unused: string, url: URL) {
      Object.assign(history, { state: data });
      location.href = url.href;
    },
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("window", {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("app reload", () => {
  it("updates the existing worker and clears only versioned Doro static caches", async () => {
    const update = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ update }) } });
    vi.stubGlobal("window", { caches: {
      keys: async () => ["dorobot-shell-v4", "dorobot-assets-v11", "dorobot-assets-user", "drafts", "other-shell-v4"],
      delete: remove,
    } });
    await reloadApp(current);
    expect(update).toHaveBeenCalledOnce();
    expect(remove.mock.calls).toEqual([["dorobot-shell-v4"], ["dorobot-assets-v11"]]);
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it("reloads without storage or worker and consumes its URL marker once", async () => {
    await reloadApp(current);
    expect(location.search).toMatch(/^\?test=1&_doroReload=\d+$/);
    expect(location.reload).toHaveBeenCalledOnce();
    const dispatch = vi.fn();
    expect(restoreAppReload(current(), dispatch, false)).toBe(true);
    expect(location.href).toBe(original);
    expect(history.state).toEqual({ other: 1 });
    expect(restoreAppReload(current(), dispatch, false)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("continues through denied cache access and a failed update", async () => {
    vi.stubGlobal("window", { get caches() { throw new Error("blocked"); } });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ update: async () => { throw new Error("offline"); } }) } });
    await reloadApp(current);
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it("does not block navigation on a stalled worker", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: () => new Promise(() => {}) } });
    const pending = reloadApp(current);
    await vi.advanceTimersByTimeAsync(1200);
    await pending;
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it("falls back to a normal reload if history is unavailable", async () => {
    vi.stubGlobal("history", { replaceState() { throw new Error("unavailable"); } });
    await reloadApp(current);
    expect(location.reload).toHaveBeenCalledOnce();
    expect(location.href).toBe(original);
  });

  it("restores this window's conversation when another window changed the last selection", async () => {
    await reloadApp(current);
    const dispatch = vi.fn();
    expect(restoreAppReload({ ...current(), selectedId: "bot-1" }, dispatch, true)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "bot-2", threadId: "thread-2" });
  });

  it("restores the selected web panel", async () => {
    await reloadApp(() => ({ ...current(), activeView: "web-panel", webPanelId: "local" }));
    const dispatch = vi.fn();
    expect(restoreAppReload(current(), dispatch, false)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith({ type: "showWebPanel", id: "local" });
  });
});
