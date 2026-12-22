// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StickerInline } from "../components/StickerInline";
import { handleStickersFrame, loadStickers } from "./stickers";
import { handleTaskBoardFrame, loadTaskBoard, resetTaskBoardCache, useTaskBoardBadgeCount } from "./task-board";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  resetTaskBoardCache();
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("frontend task-board & stickers state hooks", () => {
  it("useTaskBoardBadgeCount skips re-renders when count stays identical across item/metadata updates", async () => {
    let payload = {
      ok: true,
      updatedAt: 100,
      counts: { active: 2, needsInput: 1, completed: 0, archived: 0 },
      items: [
        {
          id: "t1",
          kind: "thread",
          status: "active",
          phase: "running",
          title: "One",
          customTitle: null,
          taskBrief: "Build v2 UI",
          progressText: "Working",
          progressStep: null,
          summary: "Working",
          manualNote: "",
          pinned: false,
          archivedAt: null,
          updatedAt: 100,
          createdAt: 90,
          lastActivityAt: 100,
          completedAt: null,
          assignmentCount: 0,
          assignees: [],
          originThreadId: "t1",
          publisherBotId: "b1",
          publisherName: "B1",
          publisherColor: null,
          publisherAvatarUrl: null,
          groupId: null,
          groupName: null,
        },
      ],
    };

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const seen: number[] = [];
    function BadgeProbe() {
      seen.push(useTaskBoardBadgeCount());
      return null;
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root!.render(createElement(BadgeProbe)));
    await loadTaskBoard(true);
    expect(seen.at(-1)).toBe(3);
    const rendersAtCount3 = seen.length;

    // Update summary/completed count while active+needsInput stays 3
    payload = {
      ...payload,
      updatedAt: 200,
      counts: { active: 2, needsInput: 1, completed: 4, archived: 0 },
      items: [{ ...payload.items[0]!, summary: "Updated summary", updatedAt: 200 }],
    };
    await loadTaskBoard(true);
    expect(seen.length).toBe(rendersAtCount3);

    // Frame version deduplication suppresses redundant timer fires
    const callsBeforeFrame = fetchMock.mock.calls.length;
    vi.useFakeTimers();
    handleTaskBoardFrame({ kind: "task_board.updated", version: "v-same" });
    handleTaskBoardFrame({ kind: "task_board.updated", version: "v-same" });
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeFrame);
    vi.advanceTimersByTime(350);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeFrame + 1);
  });

  it("StickerInline works safely without StoreProvider and renders placeholder before load", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // Before loadStickers completes: renders pulse placeholder without throwing on missing StoreContext
    flushSync(() => root!.render(createElement(StickerInline, { id: "s_hi" })));
    expect(container.querySelector('[data-testid="sticker-placeholder-s_hi"]')).not.toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            enabled: true,
            packs: [{ id: "p1", name: "P1", description: "", createdAt: 1 }],
            stickers: [
              {
                id: "s_hi",
                packId: "p1",
                filename: "hi.png",
                mime: "image/png",
                sizeBytes: 10,
                sha256: "abc",
                keywords: "hello wave",
                url: "/api/stickers/files/p1/s_hi.png",
                createdAt: 1,
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await loadStickers(true);
    flushSync(() => root!.render(createElement(StickerInline, { id: "s_hi" })));
    const img = container.querySelector('[data-testid="sticker-inline-s_hi"] img') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("/api/stickers/files/p1/s_hi.png");

    handleStickersFrame({ kind: "stickers.updated" });
  });
});
