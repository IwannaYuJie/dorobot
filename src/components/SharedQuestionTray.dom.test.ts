// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import type { BotExchangeEntry } from "@/lib/bot-exchanges";
import { setLocale } from "@/lib/i18n";
import type { LiveFrameListener } from "@/lib/live-events";
import { collectSharedQuestionRefs, isEligibleSharedQuestionMessage } from "@/lib/shared-question-refs";
import type { Bot, Group, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  listeners: new Set<LiveFrameListener>(),
  bots: [] as Bot[],
  groups: [] as Group[],
}));

vi.mock("@/state/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/api")>(),
  api: fixture.api,
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: { ...original.initialState, bots: fixture.bots, groups: fixture.groups },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreSelector: (select: (state: unknown) => unknown) => select({ bots: fixture.bots, groups: fixture.groups }),
  useOptionalStoreSelector: (select: (state: unknown) => unknown) => select({ bots: fixture.bots, groups: fixture.groups }),
  useOptionalStoreDispatch: () => fixture.dispatch,
}));
vi.mock("@/lib/live-events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/live-events")>(),
  listenLiveFrames: (listener: LiveFrameListener) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  },
}));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("./Avatar", () => ({
  BotAvatar: ({ bot }: { bot: { name: string } }) => createElement("span", { "data-avatar": bot.name }),
}));

import { SharedQuestionTray } from "./SharedQuestionTray";

const makeBot = (id: string, name: string, threadId: string, messages: Message[] = []): Bot => ({
  id,
  name,
  threadId,
  color: "teal",
  title: "",
  description: "",
  notifications: true,
  unread: false,
  messages,
  tasks: [{ threadId, title: name, createdAt: 1 }],
  modelSelection: { instanceId: "fake", model: "test" },
} as unknown as Bot);

const questionMessage = (extraCard: Partial<NonNullable<Message["card"]>> = {}, extra: Partial<Message> = {}): Message => ({
  id: "msg-q1",
  role: "bot",
  kind: "options",
  at: 1_000,
  card: {
    title: "Choose format",
    subtitle: "Which format do you prefer?",
    options: ["CSV", "JSON"],
    requestId: "pick-1",
    requestType: "question",
    ...extraCard,
  },
  ...extra,
} as unknown as Message);

