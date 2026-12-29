import { describe, expect, it, vi } from "vitest";
import {
  handleSendReceipt,
  handleSteerReceipt,
  parseQueuedSendReceipt,
  parseSteerReceipt,
  queueNoticeFor,
} from "./queue-receipts";

describe("shared queue receipt parsing (#10900)", () => {
  it("parses queued 202 send receipts including blockedBy, reason, and trimmed why", () => {
    expect(parseQueuedSendReceipt({ ok: true, queued: true, queueId: "q1", threadId: "t1", blockedBy: "images" }))
      .toEqual({ queueId: "q1", threadId: "t1", blockedBy: "images" });
    expect(parseQueuedSendReceipt({ ok: true, queued: true, queueId: "q2", threadId: "t1", blockedBy: "busy", reason: "capacity", why: "  All slots are busy  " }))
      .toEqual({ queueId: "q2", threadId: "t1", blockedBy: "busy", reason: "capacity", why: "All slots are busy" });
    expect(parseQueuedSendReceipt({ ok: true, queued: true, queueId: "q3", threadId: "t1", blockedBy: "unknown", why: "   " }))
      .toEqual({ queueId: "q3", threadId: "t1" });
    expect(parseQueuedSendReceipt({ ok: true, message: { id: "m1" }, threadId: "t1" })).toBeNull();
  });

  it("parses steer receipts for steered messages and still-queued reasons", () => {
    expect(parseSteerReceipt({ steered: true, threadId: "t1", messages: [{ id: "m1" }], queueIds: ["q1"] }))
      .toEqual({ kind: "steered", threadId: "t1", messages: [{ id: "m1" }], queueIds: ["q1"] });
    expect(parseSteerReceipt({ ok: true, queued: true, blockedBy: "busy" }))
      .toEqual({ kind: "queued", blockedBy: "busy" });
    expect(parseSteerReceipt({ ok: true, queued: true, blockedBy: "images", why: "Wait for current turn" }))
      .toEqual({ kind: "queued", blockedBy: "images", why: "Wait for current turn" });
    expect(parseSteerReceipt({ ok: true, queued: true })).toEqual({ kind: "queued" });
    expect(parseSteerReceipt(null)).toEqual({ kind: "none" });
  });

  it("prioritizes server why over blockedBy and stays quiet when no reason is given", () => {
    expect(queueNoticeFor({ blockedBy: "images", why: "Custom wait reason" })).toEqual({
      kind: "note",
      botName: null,
      text: "Custom wait reason",
    });
    expect(queueNoticeFor({ blockedBy: "images" })).toEqual({ kind: "steer-images", botName: null });
    expect(queueNoticeFor({ blockedBy: "busy" })).toEqual({ kind: "steer-busy", botName: null });
    expect(queueNoticeFor({})).toBeNull();
  });

  it("preserves user text and replyToId in pendingQueued on 202 queued sends and notifies only when blocked or steered", () => {
    const dispatch = vi.fn();
    const notify = vi.fn();
    const result = handleSendReceipt(
      { ok: true, queued: true, queueId: "q1", threadId: "t1", blockedBy: "busy" },
      { sendId: "s1", text: "keep every word", replyToId: "m-prev", notifyQueued: true },
      dispatch,
      notify,
    );
    expect(result).toBe("queued");
    expect(dispatch).toHaveBeenCalledWith({ type: "optimisticMessageRemoved", threadId: "t1", sendId: "s1" });
    expect(dispatch).toHaveBeenCalledWith({
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "keep every word",
      replyToId: "m-prev",
      blockedBy: "busy",
    });
    expect(notify).toHaveBeenCalledWith({ kind: "steer-busy", botName: null });
  });

  it("handles steer receipts uniformly for both steered and held responses", () => {
    const dispatch = vi.fn();
    const notify = vi.fn();
    handleSteerReceipt({ ok: true, queued: true, blockedBy: "busy" }, dispatch, notify);
    expect(dispatch).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith({ kind: "steer-busy", botName: null });

    notify.mockClear();
    handleSteerReceipt({ steered: true, threadId: "t1", messages: [{ id: "m2" }], queueIds: ["q2"] }, dispatch, notify);
    expect(dispatch).toHaveBeenCalledWith({ type: "messageAdded", threadId: "t1", message: { id: "m2" } });
    expect(dispatch).toHaveBeenCalledWith({ type: "consumePendingQueued", threadId: "t1", queueId: "q2" });
    expect(notify).not.toHaveBeenCalled();
  });
});
