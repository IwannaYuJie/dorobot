// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { JobNodeRead, JobRead } from "@/lib/bot-exchanges";
import type { LiveFrameListener } from "@/lib/live-events";
import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  load: vi.fn(),
  dispatch: null as ReturnType<typeof vi.fn> | null,
  listeners: new Set<LiveFrameListener>(),
}));
const bot = (id: string, name: string, threadId: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId, name, title: "", description: "", notifications: true, color: "blue", unread: false, messages: [],
  modelSelection: { instanceId: "fake", model: "test" }, ...extra,
} as Bot);
const asked: Message = { id: "p1", role: "user", kind: "text", text: "Get the numbers", at: 5_000 };
const pepper = bot("pepper", "Pepper", "chat-1", { messages: [asked] });
const helper = bot("engineer", "Engineer", "engineer-main");
const designer = bot("designer", "Designer", "designer-main");
const reviewer = bot("reviewer", "Reviewer", "reviewer-main");
vi.mock("@/state/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/api")>(), api: fixture.api }));
vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreSelector: (select: (state: unknown) => unknown) => select({ bots: [pepper, helper, designer, reviewer] }),
  useOptionalStoreDispatch: () => fixture.dispatch,
}));
vi.mock("@/state/message-history", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/message-history")>(), loadFullThread: fixture.load,
}));
vi.mock("@/lib/live-events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/live-events")>(),
  listenLiveFrames: (listener: LiveFrameListener) => { fixture.listeners.add(listener); return () => fixture.listeners.delete(listener); },
}));
vi.mock("./Avatar", () => ({
  BotAvatar: ({ bot: shown }: { bot: Bot }) => createElement("span", { "data-avatar": shown.id }),
  InitialsAvatar: ({ initials }: { initials: string }) => createElement("span", { "data-avatar": initials }),
}));
import { ApiError } from "@/state/api";
import { BotExchangeLine, jumpToJobLine } from "./BotExchangeLine";
import { HandoffExchangeHost } from "./HandoffExchange";

const root = (): JobNodeRead => ({ id: "root", botId: "pepper", botName: "Pepper", threadId: "chat-1", status: "running", reply: "required", createdAt: 5_100 });
const handoff = (extra: Partial<JobNodeRead> = {}): JobNodeRead => ({
  id: "h1", parentId: "root", botId: "engineer", botName: "Engineer", threadId: "work-1", status: "running", reply: "required",
  createdAt: 10_000, ...extra,
});
const job = (nodes: JobNodeRead[], version = "v1", needsInput: Array<{ id: string }> = []) => ({ since: 5_000, version, nodes, needsInput });

/** The job the server answers, by request: `GET .../job…` reads it, `POST .../stop` answers with `stop`. */
let current: JobRead = job([root(), handoff()]);
let stop: () => unknown = () => ({ ok: true, outcome: "stopped" });
const reads = () => fixture.api.mock.calls.filter(([path]) => String(path).includes("/job") && !String(path).endsWith("/stop"));
const stops = () => fixture.api.mock.calls.filter(([path]) => String(path).endsWith("/stop"));

let host: HTMLDivElement;
let view: Root;

