// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookmarkRecord } from "../../shared/bookmarks";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  activeView: "chat" as const,
  apiMock: vi.fn(),
  stateBots: [] as any[],
  stateGroups: [] as any[],
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: any[]) => fixture.apiMock(...args),
    useStore: () => ({
      state: {
        ...original.initialState,
        activeView: fixture.activeView,
        bots: fixture.stateBots,
        groups: fixture.stateGroups,
      },
      dispatch: fixture.dispatch,
    }),
  };
});

const {
  BookmarkCornerBadge,
  BookmarkDeleteConfirmDialog,
  BookmarkHeaderButton,
  BookmarkNoteStrip,
} = await import("./BookmarkShared");
const { SidebarBookmarksButton } = await import("./SidebarFooterNav");

const bm = (id: string, patch: Partial<BookmarkRecord> = {}): BookmarkRecord => ({
  id,
  threadId: "t-1",
  botId: "b-1",
  isGroup: false,
  messageId: "m-1",
  detached: false,
  targetKind: "quote",
  color: "amber",
  quoteExact: "quoted line",
  quotePrefix: "",
  quoteSuffix: "",
  offsetStart: 0,
  offsetEnd: 11,
  linkUrl: null,
  linkTitle: null,
  mediaRef: null,
  mediaThumb: null,
  note: "remember this",
  tags: ["gateway"],
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("Bookmark UI components", () => {
  it("renders BookmarkCornerBadge and BookmarkNoteStrip with fold/expand for multiple notes", () => {
    const html = renderToStaticMarkup(
      createElement("div", null,
        createElement(BookmarkCornerBadge, { bookmark: bm("b1", { color: "emerald" }), onClick: vi.fn() }),
        createElement(BookmarkNoteStrip, {
          bookmarks: [
            bm("b1", { note: "first note", color: "emerald" }),
            bm("b2", { note: "second note", color: "rose" }),
          ],
          onEdit: vi.fn(),
        }),
      ),
    );
    expect(html).toContain('data-bookmark-corner="emerald"');
    expect(html).toContain("#gateway");
    expect(html).toContain("first note");
    expect(html).toContain("second note");
    expect(html).toContain("2 notes");
  });

  it("folds multiple notes on click without throwing", () => {
    flushSync(() => root.render(createElement(BookmarkNoteStrip, {
      bookmarks: [bm("b1", { note: "one" }), bm("b2", { note: "two" })],
      onEdit: vi.fn(),
    })));
    expect(host.textContent).toContain("one");
    const toggle = host.querySelector("button")!;
    flushSync(() => toggle.click());
    expect(host.textContent).not.toContain("one");
  });

  it("BookmarkDeleteConfirmDialog defaults to detach and switches to delete when unchecked", () => {
    const onConfirm = vi.fn();
    flushSync(() => root.render(createElement(BookmarkDeleteConfirmDialog, {
      open: true,
      count: 2,
      onCancel: vi.fn(),
      onConfirm,
    })));
    const checkbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    const confirmBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent === "Delete message")!;
    flushSync(() => confirmBtn.click());
    expect(onConfirm).toHaveBeenLastCalledWith("detach");

    flushSync(() => checkbox.click());
    expect(checkbox.checked).toBe(false);
    flushSync(() => confirmBtn.click());
    expect(onConfirm).toHaveBeenLastCalledWith("delete");
  });

  it("BookmarkHeaderButton displays count badge and active pressed state", () => {
    const html = renderToStaticMarkup(createElement(BookmarkHeaderButton, { count: 7, open: true, onClick: vi.fn() }));
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain(">7</span>");
  });

  it("SidebarBookmarksButton dispatches showBookmarks", () => {
    flushSync(() => root.render(createElement(SidebarBookmarksButton)));
    flushSync(() => host.querySelector("button")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showBookmarks" });
  });
});


const { BookmarkHubView } = await import("./BookmarkHubView");
const { jumpToBookmark } = await import("@/lib/bookmark-jump");
const { resetBookmarksStoreForTest, upsertBookmarkLocal } = await import("@/state/bookmarks");

describe("doro.12 Section B HubView loop & jumpToBookmark safety", () => {
  beforeEach(() => {
    resetBookmarksStoreForTest();
    fixture.apiMock.mockReset();
    fixture.stateBots = [];
    fixture.stateGroups = [];
  });

  it("BookmarkHubView fetches once on mount and does not enter a request loop", async () => {
    fixture.apiMock.mockResolvedValue({
      ok: true,
      items: [bm("b-hub-1")],
      total: 1,
      tags: [],
      sources: [],
      countsByKind: { message: 0, quote: 1, link: 0, media: 0 },
    });

    flushSync(() => root.render(createElement(BookmarkHubView)));
    await new Promise((r) => setTimeout(r, 450));
    expect(fixture.apiMock).toHaveBeenCalledTimes(1);

    // Real mutation triggers debounced reload
    upsertBookmarkLocal(bm("b-hub-2"));
    await new Promise((r) => setTimeout(r, 400));
    expect(fixture.apiMock).toHaveBeenCalledTimes(2);
  });

  it("jumpToBookmark does not call active-branch when target message is on active path after switching tasks", async () => {
    const msgs = [
      { id: "m-1", role: "user", kind: "text", text: "hi", at: 1, parentId: null },
      { id: "m-2", role: "bot", kind: "text", text: "quoted line", at: 2, parentId: "m-1" },
    ];
    fixture.apiMock.mockImplementation(async (url: string) => {
      if (url.includes("/tasks/t-target")) {
        return { bot: { id: "b-1", threadId: "t-target", messages: msgs, activeLeafId: "m-2", hasMore: false } };
      }
      throw new Error(`Unexpected api call: ${url}`);
    });

    const res = await jumpToBookmark(
      bm("b-1", { threadId: "t-target", botId: "b-1", messageId: "m-2" }),
      {
        bots: [{ id: "b-1", threadId: "t-other", messages: [], activeLeafId: null } as any],
        groups: [],
        transcriptGeneration: {},
        selectedId: "b-1",
        activeView: "bookmarks",
      },
      fixture.dispatch,
      true,
    );
    expect(res).toEqual({ status: "jumped" });
    expect(fixture.apiMock.mock.calls.some(([u]) => String(u).includes("/active-branch"))).toBe(false);
  });

  it("jumpToBookmark returns unavailable without calling active-branch when target message is missing (and caps pagination at 20 pages)", async () => {
    let pageCalls = 0;
    fixture.apiMock.mockImplementation(async (url: string) => {
      if (url.includes("/messages?")) {
        pageCalls += 1;
        return {
          messages: [{ id: `old-${pageCalls}`, role: "user", kind: "text", text: "old", at: pageCalls, parentId: null }],
          hasMore: true,
        };
      }
      throw new Error(`Unexpected api call: ${url}`);
    });

    const res = await jumpToBookmark(
      bm("b-missing", { threadId: "t-1", botId: "b-1", messageId: "m-never" }),
      {
        bots: [{
          id: "b-1",
          threadId: "t-1",
          messages: [{ id: "m-latest", role: "user", kind: "text", text: "latest", at: 100, parentId: null } as any],
          hasMore: true,
          activeLeafId: "m-latest",
        } as any],
        groups: [],
        transcriptGeneration: {},
        selectedId: "b-1",
        activeView: "bookmarks",
      },
      fixture.dispatch,
      true,
    );
    expect(res).toEqual({ status: "unavailable" });
    expect(pageCalls).toBe(20);
    expect(fixture.apiMock.mock.calls.some(([u]) => String(u).includes("/active-branch"))).toBe(false);
  });
});
