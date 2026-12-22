import { Select } from "./Select";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  CheckSquare,
  CornerDownRight,
  Download,
  ExternalLink,
  FileText,
  Globe,
  MessageSquarePlus,
  Pencil,
  Search,
  Square,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  BOOKMARK_COLORS,
  BOOKMARK_TARGET_KINDS,
  parseBookmarkMediaRef,
  sanitizeSafeLinkUrl,
  type BookmarkBotCount,
  type BookmarkColor,
  type BookmarkRecord,
  type BookmarkTagCount,
  type BookmarkTargetKind,
} from "../../shared/bookmarks";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { bringBookmarkToComposer, jumpToBookmark } from "@/lib/bookmark-jump";
import {
  deleteBookmarkApi,
  exportBookmarksMarkdownApi,
  fetchGlobalBookmarks,
  useBookmarksMutationRevision,
} from "@/state/bookmarks";
import { useStore } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { WindowDragStrip } from "./DesktopCapabilities";
import {
  BOOKMARK_SWATCH,
  BookmarkKindIcon,
  BookmarkPopoverEditor,
  bookmarkKindLabel,
  bookmarkSummaryText,
  formatBookmarkTime,
  type BookmarkDraftTarget,
} from "./BookmarkShared";

function triggerMarkdownDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function linkDomain(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

const HUB_PAGE_SIZE = 200;

export function BookmarkHubView() {
  const { state, dispatch } = useStore();
  const storeRef = useStoreRef();
  const showThreads = useShowThreads();
  const mutationRevision = useBookmarksMutationRevision();

  const [kind, setKind] = useState<BookmarkTargetKind | "all">("all");
  const [color, setColor] = useState<BookmarkColor | "all">("all");
  const [botId, setBotId] = useState<string>("");
  const [tag, setTag] = useState<string>("");
  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [items, setItems] = useState<BookmarkRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [tags, setTags] = useState<BookmarkTagCount[]>([]);
  const [sources, setSources] = useState<BookmarkBotCount[]>([]);
  const [countsByKind, setCountsByKind] = useState<Record<BookmarkTargetKind, number>>({
    message: 0,
    quote: 0,
    link: 0,
    media: 0,
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const requestSeqRef = useRef(0);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<BookmarkDraftTarget | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryInput.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const reload = useCallback(async (background = false) => {
    const seq = ++requestSeqRef.current;
    if (!background) setLoading(true);
    try {
      const res = await fetchGlobalBookmarks({
        kind,
        color,
        botId: botId || undefined,
        tag: tag || undefined,
        q: debouncedQuery || undefined,
        limit: HUB_PAGE_SIZE,
        offset: 0,
      });
      if (seq !== requestSeqRef.current) return;
      setItems(res.items);
      setTotal(res.total);
      setTags(res.tags);
      setSources(res.sources);
      setCountsByKind(res.countsByKind);
    } catch {
      if (seq !== requestSeqRef.current) return;
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [kind, color, botId, tag, debouncedQuery]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || items.length >= total) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    try {
      const res = await fetchGlobalBookmarks({
        kind,
        color,
        botId: botId || undefined,
        tag: tag || undefined,
        q: debouncedQuery || undefined,
        limit: HUB_PAGE_SIZE,
        offset: items.length,
      });
      if (seq !== requestSeqRef.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...res.items.filter((x) => !seen.has(x.id))];
      });
      setTotal(res.total);
      setTags(res.tags);
      setSources(res.sources);
      setCountsByKind(res.countsByKind);
    } finally {
      setLoadingMore(false);
    }
  }, [loading, loadingMore, items.length, total, kind, color, botId, tag, debouncedQuery]);

  useEffect(() => {
    void reload(false);
  }, [reload]);

  const lastMutationRevisionRef = useRef(mutationRevision);
  useEffect(() => {
    if (mutationRevision === lastMutationRevisionRef.current) return;
    lastMutationRevisionRef.current = mutationRevision;
    const timer = window.setTimeout(() => {
      void reload(true);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [mutationRevision, reload]);

  const sourceNames = useMemo(() => {
    const map = new Map<string, { name: string; isGroup: boolean }>();
    for (const bot of state.bots) map.set(`bot:${bot.id}`, { name: bot.name, isGroup: false });
    for (const group of state.groups) map.set(`group:${group.id}`, { name: group.name, isGroup: true });
    return map;
  }, [state.bots, state.groups]);

  const resolveSourceName = useCallback(
    (id: string, isGroup: boolean) => {
      const entry = sourceNames.get(`${isGroup ? "group" : "bot"}:${id}`);
      return entry?.name ?? id;
    },
    [sourceNames],
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setStatusBanner(null);
    try {
      const ids = selectMode && selectedIds.size > 0 ? Array.from(selectedIds) : undefined;
      const res = await exportBookmarksMarkdownApi(
        ids
          ? { ids }
          : { kind, color, botId: botId || undefined, tag: tag || undefined, q: debouncedQuery || undefined },
      );
      triggerMarkdownDownload(res.filename, res.markdown);
      setStatusBanner(t("bookmarks.hub.exported", { count: res.count }));
    } catch {
      setStatusBanner(t("bookmarks.hub.exportError"));
    } finally {
      setExporting(false);
    }
  };

  const handleJump = async (bm: BookmarkRecord) => {
    setStatusBanner(null);
    const res = await jumpToBookmark(bm, () => storeRef.state(), dispatch, showThreads);
    if (res.status === "detached") setStatusBanner(t("bookmarks.jump.detached"));
    else if (res.status === "unavailable") setStatusBanner(t("bookmarks.jump.unavailable"));
  };

  const handleBring = (bm: BookmarkRecord) => {
    bringBookmarkToComposer(bm, state, dispatch, {
      sourceLabel: resolveSourceName(bm.botId, bm.isGroup),
      notePrefix: t("bookmarks.composer.notePrefix"),
    });
  };

  const allCount = countsByKind.message + countsByKind.quote + countsByKind.link + countsByKind.media;
  const hasFilters = kind !== "all" || color !== "all" || Boolean(botId) || Boolean(tag) || Boolean(debouncedQuery);

  return (
    <main data-look="bookmarks" className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-app text-ink">
      <WindowDragStrip />

      <header className="shrink-0 border-b border-hairline/50 px-5 py-4 pl-12 md:px-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
              <Bookmark size={18} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-[17px] font-semibold text-ink">{t("bookmarks.hub.title")}</h1>
                <span className="rounded-full bg-raised px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
                  {total}
                </span>
              </div>
              <p className="truncate text-[12px] text-ink-secondary">{t("bookmarks.hub.subtitle")}</p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setSelectMode((v) => !v);
                setSelectedIds(new Set());
              }}
              className={cn(
                "rounded-xl border border-hairline/50 px-3 py-1.5 text-[12px] font-medium transition-colors",
                selectMode ? "border-accent/50 bg-accent/10 text-accent" : "bg-panel text-ink-secondary hover:bg-raised hover:text-ink",
              )}
            >
              {selectMode ? t("bookmarks.hub.doneSelect") : t("bookmarks.hub.selectMode")}
            </button>
            <button
              type="button"
              disabled={exporting || items.length === 0}
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-45"
            >
              <Download size={14} />
              <span>
                {selectMode && selectedIds.size > 0
                  ? t("bookmarks.hub.exportSelected", { count: selectedIds.size })
                  : t("bookmarks.hub.export")}
              </span>
            </button>
          </div>
        </div>

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border border-hairline/50 bg-panel px-3 py-1.5 focus-within:border-accent">
            <Search size={15} className="shrink-0 text-ink-secondary" />
            <input
              type="text"
              dir="auto"
              value={queryInput}
              onChange={(event) => setQueryInput(event.target.value)}
              placeholder={t("bookmarks.hub.searchPlaceholder")}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => setQueryInput("")}
                aria-label={t("bookmarks.hub.clearSearch")}
                className="rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <Select
            aria-label={t("bookmarks.hub.allSources")}
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
            size="sm"
            className="max-w-[14rem]"
          >
            <option value="">{t("bookmarks.hub.allSources")}</option>
            {sources.map((src) => (
              <option key={`${src.isGroup ? "g" : "b"}:${src.botId}`} value={src.botId}>
                {resolveSourceName(src.botId, src.isGroup)} ({src.count})
              </option>
            ))}
          </Select>

          <div className="flex items-center gap-1.5 rounded-xl border border-hairline/50 bg-panel px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => setColor("all")}
              className={cn(
                "rounded-full px-1.5 py-0.5 text-[11px]",
                color === "all" ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:text-ink",
              )}
            >
              {t("bookmarks.color.all")}
            </button>
            {BOOKMARK_COLORS.map((c) => {
              const active = color === c;
              return (
                <button
                  key={c}
                  type="button"
                  aria-label={t(BOOKMARK_SWATCH[c].labelKey)}
                  title={t(BOOKMARK_SWATCH[c].labelKey)}
                  onClick={() => setColor(active ? "all" : c)}
                  className={cn(
                    "size-3.5 rounded-full transition-transform",
                    BOOKMARK_SWATCH[c].dot,
                    active ? "scale-125 ring-2 ring-ink ring-offset-1 ring-offset-panel" : "opacity-70 hover:opacity-100",
                  )}
                />
              );
            })}
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(["all", ...BOOKMARK_TARGET_KINDS] as const).map((k) => {
              const cnt = k === "all" ? allCount : countsByKind[k];
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKind(k)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition-colors",
                    kind === k ? "bg-accent text-white" : "bg-panel text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  {k !== "all" && <BookmarkKindIcon kind={k} size={12} />}
                  <span>{k === "all" ? t("bookmarks.kind.all") : bookmarkKindLabel(k)}</span>
                  <span className={cn("text-[11px] tabular-nums", kind === k ? "text-white/80" : "text-ink-tertiary")}>
                    {cnt}
                  </span>
                </button>
              );
            })}
          </div>

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setKind("all");
                setColor("all");
                setBotId("");
                setTag("");
                setQueryInput("");
              }}
              className="text-[12px] text-accent hover:underline"
            >
              {t("bookmarks.hub.clearFilters")}
            </button>
          )}
        </div>

        {tags.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTag("")}
              className={cn(
                "rounded-full px-2.5 py-0.5 text-[11px] transition-colors",
                tag === "" ? "bg-ink text-app font-medium" : "bg-raised/70 text-ink-secondary hover:bg-raised hover:text-ink",
              )}
            >
              {t("bookmarks.hub.allTags")}
            </button>
            {tags.slice(0, 24).map((tItem) => {
              const active = tag.toLowerCase() === tItem.tag.toLowerCase();
              return (
                <button
                  key={tItem.tag}
                  type="button"
                  onClick={() => setTag(active ? "" : tItem.tag)}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 text-[11px] transition-colors",
                    active ? "bg-accent text-white font-medium" : "bg-raised/70 text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  #{tItem.tag} <span className="opacity-70">{tItem.count}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>

      {statusBanner && (
        <div role="status" className="mx-6 mt-3 flex items-center justify-between rounded-xl border border-hairline/40 bg-panel px-3.5 py-2 text-[12px] text-ink">
          <span>{statusBanner}</span>
          <button type="button" onClick={() => setStatusBanner(null)} className="text-ink-secondary hover:text-ink">
            <X size={14} />
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 md:px-7">
        {loading && items.length === 0 ? (
          <div className="py-16 text-center text-[13px] text-ink-secondary">{t("bookmarks.common.loading")}</div>
        ) : items.length === 0 ? (
          <div className="mx-auto max-w-md py-16 text-center">
            <Bookmark size={28} className="mx-auto mb-3 text-ink-tertiary" />
            <div className="text-[14px] font-medium text-ink">
              {hasFilters ? t("bookmarks.hub.emptyFiltered") : t("bookmarks.hub.empty")}
            </div>
            <p className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">
              {t("bookmarks.hub.emptyHint")}
            </p>
          </div>
        ) : kind === "media" ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {items.map((bm) => {
              const swatch = BOOKMARK_SWATCH[bm.color];
              const media = parseBookmarkMediaRef(bm.mediaRef);
              const srcName = resolveSourceName(bm.botId, bm.isGroup);
              const checked = selectedIds.has(bm.id);
              return (
                <article
                  key={bm.id}
                  data-bookmark-card={bm.color}
                  className={cn(
                    "doro-bookmark-card flex flex-col overflow-hidden rounded-2xl border border-hairline/45 bg-card shadow-xs",
                    checked && "ring-2 ring-accent",
                  )}
                >
                  <div className="relative aspect-[4/3] bg-inset">
                    {bm.mediaThumb ? (
                      <img src={bm.mediaThumb} alt={media?.name ?? ""} className="size-full object-cover" />
                    ) : (
                      <div className="flex size-full flex-col items-center justify-center gap-1.5 p-3 text-ink-secondary">
                        <FileText size={26} />
                        <span className="max-w-full truncate text-[12px]">{media?.name ?? t("bookmarks.kind.media")}</span>
                      </div>
                    )}
                    <span className={cn("absolute left-2.5 top-2.5 size-2.5 rounded-full ring-2 ring-card", swatch.dot)} />
                    {selectMode && (
                      <button
                        type="button"
                        onClick={() => toggleSelect(bm.id)}
                        className="absolute right-2.5 top-2.5 rounded-lg bg-panel/90 p-1 text-ink shadow"
                      >
                        {checked ? <CheckSquare size={15} className="text-accent" /> : <Square size={15} />}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-1 flex-col p-3">
                    <div className="truncate text-[13px] font-medium text-ink" title={media?.name}>
                      {media?.name ?? t("bookmarks.kind.media")}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-tertiary">
                      {bm.isGroup && <Users size={11} />}
                      <span className="truncate">{srcName}</span>
                      <span>·</span>
                      <span className="tabular-nums">{formatBookmarkTime(bm.createdAt)}</span>
                    </div>
                    {bm.note.trim() && (
                      <p dir="auto" className="mt-2 line-clamp-3 text-[12px] text-ink-secondary">{bm.note}</p>
                    )}
                    {bm.tags.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {bm.tags.map((tName) => (
                          <span key={tName} className="rounded-full bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">#{tName}</span>
                        ))}
                      </div>
                    )}
                    <div className="mt-auto flex items-center justify-between gap-1 pt-2.5">
                      <div className="flex items-center gap-1">
                        <button type="button" onClick={() => void handleJump(bm)} className="rounded-md px-1.5 py-1 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink">
                          <CornerDownRight size={12} className="inline me-1" />{t("bookmarks.action.jump")}
                        </button>
                        <button type="button" onClick={() => handleBring(bm)} className="rounded-md px-1.5 py-1 text-[11px] text-accent hover:bg-raised">
                          <MessageSquarePlus size={12} className="inline me-1" />{t("bookmarks.action.bringToChat")}
                        </button>
                      </div>
                      <div className="flex items-center gap-0.5">
                        <button type="button" aria-label={t("bookmarks.action.edit")} onClick={() => setEditing({ existing: bm, threadId: bm.threadId, botId: bm.botId, isGroup: bm.isGroup, messageId: bm.messageId, targetKind: bm.targetKind })} className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink">
                          <Pencil size={12} />
                        </button>
                        <button type="button" aria-label={t("bookmarks.action.delete")} onClick={() => void deleteBookmarkApi(bm.id)} className="rounded-md p-1 text-ink-secondary hover:bg-danger/10 hover:text-danger">
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : kind === "link" ? (
          <div className="mx-auto max-w-4xl space-y-2">
            {items.map((bm) => {
              const swatch = BOOKMARK_SWATCH[bm.color];
              const domain = linkDomain(bm.linkUrl);
              const srcName = resolveSourceName(bm.botId, bm.isGroup);
              const checked = selectedIds.has(bm.id);
              return (
                <article
                  key={bm.id}
                  data-bookmark-card={bm.color}
                  className={cn(
                    "doro-bookmark-card flex items-start justify-between gap-3 rounded-xl border border-hairline/45 border-l-[3px] bg-card px-3.5 py-2.5 shadow-xs",
                    swatch.border,
                    checked && "ring-2 ring-accent",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    {selectMode && (
                      <button type="button" onClick={() => toggleSelect(bm.id)} className="mt-0.5 text-ink-secondary hover:text-ink">
                        {checked ? <CheckSquare size={15} className="text-accent" /> : <Square size={15} />}
                      </button>
                    )}
                    <Globe size={15} className="mt-1 shrink-0 text-ink-secondary" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {(() => {
                          const safeHref = sanitizeSafeLinkUrl(bm.linkUrl);
                          if (safeHref) {
                            return (
                              <a href={safeHref} target="_blank" rel="noreferrer" dir="auto" className="inline-flex max-w-full items-center gap-1 text-[13px] font-medium text-accent hover:underline">
                                <span className="truncate">{bm.linkTitle || safeHref}</span>
                                <ExternalLink size={11} className="shrink-0" />
                              </a>
                            );
                          }
                          return <span className="text-[13px] font-medium text-ink">{bm.linkTitle || bm.linkUrl}</span>;
                        })()}
                        {domain && <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-ink-tertiary">{domain}</span>}
                      </div>
                      {bm.note.trim() && (
                        <div dir="auto" className="mt-1 text-[12px] text-ink-secondary">{bm.note}</div>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-ink-tertiary">
                        <span>{srcName}</span>
                        <span>·</span>
                        <span className="tabular-nums">{formatBookmarkTime(bm.createdAt)}</span>
                        {bm.tags.map((tName) => (
                          <span key={tName} className="rounded-full bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">#{tName}</span>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button type="button" onClick={() => void handleJump(bm)} title={t("bookmarks.action.jump")} className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink">
                      <CornerDownRight size={14} />
                    </button>
                    <button type="button" onClick={() => handleBring(bm)} title={t("bookmarks.action.bringToChat")} className="rounded-lg p-1.5 text-accent hover:bg-raised">
                      <MessageSquarePlus size={14} />
                    </button>
                    <button type="button" onClick={() => setEditing({ existing: bm, threadId: bm.threadId, botId: bm.botId, isGroup: bm.isGroup, messageId: bm.messageId, targetKind: bm.targetKind })} title={t("bookmarks.action.edit")} className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink">
                      <Pencil size={14} />
                    </button>
                    <button type="button" onClick={() => void deleteBookmarkApi(bm.id)} title={t("bookmarks.action.delete")} className="rounded-lg p-1.5 text-ink-secondary hover:bg-danger/10 hover:text-danger">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="columns-1 gap-3.5 md:columns-2 xl:columns-3">
            {items.map((bm) => {
              const swatch = BOOKMARK_SWATCH[bm.color];
              const media = bm.targetKind === "media" ? parseBookmarkMediaRef(bm.mediaRef) : null;
              const srcName = resolveSourceName(bm.botId, bm.isGroup);
              const checked = selectedIds.has(bm.id);
              return (
                <article
                  key={bm.id}
                  data-bookmark-card={bm.color}
                  className={cn(
                    "doro-bookmark-card mb-3.5 break-inside-avoid rounded-2xl border border-hairline/45 border-l-[3px] bg-card p-3.5 shadow-xs transition-shadow hover:shadow-md",
                    swatch.border,
                    checked && "ring-2 ring-accent",
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-ink-tertiary">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {selectMode && (
                        <button type="button" onClick={() => toggleSelect(bm.id)} className="text-ink-secondary hover:text-ink">
                          {checked ? <CheckSquare size={14} className="text-accent" /> : <Square size={14} />}
                        </button>
                      )}
                      <BookmarkKindIcon kind={bm.targetKind} size={12} className={swatch.badge} />
                      <span className="font-medium text-ink-secondary">{bookmarkKindLabel(bm.targetKind)}</span>
                      <span>·</span>
                      <span className="truncate">{srcName}</span>
                    </div>
                    <span className="shrink-0 tabular-nums">{formatBookmarkTime(bm.createdAt)}</span>
                  </div>

                  {bm.detached && (
                    <div className="mt-1.5">
                      <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">
                        {t("bookmarks.badge.detached")}
                      </span>
                    </div>
                  )}

                  {bm.targetKind === "media" && bm.mediaThumb && (
                    <div className="mt-2 overflow-hidden rounded-xl border border-hairline/30 bg-inset">
                      <img src={bm.mediaThumb} alt={media?.name ?? ""} className="max-h-48 w-full object-cover" />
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
                          className="mt-2 inline-flex max-w-full items-center gap-1 text-[13px] font-medium text-accent hover:underline"
                        >
                          <span className="truncate">{bm.linkTitle || safeHref}</span>
                          <ExternalLink size={12} className="shrink-0" />
                        </a>
                      );
                    }
                    return (
                      <div dir="auto" className="mt-2 line-clamp-6 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink">
                        {bookmarkSummaryText(bm)}
                      </div>
                    );
                  })()}

                  {bm.note.trim() && (
                    <div dir="auto" className="mt-2.5 rounded-xl bg-inset/80 px-3 py-2 text-[12px] leading-relaxed text-ink-secondary whitespace-pre-wrap break-words">
                      {bm.note}
                    </div>
                  )}

                  {bm.tags.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {bm.tags.map((tName) => (
                        <span key={tName} className="rounded-full bg-raised px-2 py-0.5 text-[10px] text-ink-secondary">
                          #{tName}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-3 flex items-center justify-between gap-1 border-t border-hairline/25 pt-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleJump(bm)}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-raised hover:text-ink"
                      >
                        <CornerDownRight size={12} />
                        <span>{t("bookmarks.action.jump")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleBring(bm)}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-accent hover:bg-raised"
                      >
                        <MessageSquarePlus size={12} />
                        <span>{t("bookmarks.action.bringToChat")}</span>
                      </button>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={t("bookmarks.action.edit")}
                        onClick={() => setEditing({ existing: bm, threadId: bm.threadId, botId: bm.botId, isGroup: bm.isGroup, messageId: bm.messageId, targetKind: bm.targetKind })}
                        className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label={t("bookmarks.action.delete")}
                        onClick={() => void deleteBookmarkApi(bm.id)}
                        className="rounded-lg p-1.5 text-ink-secondary hover:bg-danger/10 hover:text-danger"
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
        {!loading && items.length < total && (
          <div className="mt-5 flex justify-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadMore()}
              className="rounded-xl border border-hairline/50 bg-panel px-4 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
            >
              {t("bookmarks.hub.loadMore", { shown: items.length, total })}
            </button>
          </div>
        )}
      </div>

      {editing && (
        <BookmarkPopoverEditor
          draft={editing}
          onClose={() => setEditing(null)}
        />
      )}
    </main>
  );
}