beforeEach(() => {
  setLocale("en");
  fixture.listeners.clear();
  fixture.load.mockReset();
  fixture.api.mockReset();
  fixture.dispatch = null;
  pepper.messages = [asked];
  pepper.hasMore = undefined;
  current = job([root(), handoff()]);
  stop = () => ({ ok: true, outcome: "stopped" });
  fixture.api.mockImplementation(async (path: string, init?: { method?: string; signal?: AbortSignal }) => {
    if (path.endsWith("/stop")) return stop();
    // A held read is answered when the job changes; a test changes it and answers by rendering again.
    if (path.includes("wait=")) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    return current;
  });
  if (typeof globalThis.ResizeObserver === "undefined") {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  }
  host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  flushSync(() => view.unmount());
  document.body.replaceChildren();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
};
const render = (shown: Bot = { ...pepper, busy: true }, passBotId = true) => flushSync(() => view.render(createElement(HandoffExchangeHost, {
  bot: shown,
  children: createElement("main", { "data-chat": "" }, createElement(BotExchangeLine, passBotId ? { botId: shown.id, threadId: shown.threadId } : {}), createElement("textarea")),
})));
const line = () => host.querySelector<HTMLButtonElement>("[data-bot-exchange]");
const summary = () => host.querySelector<HTMLButtonElement>("[data-bot-exchange-summary]");
const popover = () => host.querySelector<HTMLDivElement>("[data-bot-exchange-popover]");
const status = () => host.querySelector("[data-bot-exchange-status]");
const stopButton = () => host.querySelector<HTMLButtonElement>("[data-bot-exchange-stop]");

async function openExchange() {
  render();
  await settle();
  flushSync(() => line()!.click());
  await settle();
}

describe("the bot exchange line", () => {
  it("folds active temporary access into the summary pill and binds revoke to the assignment thread, never the helper's current chat", async () => {
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: ["sample-host"], expiresAt: Date.now() + 60_000 } }] as Bot["tasks"];
    try {
      render();
      await settle();
      // Default collapsed: single summary pill with subtle grant count, no flat yellow bar outside
      expect(summary()).not.toBeNull();
      expect(summary()!.querySelector("[data-bot-exchange-grants-badge]")!.textContent).toBe("1 access");
      expect(host.querySelector("[data-tool-grant]")).toBeNull();

      flushSync(() => summary()!.click());
      const revoke = host.querySelector<HTMLButtonElement>("[data-tool-grant-revoke]")!;
      expect(revoke.textContent).toBe("Revoke now");
      flushSync(() => revoke.click());
      await settle();
      expect(fixture.api).toHaveBeenCalledWith("/api/bots/engineer/tasks/work-1/tool-grant/revoke", { method: "POST" });
      expect(host.querySelector("[data-tool-grant]")).toBeNull();
      // With 1 exchange remaining and 0 grants left, collapses back to the plain single-exchange pill
      expect(summary()).toBeNull();
      expect(line()!.getAttribute("data-bot-exchange")).toBe("h1");
    } finally { delete helper.tasks; }
  });

  it("merges 3 exchanges + 3 grants into one folded summary pill, expands both sections, and preserves details & exchange navigation", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", threadId: "work-1", createdAt: now - 120_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", threadId: "work-2", createdAt: now - 90_000 }),
      handoff({ id: "h3", botId: "reviewer", botName: "Reviewer", threadId: "work-3", createdAt: now - 60_000 }),
    ]);
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:h3-autodl:inspect_board"], targets: ["autodl-gpu"], expiresAt: now + 41 * 60_000 } }] as Bot["tasks"];
    designer.tasks = [{ threadId: "work-2", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:tavily:tavily_search"], targets: [], expiresAt: now + 120 * 60_000 } }] as Bot["tasks"];
    reviewer.tasks = [{ threadId: "work-3", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:tavily:tavily_extract"], targets: [], expiresAt: now + 120 * 60_000 } }] as Bot["tasks"];
    try {
      render();
      await settle();
      expect(summary()).not.toBeNull();
      expect(summary()!.textContent).toContain("3 个协作进行中 · Engineer、Designer 等");
      expect(summary()!.querySelector("[data-bot-exchange-grants-badge]")!.textContent).toBe("3 项权限");
      expect(host.querySelectorAll("[data-tool-grant]")).toHaveLength(0);

      flushSync(() => summary()!.click());
      expect(popover()).not.toBeNull();
      expect(host.querySelectorAll("[data-bot-exchange]")).toHaveLength(3);
      expect(host.querySelector("[data-tool-grants-section]")).not.toBeNull();
      const grantRows = host.querySelectorAll("[data-tool-grant]");
      expect(grantRows).toHaveLength(3);
      expect(grantRows[0]!.textContent).toContain("Engineer");
      expect(grantRows[0]!.textContent).toContain("H3-AUTODL");
      expect(grantRows[0]!.textContent).toContain("剩余 41 分钟");

      // Expand details on the first grant row
      flushSync(() => grantRows[0]!.querySelector<HTMLButtonElement>("[data-tool-grant-toggle]")!.click());
      const details = grantRows[0]!.querySelector("[data-tool-grant-details]")!;
      expect(details.textContent).toContain("来自Pepper · 仅限本次任务");
      expect(details.textContent).toContain("autodl-gpu");
      expect(details.textContent).toContain("mcp:h3-autodl:inspect_board");
      expect(details.textContent).toContain("无法撤销");
    } finally {
      delete helper.tasks;
      delete designer.tasks;
      delete reviewer.tasks;
    }
  });

  it("lists unmatched active grants alongside matched exchange grants without duplication", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", threadId: "work-1", createdAt: now - 60_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", threadId: "work-2", status: "completed", finishedAt: now - 10_000, createdAt: now - 50_000 }),
    ]);
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: ["node-a"], expiresAt: now + 30 * 60_000 } }] as Bot["tasks"];
    designer.tasks = [{ threadId: "work-2", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:tavily:tavily_search"], targets: [], expiresAt: now + 45 * 60_000 } }] as Bot["tasks"];
    reviewer.tasks = [{ threadId: "work-orphan", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:pansou:pansou_search"], targets: [], expiresAt: now + 15 * 60_000 } }] as Bot["tasks"];
    try {
      render();
      await settle();
      expect(summary()!.querySelector("[data-bot-exchange-grants-badge]")!.textContent).toBe("3 项权限");
      flushSync(() => summary()!.click());
      expect(host.querySelectorAll("[data-bot-exchange]")).toHaveLength(1);
      const keys = Array.from(host.querySelectorAll("[data-tool-grant]")).map((el) => el.getAttribute("data-tool-grant-key"));
      expect(keys).toEqual(["engineer:work-1", "reviewer:work-orphan", "designer:work-2"]);
    } finally {
      delete helper.tasks;
      delete designer.tasks;
      delete reviewer.tasks;
    }
  });

  it("renders a single foldable pill when 0 exchanges remain but unexpired grants exist, and disappears after all are revoked", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([root()]);
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:h3-autodl:inspect_board"], targets: [], expiresAt: now + 20 * 60_000 } }] as Bot["tasks"];
    designer.tasks = [{ threadId: "work-2", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:tavily:tavily_search"], targets: [], expiresAt: now + 50 * 60_000 } }] as Bot["tasks"];
    try {
      render({ ...pepper, busy: false });
      await settle();
      expect(summary()).not.toBeNull();
      expect(summary()!.textContent).toBe("2 项临时权限 · Engineer、Designer");
      expect(host.querySelector("[data-tool-grant]")).toBeNull();

      flushSync(() => summary()!.click());
      expect(host.querySelectorAll("[data-bot-exchange]")).toHaveLength(0);
      expect(host.querySelectorAll("[data-tool-grant]")).toHaveLength(2);

      // Revoke first grant
      flushSync(() => host.querySelectorAll<HTMLButtonElement>("[data-tool-grant-revoke]")[0]!.click());
      await settle();
      expect(fixture.api).toHaveBeenCalledWith("/api/bots/engineer/tasks/work-1/tool-grant/revoke", { method: "POST" });
      expect(host.querySelectorAll("[data-tool-grant]")).toHaveLength(1);
      expect(summary()!.textContent).toBe("1 项临时权限 · Designer");

      // Revoke last grant -> double zero renders nothing
      flushSync(() => host.querySelectorAll<HTMLButtonElement>("[data-tool-grant-revoke]")[0]!.click());
      await settle();
      expect(fixture.api).toHaveBeenCalledWith("/api/bots/designer/tasks/work-2/tool-grant/revoke", { method: "POST" });
      expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
    } finally {
      delete helper.tasks;
      delete designer.tasks;
    }
  });

  it("folds the current thread's own temporary grant into the single pill when 0 exchanges are active", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([]);
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: ["node-1"], expiresAt: now + 15 * 60_000 } }] as Bot["tasks"];
    try {
      render({ ...helper, threadId: "work-1", busy: false });
      await settle();
      expect(summary()).not.toBeNull();
      expect(summary()!.textContent).toBe("1 项临时权限 · Engineer");
      flushSync(() => summary()!.click());
      expect(host.querySelectorAll("[data-tool-grant]")).toHaveLength(1);
      expect(host.querySelector("[data-tool-grant]")!.textContent).toContain("VPS · 剩余 15 分钟");
    } finally { delete helper.tasks; }
  });

  it("renders nothing when 0 exchanges exist and all grants are already expired, and drops grants automatically on expiry", async () => {
    vi.useFakeTimers();
    const base = 1_700_000_000_000;
    vi.setSystemTime(base);
    current = job([root()]);
    helper.tasks = [{ threadId: "work-expired", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: [], expiresAt: base - 1_000 } }] as Bot["tasks"];
    try {
      render({ ...pepper, busy: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();

      // Add a grant expiring in 60s, verify it shows and disappears on expiry
      helper.tasks = [{ threadId: "work-soon", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: [], expiresAt: base + 60_000 } }] as Bot["tasks"];
      render({ ...pepper, busy: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(summary()).not.toBeNull();

      flushSync(() => { vi.advanceTimersByTime(60_000); });
      expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
    } finally { delete helper.tasks; }
  });

  it("suppresses duplicate revoke clicks, shows an inline error on failure, and succeeds on retry inside the merged popover", async () => {
    const now = Date.now();
    current = job([root()]);
    helper.tasks = [{ threadId: "work-1", title: "", createdAt: 0, openedBy: { botId: "pepper", name: "Pepper", threadId: "chat-1", at: 0 }, toolGrant: { allow: ["mcp:vps:host_info"], targets: [], expiresAt: now + 120_000 } }] as Bot["tasks"];
    let revokeAttempts = 0;
    fixture.api.mockImplementation(async (reqPath: string, init?: { signal?: AbortSignal }) => {
      if (reqPath.endsWith("/tool-grant/revoke")) {
        revokeAttempts += 1;
        if (revokeAttempts === 1) throw new Error("network");
        return { ok: true };
      }
      if (reqPath.includes("wait=")) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      return current;
    });
    try {
      render({ ...pepper, busy: false });
      await settle();
      flushSync(() => summary()!.click());
      const btn = () => host.querySelector<HTMLButtonElement>("[data-tool-grant-revoke]")!;
      flushSync(() => { btn().click(); btn().click(); });
      expect(revokeAttempts).toBe(1);
      await settle();
      expect(host.querySelector("[role=alert]")!.textContent).toContain("Try again");
      flushSync(() => btn().click());
      await settle();
      expect(revokeAttempts).toBe(2);
      expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
    } finally { delete helper.tasks; }
  });

  it("reads the job from the person's latest message, hides chief prefix for direct delegation, and holds the next read while the bots work", async () => {
    render();
    await settle();
    expect(reads()[0]![0]).toBe("/api/threads/chat-1/job?since=5000");
    expect(reads()[1]![0]).toBe("/api/threads/chat-1/job?since=5000&wait=25000&version=v1");
    expect(summary()).toBeNull();
    expect(line()!.textContent).toBe("Engineer·working…");
    expect(line()!.getAttribute("aria-label")).toBe("Open Engineer's exchange · working…");
    expect(host.querySelector("[data-bot-exchange-line]")!.getAttribute("role")).toBe("status");
  });

  it.each([
    [{ status: "queued" }, "asking…"],
    [{ status: "needs_input" }, "needs you"],
    [{ status: "waiting" }, "Waiting for results…"],
  ] as const)("shows %o as %s", async (record, text) => {
    current = job([root(), handoff(record)]);
    render();
    await settle();
    expect(line()!.textContent).toBe(`Engineer·${text}`);
    expect(line()!.title).toBe(`Engineer · ${text}`);
    expect(line()!.getAttribute("aria-label")).toBe(`Open Engineer's exchange · ${text}`);
  });

  it("only shows the actual helper after a scheduled wake-up with an external parent", async () => {
    current = {
      ...job([{ ...root(), parentId: "scheduler", status: "waiting" }, handoff()]),
      roots: ["root"], threadId: "chat-1",
    };
    render();
    await settle();
    expect(summary()).toBeNull();
    expect(line()!.title).toBe("Engineer · working…");
    expect(line()!.querySelectorAll("[data-avatar]")).toHaveLength(1);
  });

  it("shows only the downstream reviewer in the assigned engineer's own thread", async () => {
    const downstream = handoff({ id: "h2", parentId: "h1", botId: "reviewer", botName: "Reviewer", threadId: "work-2" });
    current = { ...job([handoff({ status: "waiting" }), downstream]), roots: ["h1"], threadId: "work-1" };
    render({ ...helper, threadId: "work-1", busy: true });
    await settle();
    expect(summary()).toBeNull();
    expect(line()!.title).toBe("Reviewer · working…");
  });

  it("goes quiet once the bots are done: one read, nothing held, and no line left", async () => {
    current = job([{ ...root(), status: "completed" }, handoff({ status: "completed", finishedAt: 52_000 })]);
    render({ ...pepper, busy: false });
    await settle();
    expect(reads()).toHaveLength(1);
    expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
  });

  it.each([
    [{ status: "completed", finishedAt: 52_000 }],
    [{ status: "cancelled", outcome: "stopped", finishedAt: 22_000 }],
    [{ status: "failed", outcome: "expired", finishedAt: 70_000 }],
    [{ status: "failed", outcome: "error", finishedAt: 13_000 }],
  ] as const)("drops an exchange from the line once it ends (%o), keeping the open ones", async (record) => {
    current = job([root(), handoff({ id: "h0", createdAt: 9_000, ...record }), handoff()]);
    render();
    await settle();
    expect(Array.from(host.querySelectorAll("[data-bot-exchange]")).map((chip) => chip.getAttribute("data-bot-exchange"))).toEqual(["h1"]);
  });

  it("takes a chip off the line when its exchange ends, and the line with it once none is open", async () => {
    fixture.load.mockResolvedValue({ messages: [], activeLeafId: null });
    await openExchange();
    current = job([root(), handoff({ status: "cancelled", outcome: "stopped", finishedAt: 22_000 })], "v2");
    flushSync(() => stopButton()!.click());
    await settle();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-exchange-back]")!.click());
    expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
  });

  it("keeps reading while a hand-off that waits for no answer runs after its asker went idle, and drops it when it ends", async () => {
    current = job([{ ...root(), status: "completed" }, handoff({ reply: "none" })]);
    let answer: (value: unknown) => void = () => {};
    fixture.api.mockImplementation(async (path: string) => path.includes("wait=") ? new Promise((resolve) => { answer = resolve; }) : current);
    render({ ...pepper, busy: false });
    await settle();
    expect(line()!.getAttribute("data-state")).toBe("working");
    expect(reads()[1]![0]).toContain("wait=25000");
    answer(job([{ ...root(), status: "completed" }, handoff({ reply: "none", status: "completed", finishedAt: 40_000 })], "v2"));
    await settle();
    expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
  });

  it("shows nothing when no bot handed anything on", async () => {
    current = job([root()]);
    render();
    await settle();
    expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
  });
});

