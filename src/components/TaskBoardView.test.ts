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
  archiveCompletedTaskBoardItemsApi,
  loadTaskBoard,
  resetTaskBoardCache,
} from "@/state/task-board";
import { TaskBoardView } from "./TaskBoardView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function makeItem(overrides: Partial<TaskBoardItem> = {}): TaskBoardItem {
  return {
    id: "proj-1",
    kind: "project",
    status: "completed",
    phase: "completed",
    title: "修复任务看板幽灵卡片",
    customTitle: null,
    taskBrief: "避免Project Lead自建冗余任务卡",
    progressText: "已完成前后端修复",
    progressStep: { completed: 2, total: 2 },
    summary: "已完成前后端修复",
    manualNote: "",
    publisherBotId: "bot-chief",
    publisherBotName: "示例助手",
    originThreadId: "th-main",
    groupId: null,
    groupName: null,
    pinned: false,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    lastActivityAt: 1_700_000_010_000,
    completedAt: 1_700_000_010_000,
    assignees: [],
    assignmentCount: 0,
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
  setLocale("en");
});

describe("TaskBoardView clear completed interaction & i18n", () => {
  it("renders archive-completed button when unpinned completed items exist, archives them on click, and reveals them via showArchived", async () => {
    const completedUnpinned = makeItem({
      id: "proj-done",
      title: "已交付的修复项目",
      status: "completed",
      phase: "completed",
      pinned: false,
    });
    const activeItem = makeItem({
      id: "proj-active",
      title: "进行中的新项目",
      status: "active",
      phase: "running",
      completedAt: null,
    });

    let resolveArchive!: (value: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/task-board/archive-completed" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveArchive = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            updatedAt: 100,
            counts: { active: 1, needsInput: 0, completed: 1, archived: 0 },
            items: [activeItem, completedUnpinned],
          }),
          { status: 200 },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(StoreProvider, null, createElement(TaskBoardView)));
    });
    await act(async () => {
      await loadTaskBoard(true);
    });

    const archiveBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-board-archive-completed"]');
    expect(archiveBtn).not.toBeNull();
    expect(archiveBtn!.textContent).toContain("清理已完成");
    expect(archiveBtn!.disabled).toBe(false);
    expect(host.querySelector('[data-testid="task-board-card-proj-done"]')).not.toBeNull();

    // Clicking button fires POST /api/task-board/archive-completed and disables button while inflight
    await act(async () => {
      archiveBtn!.click();
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === "/api/task-board/archive-completed" && init?.method === "POST",
      ),
    ).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-testid="task-board-archive-completed"]')?.disabled).toBe(true);

    // Resolve archive API with updated board items & counts
    const archivedItem: TaskBoardItem = {
      ...completedUnpinned,
      status: "archived",
      archivedAt: 200,
      updatedAt: 200,
    };
    await act(async () => {
      resolveArchive(
        new Response(
          JSON.stringify({
            ok: true,
            archivedCount: 1,
            archivedIds: ["proj-done"],
            updatedAt: 200,
            counts: { active: 1, needsInput: 0, completed: 0, archived: 1 },
            items: [activeItem, archivedItem],
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Default completed list is cleared, button disappears, and archived count is shown
    expect(host.querySelector('[data-testid="task-board-card-proj-done"]')).toBeNull();
    expect(host.querySelector('[data-testid="task-board-archive-completed"]')).toBeNull();
    expect(host.textContent).toContain("显示已归档 (1)");

    // Toggling "show archived" reveals the archived project card
    const showArchivedCheckbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(showArchivedCheckbox).not.toBeNull();
    await act(async () => {
      showArchivedCheckbox!.click();
    });
    expect(host.querySelector('[data-testid="task-board-card-proj-done"]')).not.toBeNull();
  });

  it("hides archive-completed button when completed items are empty or only pinned", async () => {
    const pinnedCompleted = makeItem({
      id: "proj-pinned",
      title: "置顶保留的已交付项目",
      status: "completed",
      phase: "completed",
      pinned: true,
    });
    const activeItem = makeItem({
      id: "proj-active",
      title: "进行中项目",
      status: "active",
      phase: "running",
      completedAt: null,
    });

    let mode: "empty" | "pinned-only" = "empty";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const items = mode === "empty" ? [activeItem] : [activeItem, pinnedCompleted];
        return new Response(
          JSON.stringify({
            ok: true,
            updatedAt: 300,
            counts: {
              active: 1,
              needsInput: 0,
              completed: mode === "empty" ? 0 : 1,
              archived: 0,
            },
            items,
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
    expect(host.querySelector('[data-testid="task-board-archive-completed"]')).toBeNull();

    mode = "pinned-only";
    await act(async () => {
      await loadTaskBoard(true);
    });
    expect(host.querySelector('[data-testid="task-board-card-proj-pinned"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task-board-archive-completed"]')).toBeNull();
  });

  it("falls back to loadTaskBoard(true) when archive-completed response omits items/counts", async () => {
    const archivedItem = makeItem({
      id: "proj-done",
      status: "archived",
      archivedAt: 400,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/task-board/archive-completed" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ ok: true, archivedCount: 1, archivedIds: ["proj-done"] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          updatedAt: 400,
          counts: { active: 0, needsInput: 0, completed: 0, archived: 1 },
          items: [archivedItem],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await archiveCompletedTaskBoardItemsApi();
    expect(res).toEqual({ archivedCount: 1, archivedIds: ["proj-done"] });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/task-board/archive-completed",
      "/api/task-board",
    ]);
  });

  it("provides taskBoard.action.archiveCompleted across all 16 locales", () => {
    for (const { code } of localeChoices) {
      const pack = locales[code];
      expect(pack, `Missing locale pack for ${code}`).toBeDefined();
      const val = pack?.["taskBoard.action.archiveCompleted"];
      expect(typeof val, `Missing taskBoard.action.archiveCompleted in ${code}`).toBe("string");
      expect(val!.trim().length, `Empty taskBoard.action.archiveCompleted in ${code}`).toBeGreaterThan(0);
    }
  });
});
