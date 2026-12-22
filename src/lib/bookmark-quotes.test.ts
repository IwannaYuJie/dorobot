// @vitest-environment happy-dom
import { createElement, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isQuoteBookmarkChangedInDom, matchQuoteOffset, resolveQuoteBookmarkRange, useThreadQuoteHighlights } from "./bookmark-quotes";
import type { BookmarkRecord } from "../../shared/bookmarks";

const makeBookmark = (patch: Partial<BookmarkRecord> = {}): BookmarkRecord => ({
  id: "bm-1",
  threadId: "t-1",
  botId: "b-1",
  isGroup: false,
  messageId: "m-1",
  detached: false,
  targetKind: "quote",
  color: "amber",
  quoteExact: "important decision",
  quotePrefix: "Here is the ",
  quoteSuffix: " for phase two",
  offsetStart: 12,
  offsetEnd: 30,
  linkUrl: null,
  linkTitle: null,
  mediaRef: null,
  mediaThumb: null,
  note: "",
  tags: [],
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("bookmark quote three-tier matching", () => {
  it("Tier 1: matches directly by exact character offset", () => {
    const text = "Here is the important decision for phase two.";
    const hit = matchQuoteOffset(text, makeBookmark());
    expect(hit).toEqual({ start: 12, end: 30, matchedBy: "offset" });
  });

  it("Tier 2: shifts to context match (prefix+exact+suffix) when text before quote is edited", () => {
    const text = "Update: Here is the important decision for phase two, plus extra text.";
    const hit = matchQuoteOffset(text, makeBookmark());
    expect(hit?.matchedBy).toBe("context");
    expect(text.slice(hit!.start, hit!.end)).toBe("important decision");
  });

  it("Tier 2 disambiguates repeated phrases using prefix/suffix context", () => {
    const text = "Prefix one: important decision later. Updated! Here is the important decision for phase two.";
    const hit = matchQuoteOffset(text, makeBookmark({ offsetStart: 0, offsetEnd: 5 }));
    expect(hit?.matchedBy).toBe("context");
    expect(hit!.start).toBeGreaterThan(30);
    expect(text.slice(hit!.start, hit!.end)).toBe("important decision");
  });

  it("Tier 3: falls back to exact text match when surrounding context changes", () => {
    const text = "Brand new intro — important decision — brand new ending.";
    const hit = matchQuoteOffset(text, makeBookmark());
    expect(hit?.matchedBy).toBe("exact");
    expect(text.slice(hit!.start, hit!.end)).toBe("important decision");
  });

  it("returns null when the quoted phrase was removed or altered", () => {
    const text = "Here is the revised conclusion for phase two.";
    expect(matchQuoteOffset(text, makeBookmark())).toBeNull();
  });

  it("resolves Range across inline DOM nodes and detects unchanged vs changed DOM text", () => {
    const source = document.createElement("div");
    source.dataset.citationSource = "m-1";
    source.innerHTML = "<p>Here is the <strong>important</strong> decision for phase two.</p>";
    document.body.append(source);

    const bm = makeBookmark();
    const resolved = resolveQuoteBookmarkRange(source, bm);
    expect(resolved.range?.toString()).toBe("important decision");
    expect(isQuoteBookmarkChangedInDom(document, bm)).toBe(false);

    source.innerHTML = "<p>Completely rewritten message body.</p>";
    expect(isQuoteBookmarkChangedInDom(document, bm)).toBe(true);
  });
});


describe("doro.12 Section B quote matching & dual-viewport highlights", () => {
  it("Tier 1 verifies surrounding context when available before trusting offset alone", () => {
    // At offset 12..30 is the phrase "important decision", but the prefix changed;
    // the original context is later in the message.
    const text = "Wait prefix important decision middle. Here is the important decision for phase two.";
    const hit = matchQuoteOffset(text, makeBookmark({ offsetStart: 12, offsetEnd: 30 }));
    expect(hit?.matchedBy).toBe("context");
    expect(hit!.start).toBeGreaterThan(35);
  });

  it("Tier 3 picks nearest occurrence to offsetStart and marks ambiguous duplicates", () => {
    const text = "First urgent item here, then completely edited middle, then urgent item near end.";
    const secondIdx = text.indexOf("urgent item", 30);
    const hit = matchQuoteOffset(
      text,
      makeBookmark({
        quoteExact: "urgent item",
        quotePrefix: "old prefix that is gone ",
        quoteSuffix: " old suffix gone",
        offsetStart: secondIdx - 2,
        offsetEnd: secondIdx + 9,
      }),
    );
    expect(hit).toEqual({
      start: secondIdx,
      end: secondIdx + "urgent item".length,
      matchedBy: "exact",
      ambiguous: true,
    });
  });

  it("merges CSS highlights across dual viewports (main + fork panel) without clobbering on unmount", () => {
    const highlightMap = new Map<string, any>();
    class MockHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    const prevCss = (globalThis as any).CSS;
    const prevHighlight = (globalThis as any).Highlight;
    (globalThis as any).CSS = { highlights: highlightMap };
    (globalThis as any).Highlight = MockHighlight;

    const hostMain = document.createElement("div");
    const hostFork = document.createElement("div");
    document.body.append(hostMain, hostFork);
    const rootMain = createRoot(hostMain);
    const rootFork = createRoot(hostFork);

    function Viewport({ bm, text }: { bm: BookmarkRecord; text: string }) {
      const ref = useRef<HTMLDivElement>(null);
      useThreadQuoteHighlights(ref, bm.threadId, [bm], vi.fn());
      return createElement("div", { ref }, createElement("div", { "data-citation-source": bm.messageId }, text));
    }

    const bm1 = makeBookmark({
      id: "bm-main",
      messageId: "m-1",
      quoteExact: "important decision",
      quotePrefix: "Here is the ",
      quoteSuffix: " for phase two",
      offsetStart: 12,
      offsetEnd: 30,
    });
    const bm2 = makeBookmark({
      id: "bm-fork",
      messageId: "m-2",
      quoteExact: "second quote",
      quotePrefix: "",
      quoteSuffix: "",
      offsetStart: 0,
      offsetEnd: 12,
    });

    try {
      flushSync(() => rootMain.render(createElement(Viewport, { bm: bm1, text: "Here is the important decision for phase two." })));
      flushSync(() => rootFork.render(createElement(Viewport, { bm: bm2, text: "second quote in fork" })));
      expect(highlightMap.get("doro-bm-amber")?.ranges).toHaveLength(2);

      // Unmounting fork panel keeps main view highlight intact!
      flushSync(() => rootFork.unmount());
      expect(highlightMap.get("doro-bm-amber")?.ranges).toHaveLength(1);
      expect(highlightMap.get("doro-bm-amber")?.ranges[0]?.toString()).toBe("important decision");

      flushSync(() => rootMain.unmount());
      expect(highlightMap.has("doro-bm-amber")).toBe(false);
    } finally {
      hostMain.remove();
      hostFork.remove();
      (globalThis as any).CSS = prevCss;
      (globalThis as any).Highlight = prevHighlight;
    }
  });
});
