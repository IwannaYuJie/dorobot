import { expect, it, vi } from "vitest";

import { approvalModeFor } from "../../shared/approval-mode.ts";
import type { BotRecord } from "../store.ts";
import { currentApproval, createLiveApprovalMode, type LiveApprovalDeps } from "./live-approval.ts";

const running = { id: "ada", threadId: "t1", approvalMode: "ask", modelSelection: { instanceId: "openaiCompat", model: "m" } } as unknown as BotRecord;

function live(saved: Partial<BotRecord> | null) {
  const seen: Array<{ bot: BotRecord; peer: boolean; threadId: string }> = [];
  const store = { projectBotForTask: () => saved && { ...running, ...saved } } as unknown as LiveApprovalDeps["store"];
  const level = createLiveApprovalMode({ store, turnLevel: (bot, peer, threadId) => { seen.push({ bot, peer, threadId }); return approvalModeFor(bot); } });
  return { level: (peer = false) => level(running, "t1", peer), seen };
}

it("reads the level saved now, never the copy the turn started with", () => {
  expect(live({ approvalMode: "full" }).level()).toBe("full");
  expect(live({ approvalMode: "ask" }).level()).toBe("ask");
  expect(live(null).level()).toBe("ask");
});

it("judges the saved level on the engine the turn runs, and passes the turn's origin through", () => {
  const w = live({ approvalMode: "full", modelSelection: { instanceId: "codex", model: "x" } });
  w.level(true);
  expect(w.seen).toEqual([{ bot: expect.objectContaining({ approvalMode: "full", modelSelection: running.modelSelection }), peer: true, threadId: "t1" }]);
});

it("15 分钟超时或停止后 350ms 到达的请求不能恢复全权", () => {
  vi.useFakeTimers();
  try {
    let live: string | undefined = "a";
    const request = { generation: "a", turnId: "turn-a", stopped: false };
    const allows = () => currentApproval(request, live, "a", "turn-a");
    expect(allows()).toBe(true);
    const late = vi.fn();
    setTimeout(() => { live = undefined; }, 15 * 60_000);
    setTimeout(() => late(allows()), 15 * 60_000 + 350);
    vi.advanceTimersByTime(15 * 60_000 + 350);
    expect(late).toHaveBeenCalledWith(false);
    live = "b";
    expect(allows()).toBe(false);
    live = "a";
    expect(currentApproval(request, live, "a", "old")).toBe(false);
    request.stopped = true;
    expect(allows()).toBe(false);
    expect(currentApproval(undefined, undefined, undefined)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("转交后沿用专员当前保存的审批级别", () => {
  const saved = { ...running };
  const level = createLiveApprovalMode({ store: { projectBotForTask: () => saved }, turnLevel: approvalModeFor });
  saved.approvalMode = "full";
  expect(level(running, "child", true)).toBe("full");
  saved.approvalMode = "ask";
  expect(level(running, "child", true)).toBe("ask");
});
