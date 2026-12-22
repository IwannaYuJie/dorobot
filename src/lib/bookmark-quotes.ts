import { useEffect, useId, type RefObject } from "react";
import { BOOKMARK_COLORS, type BookmarkColor, type BookmarkRecord } from "../../shared/bookmarks";
import { findCitationText, normalizeWhitespace } from "./citations";
import { rawTextOffset, readCitationText } from "./citations-dom";

export type QuoteMatchTier = "offset" | "context" | "exact" | "none";

const QUOTE_SYNC_THROTTLE_MS = 200;

export function matchQuoteOffset(
  text: string,
  bookmark: Pick<BookmarkRecord, "quoteExact" | "quotePrefix" | "quoteSuffix" | "offsetStart" | "offsetEnd">,
): { start: number; end: number; matchedBy: QuoteMatchTier; ambiguous?: boolean } | null {
  const exact = bookmark.quoteExact;
  if (!exact || !exact.trim()) return null;

  const normalized = normalizeWhitespace(text);
  const quote = normalizeWhitespace(exact);
  if (!quote.trim()) return null;

  const prefix = normalizeWhitespace(bookmark.quotePrefix ?? "");
  const suffix = normalizeWhitespace(bookmark.quoteSuffix ?? "");
  const matchesContextAt = (start: number, end: number) =>
    (!prefix || normalized.slice(Math.max(0, start - prefix.length), start) === prefix) &&
    (!suffix || normalized.slice(end, end + suffix.length) === suffix);

  // Tier 1: exact character offset match (and verify surrounding context when available)
  if (
    typeof bookmark.offsetStart === "number" &&
    typeof bookmark.offsetEnd === "number" &&
    bookmark.offsetStart >= 0 &&
    bookmark.offsetEnd > bookmark.offsetStart &&
    bookmark.offsetEnd <= normalized.length
  ) {
    const slice = normalized.slice(bookmark.offsetStart, bookmark.offsetEnd);
    if (slice === quote && matchesContextAt(bookmark.offsetStart, bookmark.offsetEnd)) {
      return { start: bookmark.offsetStart, end: bookmark.offsetEnd, matchedBy: "offset" };
    }
  }

  // Tier 2: prefix + exact + suffix context match (handles text inserted/edited before/after)
  const selectorMatch = findCitationText(text, {
    text: exact,
    start: bookmark.offsetStart ?? 0,
    end: bookmark.offsetEnd ?? quote.length,
    prefix: bookmark.quotePrefix ?? "",
    suffix: bookmark.quoteSuffix ?? "",
  });
  if (selectorMatch) {
    const hasCtx = Boolean(prefix || suffix);
    const ctxMatched =
      hasCtx &&
      normalized.slice(Math.max(0, selectorMatch.start - prefix.length), selectorMatch.start) === prefix &&
      normalized.slice(selectorMatch.end, selectorMatch.end + suffix.length) === suffix;
    return {
      start: selectorMatch.start,
      end: selectorMatch.end,
      matchedBy: ctxMatched ? "context" : "exact",
    };
  }

  // Tier 3: nearest occurrence to original offset (flags ambiguous if quote appears multiple times)
  const targetOffset = typeof bookmark.offsetStart === "number" && bookmark.offsetStart >= 0 ? bookmark.offsetStart : 0;
  let bestIdx = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  let count = 0;
  for (let idx = normalized.indexOf(quote); idx !== -1; idx = normalized.indexOf(quote, idx + 1)) {
    count += 1;
    const dist = Math.abs(idx - targetOffset);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
  }
  if (bestIdx >= 0) {
    return {
      start: bestIdx,
      end: bestIdx + quote.length,
      matchedBy: "exact",
      ...(count > 1 ? { ambiguous: true } : {}),
    };
  }

  return null;
}