describe("collapsed multi-exchange summary and popover", () => {
  it("tracks a nested wait through resume and completion, releasing the expanded timer and final held read", async () => {
    setLocale("zh");
    const lead = handoff({ botName: "Project Lead", status: "waiting" });
    const web = handoff({ id: "h2", parentId: "h1", botId: "designer", botName: "设计师", threadId: "work-2", createdAt: 20_000 });
    const snapshot = (version: string, state: JobNodeRead["status"], done = false): JobRead => ({
      ...job([root(), { ...lead, status: state }, done ? { ...web, status: "completed", finishedAt: 30_000 } : web], version),
      threadId: "chat-1", roots: ["root"],
    });
    current = snapshot("v1", "waiting");
    let answer: (value: JobRead) => void = () => { throw new Error("No held read"); };
    fixture.api.mockImplementation(async (path: string) => path.includes("wait=") ? new Promise<JobRead>((resolve) => { answer = resolve; }) : current);
    render({ ...pepper, busy: false });
    await settle();
    expect(summary()!.textContent).toBe("2 个协作进行中 · Project Lead、设计师");
    expect(summary()!.hasAttribute("data-needs-you")).toBe(false);
    const start = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    flushSync(() => summary()!.click());
    expect(start).toHaveBeenCalledWith(expect.any(Function), 10_000);
    const timer = start.mock.results[start.mock.calls.findIndex(([, ms]) => ms === 10_000)]!.value;
    const rows = host.querySelectorAll<HTMLButtonElement>("[data-bot-exchange]");
    expect(rows[0]!.title).toContain("Project Lead · 等待回传… · 已跑");
    expect(rows[0]!.getAttribute("aria-label")).toBe("打开与 Project Lead 的交流 · 等待回传…");
    expect(rows[0]!.textContent).toContain("等待回传…");
    expect(rows[1]!.title).toContain("Project Lead ⇄ 设计师 · 正在处理…");

    answer(snapshot("v2", "waiting", true));
    await settle();
    expect(popover()).toBeNull();
    expect(summary()).toBeNull();
    expect(clear).toHaveBeenCalledWith(timer);
    expect(line()!.textContent).toBe("Project Lead·等待回传…");
    expect(reads().at(-1)![0]).toContain("wait=25000&version=v2");
    for (const [version, state] of [["v3", "resume"], ["v4", "running"]] as const) {
      answer(snapshot(version, state, true));
      await settle();
      expect(line()!.textContent).toBe("Project Lead·正在处理…");
    }
    const readCount = reads().length;
    answer(snapshot("v5", "completed", true));
    await settle();
    expect(host.querySelector("[data-bot-exchange-line]")).toBeNull();
    expect(reads()).toHaveLength(readCount);
  });

  it("collapses >=2 active exchanges into a single summary pill and opens an upward floating popover on click", async () => {
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", createdAt: 20_000 }),
      handoff({ id: "h3", botId: "reviewer", botName: "Reviewer", createdAt: 30_000 }),
    ]);
    render();
    await settle();

    expect(summary()).not.toBeNull();
    expect(summary()!.getAttribute("aria-expanded")).toBe("false");
    expect(summary()!.getAttribute("type")).toBe("button");
    expect(summary()!.className).toContain("min-h-[38px]");
    expect(summary()!.textContent).toBe("3 active · Engineer, Designer & more");
    expect(popover()).toBeNull();
    expect(host.querySelectorAll("[data-bot-exchange]")).toHaveLength(0);

    flushSync(() => summary()!.click());
    expect(summary()!.getAttribute("aria-expanded")).toBe("true");
    expect(popover()).not.toBeNull();
    expect(popover()!.className).toContain("absolute");
    expect(popover()!.className).toContain("bottom-full");
    expect(popover()!.className).toContain("left-0");
    expect(popover()!.className).toContain("right-0");
    expect(popover()!.className).toContain("mb-1.5");
    expect(popover()!.className).toContain("max-h-[min(40dvh,320px)]");
    expect(popover()!.className).toContain("z-20");
    expect(popover()!.className).toContain("pointer-events-auto");
    expect(Array.from(host.querySelectorAll("[data-bot-exchange]")).map((el) => el.getAttribute("data-bot-exchange"))).toEqual(["h1", "h2", "h3"]);
  });

  it("pins needs-you to the top, highlights the summary pill, and numbers duplicate helpers by createdAt", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", status: "waiting", createdAt: now - 300_000 }),
      handoff({ id: "h2", botId: "engineer", botName: "Engineer", status: "needs_input", createdAt: now - 180_000 }),
      handoff({ id: "h3", botId: "engineer", botName: "Engineer", status: "queued", createdAt: now - 60_000 }),
      handoff({ id: "h4", botId: "designer", botName: "Designer", createdAt: now - 120_000 }),
    ], "v1", [{ id: "h2" }]);
    render();
    await settle();

    expect(summary()!.getAttribute("data-needs-you")).toBe("true");
    expect(summary()!.textContent).toBe("1 项等你确认 · 共 4 个");

    flushSync(() => summary()!.click());
    const rows = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-bot-exchange]"));
    expect(rows.map((r) => r.getAttribute("data-bot-exchange"))).toEqual(["h2", "h1", "h4", "h3"]);
    expect(rows[0]!.getAttribute("data-state")).toBe("needs-you");
    // h2 was created 2nd among Engineer tasks -> #2 even when hoisted to top
    expect(rows[0]!.textContent).toContain("Engineer#2");
    expect(rows[0]!.textContent).toContain("已跑 3m");
    expect(rows[1]!.textContent).toContain("Engineer#1");
    expect(rows[1]!.textContent).toContain("已跑 5m");
    // Unique helper Designer has no #1 badge
    expect(rows[2]!.textContent).not.toContain("#1");
    expect(rows[3]!.textContent).toContain("Engineer#3");
    expect(rows[3]!.textContent).toContain("已跑 1m");
  });

  it("hides chief prefix for direct or unknown-asker delegations while preserving A ⇄ B for nested delegations", async () => {
    current = job([
      root(),
      handoff({ id: "h1", parentId: "root", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      // Nested delegation: Engineer -> Reviewer
      handoff({ id: "h2", parentId: "h1", botId: "reviewer", botName: "Reviewer", createdAt: 20_000 }),
      // Missing parent node -> asker has no botId
      handoff({ id: "h3", parentId: "missing-parent", botId: "designer", botName: "Designer", createdAt: 30_000 }),
    ]);
    render();
    await settle();

    flushSync(() => summary()!.click());
    const r1 = host.querySelector<HTMLButtonElement>('[data-bot-exchange="h1"]')!;
    const r2 = host.querySelector<HTMLButtonElement>('[data-bot-exchange="h2"]')!;
    const r3 = host.querySelector<HTMLButtonElement>('[data-bot-exchange="h3"]')!;

    expect(r1.textContent).not.toContain("Pepper");
    expect(r1.textContent).toContain("Engineer");
    expect(r2.textContent).toContain("Engineer");
    expect(r2.textContent).toContain("Reviewer");
    expect(r2.getAttribute("title")).toContain("Engineer ⇄ Reviewer");
    expect(r3.textContent).not.toContain("A teammate");
    expect(r3.textContent).toContain("Designer");
  });

  it("closes on outside pointerdown without preventing default/propagation, and closes on Escape", async () => {
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", createdAt: 20_000 }),
    ]);
    render();
    await settle();

    // Open and press Escape
    flushSync(() => summary()!.click());
    expect(popover()).not.toBeNull();
    flushSync(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(popover()).toBeNull();
    expect(summary()!.getAttribute("aria-expanded")).toBe("false");

    // Re-open and click outside on textarea: must close AND NOT prevent default or stop propagation
    flushSync(() => summary()!.click());
    expect(popover()).not.toBeNull();
    const textarea = host.querySelector("textarea")!;
    let bubbleReachedHost = false;
    host.addEventListener("pointerdown", () => { bubbleReachedHost = true; }, { once: true });
    const outsideEv = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    flushSync(() => textarea.dispatchEvent(outsideEv));
    expect(popover()).toBeNull();
    expect(outsideEv.defaultPrevented).toBe(false);
    expect(bubbleReachedHost).toBe(true);
  });

  it("automatically closes expanded state when active count drops to <=1", async () => {
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", createdAt: 20_000 }),
    ]);
    let answer: (value: unknown) => void = () => {};
    fixture.api.mockImplementation(async (path: string) => path.includes("wait=") ? new Promise((resolve) => { answer = resolve; }) : current);
    render();
    await settle();

    flushSync(() => summary()!.click());
    expect(popover()).not.toBeNull();

    // Drop to 1 active exchange
    answer(job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", status: "completed", finishedAt: 40_000, createdAt: 20_000 }),
    ], "v2"));
    await settle();
    expect(popover()).toBeNull();
    expect(summary()).toBeNull();
    expect(line()!.getAttribute("data-bot-exchange")).toBe("h1");

    // When a 2nd exchange starts again later, it stays cleanly collapsed (did not remain stuck expanded)
    answer(job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: 10_000 }),
      handoff({ id: "h3", botId: "reviewer", botName: "Reviewer", createdAt: 50_000 }),
    ], "v3"));
    await settle();
    expect(summary()!.getAttribute("aria-expanded")).toBe("false");
    expect(popover()).toBeNull();
  });

  it("starts the 10s elapsed timer only while expanded and clears it on collapse", async () => {
    const startNow = 1_700_000_100_000;
    const setIntSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntSpy = vi.spyOn(globalThis, "clearInterval");
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", createdAt: startNow - 20_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", createdAt: startNow - 10_000 }),
    ]);
    render();
    await settle();

    // Collapsed: no 10s timer created
    expect(setIntSpy.mock.calls.filter(([, ms]) => ms === 10_000)).toHaveLength(0);

    vi.useFakeTimers({ now: startNow });
    const setIntFake = vi.spyOn(globalThis, "setInterval");
    const clearIntFake = vi.spyOn(globalThis, "clearInterval");

    flushSync(() => summary()!.click());
    expect(setIntFake.mock.calls.filter(([, ms]) => ms === 10_000)).toHaveLength(1);
    expect(host.querySelector('[data-bot-exchange="h1"] [data-bot-exchange-elapsed]')!.textContent).toBe("20s");

    flushSync(() => { vi.advanceTimersByTime(10_000); });
    expect(host.querySelector('[data-bot-exchange="h1"] [data-bot-exchange-elapsed]')!.textContent).toBe("30s");

    const clearsBefore = clearIntFake.mock.calls.length;
    flushSync(() => summary()!.click());
    expect(popover()).toBeNull();
    expect(clearIntFake.mock.calls.length).toBeGreaterThan(clearsBefore);
    expect(clearIntSpy).toBeDefined();
  });
});

