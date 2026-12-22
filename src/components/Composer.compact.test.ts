// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { ApiError } from "@/state/api";

const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: mocks.api,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: [regularBot],
        instances: [{
          instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
        }],
      },
      dispatch: mocks.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/use-slash-skills", () => ({ useSlashSkills: () => [] }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const regularBot: Bot = {
  id: "bot-1",
  threadId: "th-sub-2",
  mainThreadId: "th-main",
  singleWindowMode: false,
  name: "研发助手",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${regularBot.id}:${regularBot.threadId}`;

describe("Composer /compact slash command alias", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.api.mockReset();
    mocks.dispatch.mockReset();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: regularBot })));
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fill(text: string, targetDraftId = draftId) {
    flushSync(() => restoreComposerDraft(targetDraftId, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(text.length, text.length);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
    return input;
  }

  it("offers /compact (and never /context) in 1:1 slash menu", () => {
    fill("/");
    const labels = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].map(
      (opt) => opt.querySelector(".truncate")?.textContent,
    );
    expect(labels).toContain("/compact");
    expect(labels).not.toContain("/context");
  });

  it("submits /compact to POST /api/bots/:id/compact for the current thread and clears composer", async () => {
    mocks.api.mockResolvedValue({ ok: true });
    const input = fill("/compact");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/bots/bot-1/compact",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ threadId: "th-sub-2" }) }),
    );
    expect(input.value).toBe("");
    expect(mocks.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));
  });

  it("blocks concurrent duplicate /compact triggers while a compaction request is in-flight", async () => {
    let resolveCompact!: (value: { ok: boolean }) => void;
    mocks.api.mockImplementation(() => new Promise((resolve) => { resolveCompact = resolve; }));

    const input = fill("/compact");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mocks.api).toHaveBeenCalledTimes(1);

    // Attempt a second /compact before the first request settles
    fill("/compact");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(mocks.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));

    resolveCompact({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
  });

  it("refuses /compact while bot is busy without sending literal /compact as a chat message", async () => {
    const busyBot: Bot = { ...regularBot, busy: true };
    flushSync(() => root.render(createElement(Composer, { bot: busyBot })));
    const input = fill("/compact");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();

    expect(mocks.api).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(mocks.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));
  });

  it("shows notice on skipped response and restores text on API error", async () => {
    mocks.api.mockResolvedValueOnce({ ok: true, skipped: true, reason: "already_compacted", message: "Already compact" });
    const input = fill("/compact");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "notice",
      notice: { kind: "note", botName: null, text: "Already compact" },
    });

    mocks.api.mockRejectedValueOnce(new ApiError("busy", 409, { code: "thread_busy" }));
    const input2 = fill("/compact");
    flushSync(() => input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(input2.value).toBe("/compact");
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("does NOT intercept /compact in group rooms", async () => {
    const group: Group = {
      id: "grp-1",
      threadId: "grp-th",
      name: "研发群",
      memberIds: [regularBot.id],
      messages: [],
      unread: false,
      busyBotId: null,
      defaultResponder: { kind: "member", botId: regularBot.id },
      bulletin: "",
      createdAt: 0,
    };
    const groupDraftId = `group:${group.id}:${group.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group, members: [regularBot] })));
    const input = fill("/compact", groupDraftId);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await Promise.resolve();

    expect(mocks.api).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", groupId: "grp-1" }));
    restoreComposerDraft(groupDraftId, { text: "", attachments: [] });
  });
});
