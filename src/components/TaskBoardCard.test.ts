// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskBoardItem } from "../../shared/task-board";
import { setLocale } from "@/lib/i18n";
import { localeChoices, locales } from "@/locales";
import "@/testing/all-locales";
import { StoreProvider } from "@/state/store";
import {
  handleTaskBoardFrame,
  loadTaskBoard,
  resetTaskBoardCache,
  useTaskBoard,
} from "@/state/task-board";
import { TaskBoardCard } from "./TaskBoardCard";
import { TaskBoardDrawer } from "./TaskBoardDrawer";
import { TaskBoardProjectSheet } from "./TaskBoardProjectSheet";
import { TaskBoardView } from "./TaskBoardView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeItem(overrides: Partial<TaskBoardItem> = {}): TaskBoardItem {
  return {
    id: "tb-1",
    kind: "thread",
    status: "active",
    phase: "running",
    title: "调整图书目录版式",
    customTitle: null,
    taskBrief: "为图书目录添加书名、作者与出版年份",
    progressText: "排版员正在调整书目布局",
    progressStep: { completed: 1, total: 2 },
    summary: "排版员正在调整书目布局",
    manualNote: "",
    publisherBotId: "bot-chief",
    publisherBotName: "示例助手",
    originThreadId: "thread-main",
    groupId: null,
    groupName: null,
    pinned: false,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    lastActivityAt: Date.now() - 5_000,
    completedAt: null,
    assignees: [
      {
        botId: "bot-fe",
        botName: "设计师",
        threadId: "th-fe",
        state: "running",
        lastActivityAt: Date.now() - 2_000,
        summary: "正在调整目录和索引",
      },
      {
        botId: "bot-ops",
        botName: "校对员",
        threadId: "th-ops",
        state: "completed",
        lastActivityAt: Date.now() - 4_000,
        summary: "已完成书目检查",
      },
    ],
    assignmentCount: 2,
    ...overrides,
  };
}

beforeEach(() => {
  setLocale("zh");
  resetTaskBoardCache();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setLocale("en");
});