describe("an opened exchange", () => {
  // The server writes a hand-off's request into the helper's thread as Pepper's line, tagged with the assignment.
  const request = (id: string, text: string, at: number, parentId: string, exchange: string): Message =>
    ({ id, role: "bot", kind: "text", text, at, parentId, from: { botId: "pepper", name: "Pepper", color: "blue" }, roomRequest: { id: exchange, phase: "request" } } as Message);
  const line1: Message = { id: "old", role: "bot", kind: "text", text: "An earlier request's answer", at: 8_000, parentId: null };
  const ask = request("ask", "Count the rows", 10_100, "old", "h1");
  const reply: Message = { id: "reply", role: "bot", kind: "text", text: "There are 12 rows", at: 20_000, parentId: "ask" };
  const later = request("next", "Now the totals", 31_000, "reply", "h0");
  const shown = () => Array.from(host.querySelectorAll("[data-side]")).map((row) => row.textContent);
  const note = () => host.querySelector("[data-exchange-note]")?.textContent;
  async function openOne(id: string) {
    render();
    await settle();
    const sum = summary();
    if (sum) flushSync(() => sum.click());
    flushSync(() => host.querySelector<HTMLButtonElement>(`[data-bot-exchange="${id}"]`)!.click());
    await settle();
  }

  it("shows only that exchange's lines of the helper's thread", async () => {
    fixture.load.mockResolvedValue({ messages: [line1, ask, reply, later], activeLeafId: "next" });
    await openExchange();
    expect(fixture.load).toHaveBeenCalledWith("work-1");
    expect(shown()).toEqual(["PepperCount the rows", "EngineerThere are 12 rows"]);
  });

  it.each([
    ["running", "Engineer is working on it…"],
    ["waiting", "Engineer is waiting for results…"],
  ] as const)("has Stop while the helper is %s and removes it when stopped", async (state, text) => {
    current = job([root(), handoff({ status: state })]);
    fixture.load.mockResolvedValue({ messages: [line1, ask], activeLeafId: "ask" });
    await openExchange();
    expect(shown()).toEqual(["PepperCount the rows"]);
    expect(note()).toBeUndefined();
    expect(status()!.textContent).toContain(text);
    expect(status()!.querySelector("p")!.title).toBe(text);
    expect(stopButton()!.disabled).toBe(false);
    current = job([root(), handoff({ status: "cancelled", outcome: "stopped", finishedAt: 22_000 })], "v2");
    flushSync(() => stopButton()!.click());
    await settle();
    expect(stops().map(([path, init]) => [path, init.method])).toEqual([["/api/threads/chat-1/job/h1/stop", "POST"]]);
    expect(status()!.getAttribute("data-bot-exchange-status")).toBe("stopped");
    expect(status()!.textContent).toBe("Stopped after 12s");
    expect(stopButton()).toBeNull();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("takes an exchange that already ended as done, with no error", async () => {
    fixture.load.mockResolvedValue({ messages: [ask], activeLeafId: "ask" });
    await openExchange();
    stop = () => ({ ok: true, outcome: "already-ended" });
    current = job([root(), handoff({ status: "completed", finishedAt: 52_000 })], "v2");
    flushSync(() => stopButton()!.click());
    await settle();
    expect(status()!.textContent).toBe("Engineer answered in 42s");
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it.each([
    [403, "Only the person who asked can stop this."],
    [404, "This exchange can't be stopped from here."],
    [500, "Couldn't stop it. Check that you're online and try again."],
  ])("says why a stop answered %i was refused, and keeps Stop to try again", async (code, text) => {
    fixture.load.mockResolvedValue({ messages: [ask], activeLeafId: "ask" });
    await openExchange();
    stop = () => { throw new ApiError("refused", code, code === 403 ? { code: "stop_not_yours" } : {}); };
    flushSync(() => stopButton()!.click());
    await settle();
    expect(host.querySelector("[role=alert]")!.textContent).toBe(text);
    expect(stopButton()!.disabled).toBe(false);
  });

  it("keeps two hand-offs to the same thread apart: the one waiting its turn shows none of the running one's lines", async () => {
    // B was handed out 300 ms after A's latest line: a window by time alone would take that line as B's.
    const queued = handoff({ id: "h2", status: "queued", createdAt: 20_300 });
    current = job([root(), handoff(), queued]);
    fixture.load.mockResolvedValue({ messages: [line1, ask, reply], activeLeafId: "reply" });
    await openOne("h2");
    expect(shown()).toEqual([]);
    expect(note()).toBe("Engineer hasn't started on this yet. It's waiting its turn.");
    expect(status()!.textContent).toContain("Pepper is asking Engineer…");
    expect(stopButton()).not.toBeNull();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-exchange-back]")!.click());
    flushSync(() => summary()!.click());
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange="h1"]')!.click());
    await settle();
    expect(shown()).toEqual(["PepperCount the rows", "EngineerThere are 12 rows"]);
  });

  it("gives each of two hand-offs that ran in turn in the same thread only its own lines", async () => {
    const askB = request("ask-b", "Now the totals", 20_400, "reply", "h2");
    const replyB: Message = { id: "reply-b", role: "bot", kind: "text", text: "The totals add up", at: 25_000, parentId: "ask-b" };
    current = job([root(), handoff(), handoff({ id: "h2", status: "queued", createdAt: 20_300 })]);
    fixture.load.mockResolvedValue({ messages: [line1, ask, reply, askB, replyB], activeLeafId: "reply-b" });
    await openOne("h2");
    expect(shown()).toEqual(["PepperNow the totals", "EngineerThe totals add up"]);
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-exchange-back]")!.click());
    flushSync(() => summary()!.click());
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange="h1"]')!.click());
    await settle();
    expect(shown()).toEqual(["PepperCount the rows", "EngineerThere are 12 rows"]);
  });

  it("says so, instead of guessing, when the hand-off's request line is not in the thread", async () => {
    fixture.load.mockResolvedValue({ messages: [line1, reply], activeLeafId: "reply" });
    await openExchange();
    expect(shown()).toEqual([]);
    expect(note()).toBe("It isn't clear which lines of Engineer's conversation belong to this exchange, so none are shown.");
  });
});

