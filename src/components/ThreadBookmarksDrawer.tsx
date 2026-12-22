import { useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  Bookmark,
  CornerDownRight,
  ExternalLink,
  Library,
  MessageSquarePlus,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  BOOKMARK_COLORS,
  BOOKMARK_TARGET_KINDS,
  parseBookmarkMediaRef,
  sanitizeSafeLinkUrl,
  type BookmarkColor,
  type BookmarkRecord,
  type BookmarkTargetKind,
} from "../../shared/bookmarks";
import { useDrawerDismiss } from "@/hooks/use-drawer-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { isQuoteBookmarkChangedInDom } from "@/lib/bookmark-quotes";
import { bringBookmarkToComposer, jumpToBookmark } from "@/lib/bookmark-jump";
import { deleteBookmarkApi, useThreadBookmarks } from "@/state/bookmarks";
import { useStore, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import {
  BOOKMARK_SWATCH,
  BookmarkKindIcon,
  BookmarkPopoverEditor,
  bookmarkKindLabel,
  bookmarkSummaryText,
  formatBookmarkTime,
  type BookmarkDraftTarget,
} from "./BookmarkShared";

export function ThreadBookmarksDrawer({
  threadId,
  botId,
  isGroup,
  sourceLabel,
  messages,
  onClose,
}: {
  threadId: string;
  botId: string;
  isGroup: boolean;
  sourceLabel: string;
  messages: readonly Message[];
  onClose: () => void;
}) {
  const { state, dispatch } = useStore();
  const storeRef = useStoreRef();
  const showThreads = useShowThreads();
  const { items, loading } = useThreadBookmarks(threadId);
  const [kindFilter, setKindFilter] = useState<BookmarkTargetKind | "all">("all");
  const [colorFilter, setColorFilter] = useState<BookmarkColor | "all">("all");
  const [sortMode, setSortMode] = useState<"created" | "message">("created");
  const [editing, setEditing] = useState<BookmarkDraftTarget | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  useDrawerDismiss(drawerRef, onClose);

  const messageOrder = useMemo(() => {
    const map = new Map<string, number>();
    messages.forEach((m, index) => map.set(m.id, index));
    return map;
  }, [messages]);

  const filtered = useMemo(() => {
    const list = items.filter((bm) => {
      if (kindFilter !== "all" && bm.targetKind !== kindFilter) return false;
      if (colorFilter !== "all" && bm.color !== colorFilter) return false;
      return true;
    });
    if (sortMode === "message") {
      return [...list].sort((a, b) => {
        const ai = a.messageId && messageOrder.has(a.messageId) ? messageOrder.get(a.messageId)! : Number.MAX_SAFE_INTEGER;
        const bi = b.messageId && messageOrder.has(b.messageId) ? messageOrder.get(b.messageId)! : Number.MAX_SAFE_INTEGER;
        if (ai !== bi) return ai - bi;
        return (a.offsetStart ?? 0) - (b.offsetStart ?? 0) || a.createdAt - b.createdAt;
      });
    }
    return [...list].sort((a, b) => b.createdAt - a.createdAt);
  }, [items, kindFilter, colorFilter, sortMode, messageOrder]);

  const handleJump = async (bookmark: BookmarkRecord) => {
    setStatusMessage(null);
    const res = await jumpToBookmark(bookmark, () => storeRef.state(), dispatch, showThreads);
    if (res.status === "detached") {
      setStatusMessage(t("bookmarks.jump.detached"));
    } else if (res.status === "unavailable") {
      setStatusMessage(t("bookmarks.jump.unavailable"));
    }
  };

  const handleBring = (bookmark: BookmarkRecord) => {
    bringBookmarkToComposer(bookmark, state, dispatch, {
      sourceLabel,
      notePrefix: t("bookmarks.composer.notePrefix"),
      targetDraft: { botId, threadId, isGroup },
    });
  };

  return (
    <>
    <div data-doro-drawer-scrim="" aria-hidden="true" className="doro-drawer-scrim" onClick={onClose} />
    <aside
      ref={drawerRef}
      data-bookmarks-drawer=""
      data-doro-side-drawer="bookmarks"
      aria-label={t("bookmarks.drawer.title")}
      className="doro-side-drawer flex h-full w-[min(23rem,100vw)] shrink-0 flex-col border-s border-hairline bg-panel text-ink"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/60 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Bookmark size={16} className="shrink-0 text-accent" />
          <h2 className="truncate text-[14px] font-semibold">{t("bookmarks.drawer.title")}</h2>
          <span className="rounded-full bg-raised px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
            {items.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => dispatch({ type: "showBookmarks" })}
            title={t("bookmarks.hub.openAll")}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-accent hover:bg-raised"
          >
            <Library size={13} />
            <span>{t("bookmarks.hub.openAll")}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>
      </header>

      <div className="shrink-0 space-y-2 border-b border-hairline/40 px-3.5 py-2.5">
        <div className="flex flex-wrap gap-1">
          {(["all", ...BOOKMARK_TARGET_KINDS] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              onClick={() => setKindFilter(kind)}
              className={cn(
                "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                kindFilter === kind ? "bg-accent text-white" : "bg-raised/70 text-ink-secondary hover:bg-raised hover:text-ink",
              )}
            >
              {kind === "all" ? t("bookmarks.kind.all") : bookmarkKindLabel(kind)}
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setColorFilter("all")}
              className={cn(
                "rounded-full px-2 py-0.5 text-[11px]",
                colorFilter === "all" ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:text-ink",
              )}
            >
              {t("bookmarks.color.all")}
            </button>
            {BOOKMARK_COLORS.map((color) => {
              const active = colorFilter === color;
              return (
                <button
                  key={color}
                  type="button"
                  aria-label={t(BOOKMARK_SWATCH[color].labelKey)}
                  title={t(BOOKMARK_SWATCH[color].labelKey)}
                  onClick={() => setColorFilter(active ? "all" : color)}
                  className={cn(
                    "size-3.5 rounded-full transition-transform",
                    BOOKMARK_SWATCH[color].dot,
                    active ? "scale-125 ring-2 ring-ink ring-offset-1 ring-offset-panel" : "opacity-70 hover:opacity-100",
                  )}
                />
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => setSortMode((s) => (s === "created" ? "message" : "created"))}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <ArrowDownUp size={11} />
            <span>{t(sortMode === "created" ? "bookmarks.drawer.sortCreated" : "bookmarks.drawer.sortMessage")}</span>
          </button>
        </div>
      </div>

      {statusMessage && (
        <div role="status" className="mx-3.5 mt-2 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[11px] text-ink">
          {statusMessage}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
        {loading && items.length === 0 ? (
          <div className="py-10 text-center text-[12px] text-ink-secondary">{t("bookmarks.common.loading")}</div>
        ) : filtered.length === 0 ? (
          <div className="py-12 text-center text-[12px] text-ink-secondary">
            {items.length === 0 ? t("bookmarks.drawer.empty") : t("bookmarks.hub.emptyFiltered")}
          </div>
        ) : (
          <div className="space-y-2.5">
            {filtered.map((bm) => {
              const swatch = BOOKMARK_SWATCH[bm.color];
              const media = bm.targetKind === "media" ? parseBookmarkMediaRef(bm.mediaRef) : null;
              const changedInDom = typeof document !== "undefined" && isQuoteBookmarkChangedInDom(document, bm);
              return (
                <article
                  key={bm.id}
                  data-bookmark-card={bm.color}
                  className={cn(
                    "doro-bookmark-card rounded-xl border border-hairline/45 border-l-[3px] bg-card p-3 shadow-xs transition-colors",
                    swatch.border,
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-ink-tertiary">
                    <span className="inline-flex items-center gap-1 font-medium text-ink-secondary">
                      <BookmarkKindIcon kind={bm.targetKind} size={11} className={swatch.badge} />
                      <span>{bookmarkKindLabel(bm.targetKind)}</span>
                    </span>
                    <span className="tabular-nums">{formatBookmarkTime(bm.createdAt)}</span>
                  </div>

                  {(bm.detached || changedInDom) && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {bm.detached && (
                        <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">
                          {t("bookmarks.badge.detached")}
                        </span>
                      )}
                      {changedInDom && (
                        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                          {t("bookmarks.badge.changed")}
                        </span>
                      )}
                    </div>
                  )}

                  {bm.targetKind === "media" && bm.mediaThumb && (
                    <div className="mt-2 overflow-hidden rounded-lg border border-hairline/30 bg-inset">
                      <img src={bm.mediaThumb} alt={media?.name ?? ""} className="max-h-36 w-full object-cover" />
                    </div>
                  )}

                  {(() => {
                    const safeHref = bm.targetKind === "link" ? sanitizeSafeLinkUrl(bm.linkUrl) : null;
                    if (safeHref) {
                      return (
                        <a
                          href={safeHref}
                          target="_blank"
                          rel="noreferrer"
                          dir="auto"
                          className="mt-1.5 flex items-center gap-1 text-[12px] font-medium text-accent hover:underline"
                        >
                          <span className="min-w-0 flex-1 truncate">{bm.linkTitle || safeHref}</span>
                          <ExternalLink size={11} className="shrink-0" />
                        </a>
                      );
                    }
                    return (
                      <div dir="auto" className="mt-1.5 line-clamp-4 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink">
                        {bookmarkSummaryText(bm)}
                      </div>
                    );
                  })()}

                  {bm.note.trim() && (
                    <div dir="auto" className="mt-2 rounded-lg bg-inset/80 px-2.5 py-1.5 text-[12px] leading-snug text-ink-secondary whitespace-pre-wrap break-words">
                      {bm.note}
                    </div>
                  )}

                  {bm.tags.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {bm.tags.map((tag) => (
                        <span key={tag} className="rounded-full bg-raised px-2 py-0.5 text-[10px] text-ink-secondary">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-2.5 flex items-center justify-between gap-1 border-t border-hairline/25 pt-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleJump(bm)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-raised hover:text-ink"
                      >
                        <CornerDownRight size={12} />
                        <span>{t("bookmarks.action.jump")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleBring(bm)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-accent hover:bg-raised"
                      >
                        <MessageSquarePlus size={12} />
                        <span>{t("bookmarks.action.bringToChat")}</span>
                      </button>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          setEditing({
                            existing: bm,
                            threadId: bm.threadId,
                            botId: bm.botId,
                            isGroup: bm.isGroup,
                            messageId: bm.messageId,
                            targetKind: bm.targetKind,
                            changedInDom,
                          })
                        }
                        aria-label={t("bookmarks.action.edit")}
                        title={t("bookmarks.action.edit")}
                        className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteBookmarkApi(bm.id)}
                        aria-label={t("bookmarks.action.delete")}
                        title={t("bookmarks.action.delete")}
                        className="rounded-md p-1 text-ink-secondary hover:bg-danger/10 hover:text-danger"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {editing && (
        <BookmarkPopoverEditor
          draft={editing}
          onClose={() => setEditing(null)}
        />
      )}
    </aside>
    </>
  );
}