describe("TaskBoardCard v2 three-section UI & interactions", () => {
  it("renders title, taskBrief, embedded progressText, progressStep, manualNote, and assignee summary tooltips", async () => {
    const item = makeItem({
      customTitle: "整理图书目录",
      manualNote: "优先核对图书分类",
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardCard, { item })));
    });

    expect(host.querySelector('[data-testid="task-title-tb-1"]')?.textContent).toBe("整理图书目录");
    expect(host.querySelector('[data-testid="task-custom-title-badge-tb-1"]')?.textContent).toBe("已固定");
    expect(host.querySelector('[data-testid="task-progress-step-tb-1"]')?.textContent).toBe("1/2");
    expect(host.querySelector('[data-testid="task-brief-tb-1"]')?.textContent).toContain("任务说明");
    expect(host.querySelector('[data-testid="task-brief-tb-1"]')?.textContent).toContain(item.taskBrief);
    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain("当前进度");
    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain(item.progressText);
    expect(host.querySelector('[data-testid="task-note-tb-1"]')?.textContent).toContain("个人备注");
    expect(host.querySelector('[data-testid="task-note-tb-1"]')?.textContent).toContain("优先核对图书分类");

    const chip = host.querySelector('[data-testid="task-assignee-chip-bot-fe-th-fe"]');
    expect(chip?.getAttribute("title")).toBe("@设计师: 正在调整目录和索引");
  });

  it("hides taskBrief when identical to displayTitle and omits progressStep when null", async () => {
    const item = makeItem({
      title: "修复登录态过期问题",
      taskBrief: "修复登录态过期问题",
      progressStep: null,
      assignees: [],
      assignmentCount: 0,
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardCard, { item })));
    });

    expect(host.querySelector('[data-testid="task-brief-tb-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="task-progress-step-tb-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="task-restore-title-tb-1"]')).toBeNull();
  });

  it("supports restoring auto title via button and by clearing title input + Enter on thread items", async () => {
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "PATCH") {
          patches.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
          return new Response(
            JSON.stringify({ ok: true, item: { id: "tb-1", customTitle: null, updatedAt: Date.now() } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            updatedAt: Date.now(),
            counts: { active: 1, needsInput: 0, completed: 0, archived: 0 },
            items: [makeItem({ customTitle: "固定标题" })],
          }),
          { status: 200 },
        );
      }),
    );

    const threadWithCustom = makeItem({ customTitle: "固定标题" });
    const manualItem = makeItem({ id: "tb-manual", kind: "manual", phase: "manual", customTitle: "手动待办", title: "手动待办" });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement("div", null,
            createElement(TaskBoardCard, { item: threadWithCustom }),
            createElement(TaskBoardCard, { item: manualItem }),
          ),
        ),
      );
    });

    // Manual item must NOT show restore-auto-title button or custom-title badge
    expect(host.querySelector('[data-testid="task-restore-title-tb-manual"]')).toBeNull();
    expect(host.querySelector('[data-testid="task-custom-title-badge-tb-manual"]')).toBeNull();

    // Thread item with customTitle shows restore button and sends { customTitle: null }
    const restoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-restore-title-tb-1"]');
    expect(restoreBtn).not.toBeNull();
    await act(async () => {
      restoreBtn!.click();
    });
    expect(patches[0]).toEqual({ url: "/api/task-board/tb-1", body: { customTitle: null } });

    // Clearing title input and pressing Enter also restores auto title
    const renameBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-rename-btn-tb-1"]');
    await act(async () => {
      renameBtn!.click();
    });
    const titleInput = host.querySelector<HTMLInputElement>('[data-testid="task-title-input-tb-1"]');
    expect(titleInput).not.toBeNull();
    await act(async () => {
      setInputValue(titleInput!, "   ");
      titleInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(patches[1]).toEqual({ url: "/api/task-board/tb-1", body: { customTitle: null } });
  });

  it("supports inline personal note editing and updates without flicker or interrupting active inputs on task_board.updated", async () => {
    let currentItem = makeItem({ progressText: "步骤一：正在分析需求" });
    const patches: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body ?? "{}"));
          patches.push(body);
          currentItem = { ...currentItem, ...body };
          return new Response(JSON.stringify({ ok: true, item: { id: currentItem.id, ...body } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            updatedAt: currentItem.updatedAt,
            counts: { active: 1, needsInput: 0, completed: 0, archived: 0 },
            items: [currentItem],
          }),
          { status: 200 },
        );
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardView)));
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain("步骤一：正在分析需求");

    // Start inline editing personal note
    const noteBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-edit-note-tb-1"]');
    await act(async () => {
      noteBtn!.click();
    });
    const noteInput = host.querySelector<HTMLInputElement>('[data-testid="task-note-input-tb-1"]');
    expect(noteInput).not.toBeNull();
    await act(async () => {
      setInputValue(noteInput!, "草稿备注 输入中");
      // Space key inside input must not jump or close editor
      noteInput!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });

    // Simulate real-time task_board.updated arriving with new progressText and progressStep
    currentItem = makeItem({
      progressText: "步骤二：已完成界面重构与校验",
      progressStep: { completed: 2, total: 2 },
      updatedAt: currentItem.updatedAt + 1000,
    });
    vi.useFakeTimers();
    await act(async () => {
      handleTaskBoardFrame({ kind: "task_board.updated", version: "v2-refresh" });
      vi.advanceTimersByTime(350);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Progress updated live, while active note input remained open with user's exact draft
    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain("步骤二：已完成界面重构与校验");
    expect(host.querySelector('[data-testid="task-progress-step-tb-1"]')?.textContent).toBe("2/2");
    const liveNoteInput = host.querySelector<HTMLInputElement>('[data-testid="task-note-input-tb-1"]');
    expect(liveNoteInput).not.toBeNull();
    expect(liveNoteInput!.value).toBe("草稿备注 输入中");

    // Save note via Enter
    await act(async () => {
      liveNoteInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(patches).toEqual([{ manualNote: "草稿备注 输入中" }]);
    expect(host.querySelector('[data-testid="task-note-tb-1"]')?.textContent).toContain("草稿备注 输入中");
  });

  it("renders compact drawer mode cleanly and searches across taskBrief, progressText, and manualNote", async () => {
    const item = makeItem({
      taskBrief: "检查目录排版",
      progressText: "等待校对员返回目录",
      manualNote: "重点检查页码",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            updatedAt: 100,
            counts: { active: 1, needsInput: 0, completed: 0, archived: 0 },
            items: [item],
          }),
          { status: 200 },
        ),
      ),
    );

    const drawerClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        createElement(
          StoreProvider,
          null,
          createElement(TaskBoardDrawer, { currentThreadId: "thread-main", onClose: drawerClose }),
        ),
      );
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    expect(host.querySelector('[data-testid="task-board-drawer"]')).not.toBeNull();
    // Doro: the drawer closes on Escape and on a tap on its narrow-screen scrim.
    expect(host.querySelector('[data-testid="task-board-drawer"]')?.getAttribute("data-doro-side-drawer")).toBe("task-board");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(drawerClose).toHaveBeenCalledTimes(1);
    host.querySelector<HTMLElement>("[data-doro-drawer-scrim]")!.click();
    expect(drawerClose).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="task-brief-tb-1"]')?.textContent).toContain("检查目录排版");
    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain("等待校对员返回目录");

    // Also verify TaskBoardView search filters on taskBrief / manualNote / assignee summary
    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardView)));
    });
    const searchInput = host.querySelector<HTMLInputElement>('input[placeholder*="筛选"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setInputValue(searchInput!, "页码");
    });
    expect(host.querySelector('[data-testid="task-board-card-tb-1"]')).not.toBeNull();
    await act(async () => {
      setInputValue(searchInput!, "不存在的关键词");
    });
    expect(host.querySelector('[data-testid="task-board-card-tb-1"]')).toBeNull();
  });

  it("provides all new taskBoard v2 keys across all 16 locales", () => {
    const keys = [
      "taskBoard.section.taskBrief",
      "taskBoard.section.progress",
      "taskBoard.section.note",
      "taskBoard.progressStep",
      "taskBoard.customTitleBadge",
      "taskBoard.customTitleHint",
      "taskBoard.action.restoreAutoTitle",
      "taskBoard.action.editNote",
      "taskBoard.action.saveNote",
      "taskBoard.renamePlaceholder",
      "taskBoard.manualRenamePlaceholder",
    ] as const;

    expect(localeChoices).toHaveLength(16);
    for (const { code } of localeChoices) {
      const pack = locales[code];
      expect(pack, `Missing locale pack for ${code}`).toBeDefined();
      for (const key of keys) {
        const val = pack?.[key];
        expect(typeof val, `Missing ${key} in ${code}`).toBe("string");
        expect(val!.trim().length, `Empty ${key} in ${code}`).toBeGreaterThan(0);
      }
      expect(pack?.["taskBoard.progressStep"]).toContain("{completed}");
      expect(pack?.["taskBoard.progressStep"]).toContain("{total}");
    }
  });

  it("useTaskBoard detects taskBrief, progressText, and progressStep updates while preserving active title editing", async () => {
    let current = makeItem({
      title: "初始标题",
      taskBrief: "初始任务说明",
      progressText: "初始进度",
      progressStep: { completed: 0, total: 2 },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            updatedAt: current.updatedAt,
            counts: { active: 1, needsInput: 0, completed: 0, archived: 0 },
            items: [current],
          }),
          { status: 200 },
        ),
      ),
    );

    const revisions: number[] = [];
    function Probe() {
      const snap = useTaskBoard();
      revisions.push(snap.revision);
      return createElement(TaskBoardView);
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(Probe)));
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    const revAfterInitial = revisions.at(-1)!;
    // Identical reload should not bump revision
    await act(async () => {
      await loadTaskBoard(true);
    });
    expect(revisions.at(-1)).toBe(revAfterInitial);

    // Start editing title
    const renameBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-rename-btn-tb-1"]');
    await act(async () => {
      renameBtn!.click();
    });
    const titleInput = host.querySelector<HTMLInputElement>('[data-testid="task-title-input-tb-1"]');
    await act(async () => {
      setInputValue(titleInput!, "自定义标题 正在输入");
      titleInput!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });

    // Only taskBrief, progressText, progressStep change (same updatedAt)
    current = makeItem({
      title: "自动更新后的标题",
      taskBrief: "更新后的任务说明",
      progressText: "更新后的当前进度",
      progressStep: { completed: 1, total: 2 },
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    expect(revisions.at(-1)).toBeGreaterThan(revAfterInitial);
    expect(host.querySelector('[data-testid="task-brief-tb-1"]')?.textContent).toContain("更新后的任务说明");
    expect(host.querySelector('[data-testid="task-progress-tb-1"]')?.textContent).toContain("更新后的当前进度");
    expect(host.querySelector('[data-testid="task-progress-step-tb-1"]')?.textContent).toBe("1/2");
    expect(host.querySelector<HTMLInputElement>('[data-testid="task-title-input-tb-1"]')?.value).toBe("自定义标题 正在输入");
  });
});