const activeExchange = (extra: Partial<BotExchangeEntry> = {}): BotExchangeEntry => ({
  id: "asg-1",
  asker: { botId: "chief", name: "Chief" },
  helper: { botId: "spec", name: "Analyst" },
  threadId: "spec-work-1",
  state: "needs-you",
  waitReason: "person",
  createdAt: 1_000,
  questionRefs: [{ requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" }],
  ...extra,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("zh");
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.listeners.clear();
  fixture.bots = [
    makeBot("chief", "Chief", "chief-main"),
    makeBot("spec", "Analyst", "spec-work-1"),
  ];
  fixture.groups = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
};

const emit = (frame: ServerFrame) => flushSync(() => {
  for (const listener of fixture.listeners) listener.onFrame(frame);
});

describe("shared question reference filtering", () => {
  it("deduplicates by (originThreadId, requestId) and skips current thread, group threads, and ended exchanges", () => {
    const groups = [{ id: "g1", threadId: "room-1", tasks: [{ threadId: "room-2" }] }] as unknown as Group[];
    const items = collectSharedQuestionRefs(
      [
        activeExchange({
          questionRefs: [
            { requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" },
            { requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" },
            { requestId: "pick-self", originThreadId: "chief-main", messageId: "msg-self" },
            { requestId: "pick-room", originThreadId: "room-2", messageId: "msg-room" },
          ],
        }),
        activeExchange({
          id: "asg-done",
          state: "answered",
          questionRefs: [{ requestId: "pick-done", originThreadId: "spec-work-2", messageId: "msg-done" }],
        }),
      ],
      "chief-main",
      groups,
    );
    expect(items.map((item) => item.key)).toEqual(["spec-work-1:pick-1"]);
  });

  it("admits only open plain personal question cards and rejects approvals, inbox copies, and settled cards", () => {
    const ref = { requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" };
    expect(isEligibleSharedQuestionMessage(questionMessage(), ref)).toBe(true);
    expect(isEligibleSharedQuestionMessage(questionMessage({ tool: "Bash", requestType: "permission" }), ref)).toBe(false);
    expect(isEligibleSharedQuestionMessage(questionMessage({}, { inbox: { kind: "ask", from: { name: "Analyst" } } as Message["inbox"] }), ref)).toBe(false);
    expect(isEligibleSharedQuestionMessage(questionMessage({ answered: "answer", answeredText: "CSV" }), ref)).toBe(false);
    expect(isEligibleSharedQuestionMessage(questionMessage({ answered: "answer", answeredBy: { kind: "bot", name: "Chief" } }), ref)).toBe(false);
    expect(isEligibleSharedQuestionMessage(questionMessage({ requestId: "other-req" }), ref)).toBe(false);
  });
});

describe("SharedQuestionTray", () => {
  it("fetches the original card via ?around=, answers directly against originThreadId, and offers jump to origin task", async () => {
    fixture.api.mockResolvedValue({ messages: [questionMessage()] });
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [activeExchange()],
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();

    expect(fixture.api).toHaveBeenCalledWith(
      "/api/threads/spec-work-1/messages?around=msg-q1",
      expect.objectContaining({ background: true }),
    );
    expect(host.querySelector('[data-shared-question-key="spec-work-1:pick-1"]')).not.toBeNull();
    expect(host.textContent).toContain("Which format do you prefer?");

    // Jump to origin task link opens origin thread and focuses the original card
    const originBtn = host.querySelector<HTMLButtonElement>('button[aria-label="打开 Analyst 的原任务"]')!;
    expect(originBtn.textContent).toContain("回原任务");
    flushSync(() => originBtn.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "focusMessage", threadId: "spec-work-1", messageId: "msg-q1" }));

    // Answering targets originThreadId directly via decideRequest
    const csvBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-ask-choice]")).find((btn) => btn.textContent?.includes("CSV"))!;
    flushSync(() => csvBtn.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "decideRequest",
      threadId: "spec-work-1",
      requestId: "pick-1",
      behavior: "answer",
      message: "CSV",
    }));
  });

  it("collapses immediately on both ends when message.patch marks the card answered or message.deleted removes it", async () => {
    const refresh = vi.fn();
    fixture.api.mockResolvedValue({ messages: [questionMessage()] });
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [activeExchange()],
      currentThreadId: "chief-main",
      onRefreshJob: refresh,
    })));
    await settle();
    expect(host.querySelector("[data-shared-question-tray]")).not.toBeNull();

    emit({
      kind: "message.patch",
      threadId: "spec-work-1",
      message: questionMessage({ answered: "answer", answeredText: "CSV" }),
    } as unknown as ServerFrame);
    expect(host.querySelector("[data-shared-question-tray]")).toBeNull();
    expect(refresh).toHaveBeenCalled();

    // Fresh open card deleted on origin thread -> also collapses and refreshes job
    refresh.mockClear();
    fixture.api.mockResolvedValue({ messages: [questionMessage({ requestId: "pick-2" }, { id: "msg-q2" })] });
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [activeExchange({ questionRefs: [{ requestId: "pick-2", originThreadId: "spec-work-1", messageId: "msg-q2" }] })],
      currentThreadId: "chief-main",
      onRefreshJob: refresh,
    })));
    await settle();
    expect(host.querySelector('[data-shared-question-key="spec-work-1:pick-2"]')).not.toBeNull();

    emit({
      kind: "message.deleted",
      threadId: "spec-work-1",
      messageId: "msg-q2",
      relinkedChildren: [],
      activeLeafId: null,
    } as unknown as ServerFrame);
    expect(host.querySelector("[data-shared-question-tray]")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("refreshes the origin card on answer error: collapses if concurrently settled, keeps open card on transient failure", async () => {
    const refresh = vi.fn();
    let triggerError: (() => void) | undefined;
    fixture.dispatch.mockImplementation((action: { type: string; onError?: () => void }) => {
      if (action.type === "decideRequest") triggerError = action.onError;
    });
    fixture.api
      .mockResolvedValueOnce({ messages: [questionMessage()] })
      .mockResolvedValueOnce({ messages: [questionMessage()] })
      .mockResolvedValueOnce({ messages: [questionMessage({ answered: "answer", answeredText: "JSON" })] });

    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [activeExchange()],
      currentThreadId: "chief-main",
      onRefreshJob: refresh,
    })));
    await settle();

    // Transient failure: original card is still open, so card stays visible with error for retry
    const csvBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-ask-choice]")).find((btn) => btn.textContent?.includes("CSV"))!;
    flushSync(() => csvBtn.click());
    flushSync(() => triggerError?.());
    await settle();
    expect(host.querySelector("[data-shared-question-tray]")).not.toBeNull();
    expect(host.querySelector("[role=alert]")).not.toBeNull();

    // Concurrent answer on the specialist side: re-read sees settled card and collapses immediately
    const retryBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-ask-choice]")).find((btn) => btn.textContent?.includes("CSV"))!;
    flushSync(() => retryBtn.click());
    flushSync(() => triggerError?.());
    await settle();
    expect(host.querySelector("[data-shared-question-tray]")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("renders nothing for waitReason=person when questionRefs is absent (e.g. tool approval)", async () => {
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [activeExchange({ questionRefs: undefined })],
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();
    expect(host.querySelector("[data-shared-question-tray]")).toBeNull();
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("completes all concurrent question fetches without aborting or skipping B when A resolves first", async () => {
    let resolveA!: (value: { messages: Message[] }) => void;
    let resolveB!: (value: { messages: Message[] }) => void;
    let signalB: AbortSignal | undefined;
    fixture.api.mockImplementation((path: string, init?: { signal?: AbortSignal }) => {
      if (path.includes("msg-q1")) {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      if (path.includes("msg-q2")) {
        signalB = init?.signal;
        return new Promise((resolve) => { resolveB = resolve; });
      }
      return Promise.resolve({ messages: [] });
    });

    const exchanges = [
      activeExchange({
        id: "asg-a",
        threadId: "spec-work-1",
        questionRefs: [{ requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" }],
      }),
      activeExchange({
        id: "asg-b",
        helper: { botId: "spec-b", name: "Reviewer" },
        threadId: "spec-work-2",
        questionRefs: [{ requestId: "pick-2", originThreadId: "spec-work-2", messageId: "msg-q2" }],
      }),
    ];

    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges,
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();
    expect(fixture.api).toHaveBeenCalledTimes(2);

    // Card A returns first and updates cache; card B's in-flight request must NOT be aborted or skipped
    resolveA({ messages: [questionMessage({ subtitle: "Question A" }, { id: "msg-q1" })] });
    await settle();
    expect(host.querySelector('[data-shared-question-key="spec-work-1:pick-1"]')).not.toBeNull();
    expect(signalB?.aborted).toBe(false);

    // Card B returns next and becomes available in the tray pager
    resolveB({ messages: [questionMessage({ requestId: "pick-2", subtitle: "Question B" }, { id: "msg-q2" })] });
    await settle();
    expect(host.textContent).toContain("1 / 2");

    const nextBtn = host.querySelector<HTMLButtonElement>('button[aria-label="下一条待答"]')!;
    flushSync(() => nextBtn.click());
    expect(host.querySelector('[data-shared-question-key="spec-work-2:pick-2"]')).not.toBeNull();
    expect(host.textContent).toContain("Question B");
  });

  it("aborts only a removed card's in-flight fetch while letting remaining cards finish, and fetches cleanly if re-added", async () => {
    let resolveA!: (value: { messages: Message[] }) => void;
    let resolveB2!: (value: { messages: Message[] }) => void;
    let signalA: AbortSignal | undefined;
    let signalB1: AbortSignal | undefined;
    let bCalls = 0;

    fixture.api.mockImplementation((path: string, init?: { signal?: AbortSignal }) => {
      if (path.includes("msg-q1")) {
        signalA = init?.signal;
        return new Promise((resolve) => { resolveA = resolve; });
      }
      if (path.includes("msg-q2")) {
        bCalls += 1;
        if (bCalls === 1) {
          signalB1 = init?.signal;
          return new Promise(() => {});
        }
        return new Promise((resolve) => { resolveB2 = resolve; });
      }
      return Promise.resolve({ messages: [] });
    });

    const exA = activeExchange({
      id: "asg-a",
      threadId: "spec-work-1",
      questionRefs: [{ requestId: "pick-1", originThreadId: "spec-work-1", messageId: "msg-q1" }],
    });
    const exB = activeExchange({
      id: "asg-b",
      threadId: "spec-work-2",
      questionRefs: [{ requestId: "pick-2", originThreadId: "spec-work-2", messageId: "msg-q2" }],
    });

    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [exA, exB],
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();

    // Remove B while both are in-flight -> B1 aborts, A stays alive
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [exA],
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();
    expect(signalB1?.aborted).toBe(true);
    expect(signalA?.aborted).toBe(false);

    resolveA({ messages: [questionMessage({ subtitle: "Question A" }, { id: "msg-q1" })] });
    await settle();
    expect(host.querySelector('[data-shared-question-key="spec-work-1:pick-1"]')).not.toBeNull();

    // Re-add B -> starts a clean second request and displays once resolved
    flushSync(() => root.render(createElement(SharedQuestionTray, {
      exchanges: [exA, exB],
      currentThreadId: "chief-main",
      onRefreshJob: vi.fn(),
    })));
    await settle();
    expect(bCalls).toBe(2);
    resolveB2({ messages: [questionMessage({ requestId: "pick-2", subtitle: "Question B reloaded" }, { id: "msg-q2" })] });
    await settle();
    expect(host.textContent).toContain("1 / 2");
  });
});