export function resolveQuoteBookmarkRange(
  root: HTMLElement,
  bookmark: Pick<BookmarkRecord, "quoteExact" | "quotePrefix" | "quoteSuffix" | "offsetStart" | "offsetEnd">,
  cachedStream?: ReturnType<typeof readCitationText>,
): { range: Range | null; matchedBy: QuoteMatchTier; ambiguous?: boolean } {
  const stream = cachedStream ?? readCitationText(root);
  const hit = matchQuoteOffset(stream.text, bookmark);
  if (!hit) return { range: null, matchedBy: "none" };
  const start = rawTextOffset(stream.text, hit.start);
  const end = rawTextOffset(stream.text, hit.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (!first || !last) return { range: null, matchedBy: "none" };
  const range = root.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, start - first.start));
  range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  return { range, matchedBy: hit.matchedBy, ...(hit.ambiguous ? { ambiguous: true } : {}) };
}

export function isQuoteBookmarkChangedInDom(rootDocument: Document, bookmark: BookmarkRecord): boolean {
  if (bookmark.targetKind !== "quote" || bookmark.detached || !bookmark.messageId) return false;
  const sources = [...rootDocument.querySelectorAll<HTMLElement>("[data-citation-source]")].filter(
    (el) => el.dataset.citationSource === bookmark.messageId && !el.closest("[data-reply-quote]"),
  );
  if (sources.length === 0) return false;
  return !sources.some((el) => resolveQuoteBookmarkRange(el, bookmark).range !== null);
}

type HighlightRegistry = {
  set(name: string, value: unknown): void;
  delete(name: string): void;
  get?(name: string): unknown;
};

type HighlightCtor = new (...ranges: Range[]) => unknown;

interface ResolvedHighlightEntry {
  bookmark: BookmarkRecord;
  range: Range;
}

const BOOKMARK_HIGHLIGHT_NAMES: Record<BookmarkColor, string> = {
  amber: "doro-bm-amber",
  emerald: "doro-bm-emerald",
  sky: "doro-bm-sky",
  rose: "doro-bm-rose",
};

const highlightRegistryByInstance = new Map<string, Record<BookmarkColor, Range[]>>();

function flushMergedHighlights(): void {
  const cssHighlights = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const HighlightCls = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;
  if (!cssHighlights || !HighlightCls) return;
  for (const color of BOOKMARK_COLORS) {
    const merged: Range[] = [];
    for (const perInstance of highlightRegistryByInstance.values()) {
      const ranges = perInstance[color];
      if (ranges?.length) merged.push(...ranges);
    }
    if (merged.length) cssHighlights.set(BOOKMARK_HIGHLIGHT_NAMES[color], new HighlightCls(...merged));
    else cssHighlights.delete(BOOKMARK_HIGHLIGHT_NAMES[color]);
  }
}