describe("1.0.5 projection: live phase elapsed, wait reasons, brief disclosure, auto-fold and fallback", () => {
  it("shows live phase elapsed time, waitReason, expandable brief without step counters, and gently folds when finished", async () => {
    setLocale("zh");
    const base = 1_700_000_000_000;
    vi.useFakeTimers({ now: base });
    let answer: (value: JobRead) => void = () => {};
    current = {
      ...job([
        root(),
        handoff({
          id: "h1",
          status: "queued",
          waitReason: "queue",
          waitDetail: "等待当前并发空位",
          phaseStartedAt: base - 12_000,
          brief: "请检查备份清理逻辑并输出变更清单",
        }),
      ]),
      now: base,
    };
    fixture.api.mockImplementation(async (path: string) =>
      path.includes("wait=") ? new Promise<JobRead>((resolve) => { answer = resolve; }) : current);
    render();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    flushSync(() => {});

    expect(line()!.textContent).toContain("排队中");
    expect(line()!.querySelector("[data-bot-exchange-elapsed]")!.textContent).toBe("12s");
    expect(line()!.textContent).not.toMatch(/步数|步骤|steps/i);

    // Phase timer ticks live every second
    flushSync(() => { vi.advanceTimersByTime(3_000); });
    expect(line()!.querySelector("[data-bot-exchange-elapsed]")!.textContent).toBe("15s");

    // Expand details + brief in place
    const detailsBtn = host.querySelector<HTMLButtonElement>("[data-bot-exchange-details-toggle]")!;
    flushSync(() => detailsBtn.click());
    expect(host.querySelector('[data-bot-exchange-wait-detail="h1"]')!.textContent).toBe("等待当前并发空位");
    const briefToggle = host.querySelector<HTMLButtonElement>('[data-bot-exchange-brief-toggle="h1"]')!;
    flushSync(() => briefToggle.click());
    expect(host.querySelector('[data-bot-exchange-brief="h1"]')!.textContent).toBe("请检查备份清理逻辑并输出变更清单");

    // Task completes -> automatically gently folds into quiet ended pill
    answer({
      ...job([
        { ...root(), status: "completed" },
        handoff({
          id: "h1",
          status: "completed",
          elapsedMs: 28_000,
          finishedAt: base + 16_000,
          brief: "请检查备份清理逻辑并输出变更清单",
          result: "已完成清理方案梳理",
          resultRef: { threadId: "chat-1", id: "h1", phase: "result" },
        }),
      ], "v2"),
      now: base + 16_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    flushSync(() => {});

    expect(popover()).toBeNull();
    const endedPill = host.querySelector<HTMLButtonElement>("[data-bot-exchange-ended-summary]")!;
    expect(endedPill).not.toBeNull();
    expect(endedPill.getAttribute("aria-expanded")).toBe("false");
    expect(endedPill.textContent).toContain("Engineer · 已完成 · 28s");

    // Opening the folded ended pill reveals brief toggle and Jump to result
    flushSync(() => endedPill.click());
    expect(host.querySelector('[data-bot-exchange-jump-result="h1"]')!.textContent).toContain("查看结果");
    expect(host.querySelector('[data-bot-exchange-brief-toggle="h1"]')).not.toBeNull();
  });

  it("falls back to saved brief and result inside HandoffExchangeView when lines are missing, and shows stalled reason", async () => {
    setLocale("zh");
    current = {
      ...job([
        root(),
        handoff({
          id: "h1",
          status: "failed",
          outcome: "stalled",
          outcomeDetail: "连续追问同一问题未获新答复",
          elapsedMs: 19_000,
          brief: "核对上游变更并总结",
          result: "多次追问后已暂停",
          resultRef: { threadId: "chat-1", id: "h1", phase: "result" },
        }),
      ]),
      now: 30_000,
    };
    fixture.load.mockResolvedValue({ messages: [], activeLeafId: null });
    render();
    await settle();

    // Open folded ended pill -> open exchange
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-bot-exchange-ended-summary]")!.click());
    const openBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent === "查看交流")!;
    flushSync(() => openBtn.click());
    await settle();

    const fallback = host.querySelector("[data-exchange-fallback]")!;
    expect(fallback.textContent).toContain("核对上游变更并总结");
    expect(fallback.textContent).toContain("多次追问后已暂停");
    expect(status()!.textContent).toContain("多次追问后已暂停");
    expect(status()!.textContent).toContain("连续追问同一问题未获新答复");
    expect(host.querySelector('[data-bot-exchange-jump-result="h1"]')).not.toBeNull();
  });

  it("does not count requester-decided needs_input exchanges as needs-you in the multi-task summary", async () => {
    setLocale("zh");
    const now = Date.now();
    current = job([
      root(),
      handoff({ id: "h1", botId: "engineer", botName: "Engineer", status: "needs_input", waitReason: "requester", createdAt: now - 60_000 }),
      handoff({ id: "h2", botId: "designer", botName: "Designer", status: "running", createdAt: now - 30_000 }),
    ]);
    fixture.load.mockResolvedValue({ messages: [], activeLeafId: null });
    render();
    await settle();

    expect(summary()!.hasAttribute("data-needs-you")).toBe(false);
    expect(summary()!.textContent).toBe("2 个协作进行中 · Engineer、Designer");

    flushSync(() => summary()!.click());
    const rows = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-bot-exchange]"));
    expect(rows[0]!.getAttribute("data-state")).toBe("waiting");
    expect(rows[0]!.textContent).toContain("等派发方处理…");

    // Opening the requester-waiting exchange shows the requester decision status
    flushSync(() => rows[0]!.click());
    await settle();
    expect(status()!.textContent).toContain("Engineer · 等派发方处理…");
  });

  it("loads older messages and focuses the result row when jumping to an unloaded resultRef", async () => {
    setLocale("zh");
    const dispatchSpy = vi.fn();
    fixture.dispatch = dispatchSpy;
    pepper.hasMore = true;
    const resultMessage: Message = {
      id: "res-msg-1",
      role: "bot",
      kind: "text",
      text: "这是回传结果",
      at: 25_000,
      roomRequest: { id: "h1", phase: "result" },
    } as Message;
    current = {
      ...job([
        { ...root(), status: "completed" },
        handoff({
          id: "h1",
          status: "completed",
          elapsedMs: 12_000,
          result: "已完成核对",
          resultRef: { threadId: "chat-1", id: "h1", phase: "result" },
        }),
      ]),
      now: 30_000,
    };
    fixture.load.mockResolvedValue({ messages: [], activeLeafId: null });
    fixture.api.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
      if (path.includes("/messages?")) return { messages: [resultMessage], hasMore: false };
      if (path.includes("wait=")) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      return current;
    });

    render({ ...pepper, busy: false });
    await settle();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-bot-exchange-ended-summary]")!.click());
    const openBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent === "查看交流")!;
    flushSync(() => openBtn.click());
    await settle();

    flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange-jump-result="h1"]')!.click());
    await settle();

    // Loaded older messages, exited exchange view back to parent chat, and focused the located result row
    expect(host.querySelector("[data-handoff-exchange]")).toBeNull();
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: "olderMessages",
      threadId: "chat-1",
      before: "p1",
      messages: [resultMessage],
    }));
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: "focusMessage",
      threadId: "chat-1",
      messageId: "res-msg-1",
    });
  });

  it("shows a fallback result summary instead of blindly jumping back when the result row cannot be located", async () => {
    setLocale("zh");
    const dispatchSpy = vi.fn();
    fixture.dispatch = dispatchSpy;
    const askLine: Message = {
      id: "ask-1",
      role: "bot",
      kind: "text",
      text: "请核对结果",
      at: 10_100,
      parentId: null,
      from: { botId: "pepper", name: "Pepper", color: "blue" },
      roomRequest: { id: "h1", phase: "request" },
    } as Message;
    const replyLine: Message = {
      id: "reply-1",
      role: "bot",
      kind: "text",
      text: "已完成核对",
      at: 12_000,
      parentId: "ask-1",
    } as Message;
    current = {
      ...job([
        { ...root(), status: "completed" },
        handoff({
          id: "h1",
          status: "completed",
          elapsedMs: 12_000,
          result: "完整回退摘要：已核对 3 项结果",
          resultRef: { threadId: "chat-1", id: "h1", phase: "result" },
        }),
      ]),
      now: 30_000,
    };
    fixture.load.mockResolvedValue({ messages: [askLine, replyLine], activeLeafId: "reply-1" });

    render({ ...pepper, busy: false });
    await settle();

    // 1) In folded ended popover: clicking jumpResult when result line isn't in chat expands fallback summary inline
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-bot-exchange-ended-summary]")!.click());
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange-jump-result="h1"]')!.click());
    await settle();
    expect(host.querySelector('[data-bot-exchange-result-fallback="h1"]')!.textContent).toContain("完整回退摘要：已核对 3 项结果");
    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "focusMessage" }));

    // 2) Inside HandoffExchangeView (with rows loaded): clicking jumpResult stays in view and shows fallback summary
    const openBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent === "查看交流")!;
    flushSync(() => openBtn.click());
    await settle();
    expect(host.querySelector("[data-handoff-exchange]")).not.toBeNull();

    flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange-jump-result="h1"]')!.click());
    await settle();
    expect(host.querySelector("[data-handoff-exchange]")).not.toBeNull();
    expect(host.querySelector("[data-exchange-result-fallback]")!.textContent).toContain("完整回退摘要：已核对 3 项结果");
    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "focusMessage" }));
  });

  it("switches with whole: true when cross-thread jump locates the 81st-from-tail message beyond an 80-message cache", async () => {
    const dispatchSpy = vi.fn();
    const cachedTail: Message[] = Array.from({ length: 80 }, (_, index) => ({
      id: `m-${index + 1}`,
      role: "bot",
      kind: "text",
      text: `msg ${index + 1}`,
      at: 1_000 + index * 10,
    }));
    const target81st: Message = {
      id: "m-0-result",
      role: "bot",
      kind: "text",
      text: "第 81 条历史结果",
      at: 500,
      roomRequest: { id: "h1", phase: "result" },
    } as Message;
    const ownerWith80 = bot("pepper", "Pepper", "chat-1", {
      messages: cachedTail,
      hasMore: true,
    });
    fixture.api.mockImplementation(async (path: string) => {
      if (path.includes("/messages?limit=200&before=m-1")) {
        return { messages: [target81st], hasMore: false };
      }
      return current;
    });

    const entry = {
      id: "h1",
      threadId: "work-1",
      state: "answered" as const,
      createdAt: 10_000,
      asker: { botId: "pepper", name: "Pepper" },
      helper: { botId: "engineer", name: "Engineer" },
      resultRef: { threadId: "chat-1", id: "h1", phase: "result" as const },
    };

    const located = await jumpToJobLine(entry.resultRef, entry, {
      bots: [ownerWith80, helper],
      groups: [],
      currentThreadId: "engineer-main",
      dispatch: dispatchSpy,
      showThreads: true,
    });

    expect(located).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: "olderMessages",
      threadId: "chat-1",
      before: "m-1",
      messages: [target81st],
    }));
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: "switchTask",
      botId: "pepper",
      threadId: "chat-1",
      whole: true,
    });
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: "focusMessage",
      threadId: "chat-1",
      messageId: "m-0-result",
    });

    // Also when the target is already in cache at index 0 of 81 messages (outside the latest 80 window)
    dispatchSpy.mockClear();
    const ownerWith81 = bot("pepper", "Pepper", "chat-1", {
      messages: [target81st, ...cachedTail],
      hasMore: false,
    });
    const locatedFromCache = await jumpToJobLine(entry.resultRef, entry, {
      bots: [ownerWith81, helper],
      groups: [],
      currentThreadId: "engineer-main",
      dispatch: dispatchSpy,
      showThreads: true,
    });
    expect(locatedFromCache).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: "switchTask",
      botId: "pepper",
      threadId: "chat-1",
      whole: true,
    });
  });

  it("shows an inline bilingual hint instead of opening exchange details when folded-list locate fails without summary", async () => {
    const dispatchSpy = vi.fn();
    fixture.dispatch = dispatchSpy;
    current = {
      ...job([
        { ...root(), status: "completed" },
        handoff({
          id: "h1",
          status: "completed",
          elapsedMs: 12_000,
          resultRef: { threadId: "chat-1", id: "h1", phase: "result" },
        }),
      ]),
      now: 30_000,
    };

    for (const [locale, expectedText] of [
      ["zh", "原结果消息尚未加载，暂无法直接定位。"],
      ["en", "The result line isn't loaded yet, so it couldn't be focused directly."],
    ] as const) {
      setLocale(locale);
      render({ ...pepper, busy: false });
      await settle();

      const endedBtn = host.querySelector<HTMLButtonElement>("[data-bot-exchange-ended-summary]")!;
      if (endedBtn.getAttribute("aria-expanded") !== "true") {
        flushSync(() => endedBtn.click());
      }
      flushSync(() => host.querySelector<HTMLButtonElement>('[data-bot-exchange-jump-result="h1"]')!.click());
      await settle();

      expect(host.querySelector("[data-handoff-exchange]")).toBeNull();
      const fallback = host.querySelector('[data-bot-exchange-result-fallback="h1"]');
      expect(fallback).not.toBeNull();
      expect(fallback!.textContent).toContain(expectedText);
    }
  });
});
