// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  resetStats: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: mocks.api,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: [singleWindowBot],
        instances: [{
          instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
        }],
      },
      dispatch: mocks.dispatch,
    }),
  };
});
vi.mock("@/state/session-stats", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/session-stats")>();
  return { ...original, resetThreadSessionStatsOnFreshStart: mocks.resetStats };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/use-slash-skills", () => ({
  useSlashSkills: (_botId: string | undefined, _threadId: string, active: boolean) =>
    active ? [{ name: "standup", description: "Writes the weekly standup note." }] : [],
}));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const singleWindowBot: Bot = {
  id: "sw-bot",
  threadId: "sw-main",
  mainThreadId: "sw-main",
  singleWindowMode: true,
  name: "主控",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${singleWindowBot.id}:${singleWindowBot.threadId}`;

describe("Composer single-window /new and /reset commands", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.api.mockReset();
    mocks.dispatch.mockReset();
    mocks.resetStats.mockReset();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: singleWindowBot })));
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fill(text: string) {
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(text.length, text.length);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
    return input;
  }

  it("includes /new in slash menu when bot.singleWindowMode is true", () => {
    fill("/");
    const labels = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].map(
      (opt) => opt.querySelector(".truncate")?.textContent,
    );
    expect(labels).toEqual(["/goal", "/learn", "/setup", "/burst", "/compact", "/new", "/standup"]);
  });

  it("submitting /new or /reset calls start-fresh, clears composer, dispatches message, and resets stats", async () => {
    const freshMsg = { id: "msg-fresh-1", who: "bot", kind: "compaction", compaction: { coveredCount: 3, coveredTokens: 900, at: 100, fresh: true }, text: "", at: 100 };
    mocks.api.mockResolvedValue({ ok: true, threadId: "sw-main", message: freshMsg });

    const input = fill("/new");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.api).toHaveBeenCalledWith(
      "/api/bots/sw-bot/start-fresh",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ threadId: "sw-main" }) }),
    );
    expect(input.value).toBe("");
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "messageAdded",
      threadId: "sw-main",
      message: freshMsg,
    });
    expect(mocks.resetStats).toHaveBeenCalledWith("sw-main", { botId: "sw-bot" });

    // Also supports /reset
    const input2 = fill("/reset");
    flushSync(() => input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    expect(mocks.api).toHaveBeenCalledTimes(2);
    expect(input2.value).toBe("");
  });

  it("does NOT intercept /new or /reset for non-single-window bots or while busy", async () => {
    // Normal multi-thread bot: /reset is sent as regular message, never calls start-fresh
    const normalBot: Bot = { ...singleWindowBot, id: "normal-bot", threadId: "normal-th", mainThreadId: "normal-th", singleWindowMode: false };
    const normalDraftId = `bot:${normalBot.id}:${normalBot.threadId}`;
    restoreComposerDraft(normalDraftId, { text: "/reset", attachments: [] });
    flushSync(() => root.render(createElement(Composer, { bot: normalBot })));
    const normalInput = container.querySelector("textarea")!;
    flushSync(() => normalInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    expect(mocks.api).not.toHaveBeenCalled();

    // Busy single-window bot: /new must not call start-fresh mid-turn
    const busyBot: Bot = { ...singleWindowBot, busy: true };
    restoreComposerDraft(draftId, { text: "/new", attachments: [] });
    flushSync(() => root.render(createElement(Composer, { bot: busyBot })));
    const busyInput = container.querySelector("textarea")!;
    flushSync(() => busyInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  describe.each(["/compact", "/new", "/reset"])("%s delayed failure", (command) => {
    it.each(["untouched", "edited", "erased", "switched"])("%s", async (scenario) => {
      const { promise, reject } = Promise.withResolvers<never>();
      mocks.api.mockReturnValue(promise);
      const input = fill(command);
      flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(input.value).toBe("");
      expect(mocks.api).toHaveBeenCalledTimes(1);
      const edit = (value: string) => flushSync(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (scenario === "edited" || scenario === "erased") edit("新内容");
      if (scenario === "erased") edit("");
      if (scenario === "switched") {
        flushSync(() => root.render(createElement(Composer, { bot: { ...singleWindowBot, threadId: "other" } })));
        edit("其他会话");
      }
      reject(new Error("busy"));
      await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", message: expect.any(String) }),
      ));
      if (scenario === "switched") {
        expect(container.querySelector("textarea")!.value).toBe("其他会话");
        flushSync(() => root.render(createElement(Composer, { bot: singleWindowBot })));
        restoreComposerDraft("bot:sw-bot:other", { text: "", attachments: [] });
      }
      const expected = scenario === "edited" ? "新内容" : scenario === "erased" ? "" : command;
      await vi.waitFor(() => expect(container.querySelector("textarea")!.value).toBe(expected));
    });
  });
});