describe("sample project task board card & TaskBoardProjectSheet workbench", () => {
  function makeProjectItem(overrides: Partial<TaskBoardItem> = {}): TaskBoardItem {
    return makeItem({
      id: "proj-catalog",
      kind: "project",
      phase: "planning",
      title: "图书展览手册排版",
      taskBrief: "设计手册封面及书目索引",
      progressText: "设计师正在绘制展览封面",
      progressStep: { completed: 1, total: 2 },
      projectSlug: "book-fair",
      versionTag: "v1.2.3",
      chiefBotId: "bot-chief",
      chiefMainThreadId: "th-chief-main",
      leadBotId: "bot-lead",
      leadBotName: "Project Lead",
      leadThreadId: "th-lead-1",
      verbatimRequest: "请为展览手册设计封面，并附上图书索引。",
      verbatimAttachments: [{ name: "wireframe.png", url: "https://example.test/wireframe.png" }],
      specPath: "/tmp/agent-data/projects/book-fair/spec.md",
      specExcerpt: "## 4.2 展览手册\n- 封面草图\n- 图书索引",
      verificationSummary: "封面与索引校对通过",
      iterations: [
        { round: 1, requestedAt: 1_700_000_000_000, userPrompt: "初版立项", summary: "完成封面草图", completedAt: 1_700_000_050_000 },
        { round: 2, requestedAt: 1_700_000_060_000, userPrompt: "补齐图书索引", completedAt: null },
      ],
      assignees: [
        {
          assignmentId: "asg-lead",
          parentAssignmentId: null,
          role: "lead",
          depth: 0,
          botId: "bot-lead",
          botName: "Project Lead",
          threadId: "th-lead-1",
          state: "running",
          lastActivityAt: Date.now() - 3_000,
          summary: "正在协调前后端进度",
        },
        {
          assignmentId: "asg-fe",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-fe",
          botName: "设计师",
          threadId: "th-fe",
          state: "running",
          lastActivityAt: Date.now() - 2_000,
          summary: "绘制手册封面",
        },
        {
          assignmentId: "asg-ops",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-ops",
          botName: "校对员",
          threadId: "th-ops",
          state: "completed",
          lastActivityAt: Date.now() - 4_000,
          summary: "完成单测与构建验证",
        },
      ],
      ...overrides,
    });
  }

  it("renders project badges (versionTag, iteration count, @Project Lead lead badge) and opens TaskBoardProjectSheet on click without jumping", async () => {
    const summaryProject = makeProjectItem({ specExcerpt: "" });
    const fullProject = makeProjectItem();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/task-board/proj-catalog")) {
          return new Response(JSON.stringify({ ok: true, item: fullProject }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            updatedAt: 100,
            counts: { active: 1, needsInput: 0, completed: 0, archived: 0 },
            items: [summaryProject],
          }),
          { status: 200 },
        );
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardView)));
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    expect(host.querySelector('[data-testid="task-version-tag-proj-catalog"]')?.textContent).toBe("v1.2.3");
    expect(host.querySelector('[data-testid="task-iteration-badge-proj-catalog"]')?.textContent).toBe("迭代 #2");
    expect(host.querySelector('[data-testid="task-lead-badge-proj-catalog"]')?.textContent).toContain("@Project Lead");
    expect(host.querySelector('[data-testid="task-progress-step-proj-catalog"]')?.textContent).toBe("1/2 专员");

    // Clicking project card opens TaskBoardProjectSheet portal and hydrates specExcerpt
    const card = host.querySelector<HTMLElement>('[data-testid="task-board-card-proj-catalog"]');
    await act(async () => {
      card!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sheet = document.body.querySelector('[data-testid="task-board-project-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.querySelector('[data-testid="project-sheet-verbatim"]')?.textContent).toContain("为展览手册设计封面");
    expect(sheet!.querySelector('[data-testid="project-sheet-verbatim"]')?.textContent).toContain("wireframe.png");
    expect(sheet!.querySelector('[data-testid="project-sheet-spec"]')?.textContent).toContain("spec.md");
    expect(sheet!.querySelector('[data-testid="project-sheet-spec"]')?.textContent).toContain("图书索引");
    expect(sheet!.querySelector('[data-testid="project-sheet-topology"]')?.textContent).toContain("@Project Lead");
    expect(sheet!.querySelector('[data-testid="project-sheet-topology"]')?.textContent).toContain("@设计师");
    expect(sheet!.querySelector('[data-testid="project-sheet-iterations"]')?.textContent).toContain("第 2 轮迭代");
    expect(sheet!.querySelector('[data-testid="project-sheet-verification"]')?.textContent).toContain("封面与索引校对通过");

    // Close on Escape
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="task-board-project-sheet"]')).toBeNull();
  });

  it("supports inline note saving and core navigation buttons in TaskBoardProjectSheet", async () => {
    const project = makeProjectItem();
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body ?? "{}")));
          return new Response(
            JSON.stringify({ ok: true, item: { id: project.id, manualNote: "复查索引页码", updatedAt: Date.now() } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, item: project }), { status: 200 });
      }),
    );

    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        createElement(StoreProvider, null, createElement(TaskBoardProjectSheet, { item: project, onClose })),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const editBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="project-sheet-note-edit"]');
    await act(async () => {
      editBtn!.click();
    });
    const noteInput = document.body.querySelector<HTMLInputElement>('[data-testid="project-sheet-note-input"]');
    await act(async () => {
      setInputValue(noteInput!, "复查索引页码");
      noteInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(patches).toEqual([{ manualNote: "复查索引页码" }]);

    // Both primary sheet buttons exist and close the sheet when clicked
    const openLeadBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="project-sheet-open-lead-thread"]');
    expect(openLeadBtn?.disabled).toBe(false);
    await act(async () => {
      openLeadBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const appendBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="project-sheet-append-iteration"]');
    await act(async () => {
      appendBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("provides all sample single-window and project task board keys across all 16 locales", () => {
    const keys = [
      "composer.command.newDesc",
      "chat.startFresh.pageTurn",
      "chat.startFresh.pageTurnHint",
      "botSettings.identity.singleWindow.title",
      "botSettings.identity.singleWindow.subtitle",
      "taskBoard.phase.planning",
      "taskBoard.project.badge",
      "taskBoard.project.iterationBadge",
      "taskBoard.project.stepBadge",
      "taskBoard.project.leadRole",
      "taskBoard.project.specialistRole",
      "taskBoard.project.openMainline",
      "taskBoard.project.openLeadThread",
      "taskBoard.project.appendIteration",
      "taskBoard.project.appendIterationPrefill",
      "taskBoard.project.section.verbatim",
      "taskBoard.project.section.spec",
      "taskBoard.project.section.topology",
      "taskBoard.project.section.iterations",
      "taskBoard.project.section.verification",
      "taskBoard.project.roundLabel",
      "taskBoard.project.openThread",
    ] as const;

    for (const { code } of localeChoices) {
      const pack = locales[code];
      expect(pack, `Missing locale pack for ${code}`).toBeDefined();
      for (const key of keys) {
        const val = pack?.[key];
        expect(typeof val, `Missing ${key} in ${code}`).toBe("string");
        expect(val!.trim().length, `Empty ${key} in ${code}`).toBeGreaterThan(0);
      }
      expect(pack?.["taskBoard.project.iterationBadge"]).toContain("{count}");
      expect(pack?.["taskBoard.project.stepBadge"]).toContain("{completed}");
      expect(pack?.["taskBoard.project.stepBadge"]).toContain("{total}");
      expect(pack?.["taskBoard.project.appendIterationPrefill"]).toContain("{title}");
      expect(pack?.["taskBoard.project.roundLabel"]).toContain("{round}");
    }
  });

  it("deduplicates repeated specialist pills by botId, keeps highest-priority/latest thread jump, and matches X/Y progressStep", async () => {
    const now = Date.now();
    const item = makeProjectItem({
      id: "proj-dedup-ui",
      progressStep: { completed: 3, total: 4 },
      assignees: [
        {
          assignmentId: "asg-lead",
          parentAssignmentId: null,
          role: "lead",
          depth: 0,
          botId: "bot-lead",
          botName: "Project Lead",
          threadId: "th-lead-1",
          state: "running",
          lastActivityAt: now - 1_000,
        },
        {
          assignmentId: "asg-cl-done",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-artist",
          botName: "绘图员",
          threadId: "th-cl-done",
          state: "completed",
          lastActivityAt: now - 500,
          summary: "第一轮已完成",
        },
        {
          assignmentId: "asg-cl-run",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-artist",
          botName: "绘图员",
          threadId: "th-cl-run",
          state: "running",
          lastActivityAt: now - 2_000,
          summary: "第二轮执行中",
        },
        {
          assignmentId: "asg-rev-old",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-rev",
          botName: "分析员",
          threadId: "th-rev-old",
          state: "completed",
          lastActivityAt: now - 8_000,
          summary: "旧分析",
        },
        {
          assignmentId: "asg-rev-new",
          parentAssignmentId: "asg-lead",
          role: "specialist",
          depth: 1,
          botId: "bot-rev",
          botName: "分析员",
          threadId: "th-rev-new",
          state: "completed",
          lastActivityAt: now - 1_500,
          summary: "最新分析",
        },
      ],
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardCard, { item })));
    });

    const topology = host.querySelector('[data-testid="task-topology-proj-dedup-ui"]');
    expect(topology).not.toBeNull();
    // 1 lead badge + 2 unique specialist pills (not 4!)
    const jumpBtns = topology!.querySelectorAll('[data-testid^="task-assignee-jump-"]');
    expect(jumpBtns).toHaveLength(2);
    // @绘图员 picks the running thread (th-cl-run) over completed (th-cl-done)
    expect(topology!.querySelector('[data-testid="task-assignee-jump-bot-artist-th-cl-run"]')).not.toBeNull();
    expect(topology!.querySelector('[data-testid="task-assignee-jump-bot-artist-th-cl-done"]')).toBeNull();
    // @分析员 picks the newer completed thread (th-rev-new) over older (th-rev-old)
    expect(topology!.querySelector('[data-testid="task-assignee-jump-bot-rev-th-rev-new"]')).not.toBeNull();
    expect(topology!.querySelector('[data-testid="task-assignee-jump-bot-rev-th-rev-old"]')).toBeNull();
    // Progress badge reconciles to 1/2 专员 (matching the 2 deduplicated pills)
    expect(host.querySelector('[data-testid="task-progress-step-proj-dedup-ui"]')?.textContent).toBe("1/2 专员");
  });
});