export function useThreadQuoteHighlights(
  viewportRef: RefObject<HTMLElement | null>,
  threadId: string,
  bookmarks: readonly BookmarkRecord[],
  onOpenQuote: (bookmark: BookmarkRecord, point: { left: number; top: number }) => void,
) {
  const instanceId = useId();

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof document === "undefined") return;

    const quoteBookmarks = bookmarks.filter(
      (bm) => bm.threadId === threadId && bm.targetKind === "quote" && !bm.detached && Boolean(bm.messageId),
    );
    let resolvedEntries: ResolvedHighlightEntry[] = [];
    let throttleTimer: number | null = null;
    let rafId: number | null = null;

    const clearInstanceHighlights = () => {
      highlightRegistryByInstance.delete(instanceId);
      flushMergedHighlights();
    };

    const sync = () => {
      throttleTimer = null;
      rafId = null;
      resolvedEntries = [];
      if (!quoteBookmarks.length) {
        clearInstanceHighlights();
        return;
      }

      const byColor: Record<BookmarkColor, Range[]> = {
        amber: [],
        emerald: [],
        sky: [],
        rose: [],
      };
      const sources = [...viewport.querySelectorAll<HTMLElement>("[data-citation-source]")].filter(
        (el) => !el.closest("[data-reply-quote]"),
      );
      const byMessage = new Map<string, HTMLElement[]>();
      for (const el of sources) {
        const mid = el.dataset.citationSource;
        if (!mid) continue;
        let list = byMessage.get(mid);
        if (!list) {
          list = [];
          byMessage.set(mid, list);
        }
        list.push(el);
      }

      const streamCache = new WeakMap<HTMLElement, ReturnType<typeof readCitationText>>();
      const getStream = (root: HTMLElement) => {
        let stream = streamCache.get(root);
        if (!stream) {
          stream = readCitationText(root);
          streamCache.set(root, stream);
        }
        return stream;
      };

      for (const bm of quoteBookmarks) {
        const candidates = bm.messageId ? (byMessage.get(bm.messageId) ?? []) : [];
        for (const root of candidates) {
          const { range } = resolveQuoteBookmarkRange(root, bm, getStream(root));
          if (range) {
            byColor[bm.color].push(range);
            resolvedEntries.push({ bookmark: bm, range });
            break;
          }
        }
      }

      highlightRegistryByInstance.set(instanceId, byColor);
      flushMergedHighlights();
    };

    const scheduleSync = () => {
      if (throttleTimer !== null || rafId !== null) return;
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        rafId = window.requestAnimationFrame(sync);
      }, QUOTE_SYNC_THROTTLE_MS);
    };

    sync();

    const observer = new MutationObserver((records) => {
      if (!quoteBookmarks.length) return;
      const relevant = records.some((rec) => {
        const node = rec.target;
        const el = node instanceof Element ? node : node.parentElement;
        const src = el?.closest<HTMLElement>("[data-citation-source]");
        if (!src || src.closest("[data-reply-quote]")) return false;
        const mid = src.dataset.citationSource;
        return Boolean(mid && quoteBookmarks.some((bm) => bm.messageId === mid));
      });
      if (relevant) scheduleSync();
    });
    observer.observe(viewport, { childList: true, subtree: true, characterData: true });

    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || target.closest("a, button, input, textarea, [role='button'], [data-bookmark-popover]")) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const x = event.clientX;
      const y = event.clientY;
      for (let i = resolvedEntries.length - 1; i >= 0; i -= 1) {
        const entry = resolvedEntries[i]!;
        const rects = entry.range.getClientRects();
        for (let r = 0; r < rects.length; r += 1) {
          const rect = rects.item(r);
          if (rect && x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 2) {
            onOpenQuote(entry.bookmark, { left: x, top: rect.bottom + 8 });
            return;
          }
        }
      }
    };

    viewport.addEventListener("click", onClick);
    return () => {
      if (throttleTimer !== null) window.clearTimeout(throttleTimer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      viewport.removeEventListener("click", onClick);
      clearInstanceHighlights();
    };
  }, [instanceId, viewportRef, threadId, bookmarks, onOpenQuote]);
}

let flashCleanupTimer: number | undefined;

export async function flashBookmarkQuote(bookmark: BookmarkRecord): Promise<boolean> {
  if (!bookmark.messageId || bookmark.targetKind !== "quote") return false;
  const cssHighlights = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const HighlightCls = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const sources = [...document.querySelectorAll<HTMLElement>("[data-citation-source]")].filter(
      (el) => el.dataset.citationSource === bookmark.messageId && !el.closest("[data-reply-quote]"),
    );
    for (const src of sources) {
      const { range } = resolveQuoteBookmarkRange(src, bookmark);
      if (range) {
        src.scrollIntoView({ block: "center", behavior: "smooth" });
        if (cssHighlights && HighlightCls) {
          window.clearTimeout(flashCleanupTimer);
          cssHighlights.set("doro-bm-flash", new HighlightCls(range));
          flashCleanupTimer = window.setTimeout(() => cssHighlights.delete("doro-bm-flash"), 1500);
        }
        return true;
      }
    }
    await new Promise((r) => window.setTimeout(r, 90));
  }
  return false;
}
