import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  Bookmark,
  BookmarkCheck,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Link2,
  MessageSquare,
  Quote,
  Trash2,
  X,
} from "lucide-react";
import {
  BOOKMARK_COLORS,
  normalizeBookmarkTags,
  parseBookmarkMediaRef,
  sanitizeSafeLinkUrl,
  type BookmarkColor,
  type BookmarkRecord,
  type BookmarkTargetKind,
} from "../../shared/bookmarks";
import type { BookmarkMode } from "@/state/message-mutations-client";
import { createBookmarkApi, deleteBookmarkApi, updateBookmarkApi } from "@/state/bookmarks";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { ConfirmDialog } from "./ConfirmDialog";

export const BOOKMARK_SWATCH: Record<
  BookmarkColor,
  { dot: string; border: string; bgSoft: string; badge: string; labelKey: "bookmarks.color.amber" | "bookmarks.color.emerald" | "bookmarks.color.sky" | "bookmarks.color.rose" }
> = {
  amber: {
    dot: "bg-amber-400",
    border: "border-l-amber-400",
    bgSoft: "bg-amber-400/12",
    badge: "text-amber-500 dark:text-amber-400",
    labelKey: "bookmarks.color.amber",
  },
  emerald: {
    dot: "bg-emerald-400",
    border: "border-l-emerald-400",
    bgSoft: "bg-emerald-400/12",
    badge: "text-emerald-500 dark:text-emerald-400",
    labelKey: "bookmarks.color.emerald",
  },
  sky: {
    dot: "bg-sky-400",
    border: "border-l-sky-400",
    bgSoft: "bg-sky-400/12",
    badge: "text-sky-500 dark:text-sky-400",
    labelKey: "bookmarks.color.sky",
  },
  rose: {
    dot: "bg-rose-400",
    border: "border-l-rose-400",
    bgSoft: "bg-rose-400/12",
    badge: "text-rose-500 dark:text-rose-400",
    labelKey: "bookmarks.color.rose",
  },
};

export function BookmarkKindIcon({ kind, size = 13, className }: { kind: BookmarkTargetKind; size?: number; className?: string }) {
  if (kind === "quote") return <Quote size={size} className={className} aria-hidden="true" />;
  if (kind === "link") return <Link2 size={size} className={className} aria-hidden="true" />;
  if (kind === "media") return <ImageIcon size={size} className={className} aria-hidden="true" />;
  return <MessageSquare size={size} className={className} aria-hidden="true" />;
}

export function bookmarkKindLabel(kind: BookmarkTargetKind): string {
  if (kind === "quote") return t("bookmarks.kind.quote");
  if (kind === "link") return t("bookmarks.kind.link");
  if (kind === "media") return t("bookmarks.kind.media");
  return t("bookmarks.kind.message");
}

export function bookmarkSummaryText(bookmark: BookmarkRecord): string {
  if (bookmark.targetKind === "link") {
    return bookmark.linkTitle?.trim() || bookmark.linkUrl || "";
  }
  if (bookmark.targetKind === "media") {
    const parsed = parseBookmarkMediaRef(bookmark.mediaRef);
    return parsed?.name || bookmark.quoteExact?.trim() || t("bookmarks.kind.media");
  }
  return bookmark.quoteExact?.trim() || t("bookmarks.kind.message");
}

export function formatBookmarkTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat(intlLocale(), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return "";
  }
}

export function BookmarkColorPicker({
  value,
  onChange,
  size = "md",
}: {
  value: BookmarkColor;
  onChange: (color: BookmarkColor) => void;
  size?: "sm" | "md";
}) {
  return (
    <div role="radiogroup" aria-label={t("bookmarks.editor.colorLabel")} className="flex items-center gap-2">
      {BOOKMARK_COLORS.map((color) => {
        const swatch = BOOKMARK_SWATCH[color];
        const label = t(swatch.labelKey);
        const active = value === color;
        return (
          <button
            key={color}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={label}
            title={label}
            onClick={() => onChange(color)}
            className={cn(
              "rounded-full transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
              size === "sm" ? "size-4" : "size-5",
              swatch.dot,
              active ? "scale-110 ring-2 ring-ink ring-offset-2 ring-offset-panel" : "opacity-75 hover:opacity-100",
            )}
          />
        );
      })}
    </div>
  );
}

export interface BookmarkDraftTarget {
  existing?: BookmarkRecord;
  threadId: string;
  botId: string;
  isGroup: boolean;
  messageId: string | null;
  targetKind: BookmarkTargetKind;
  color?: BookmarkColor;
  quoteExact?: string | null;
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
  offsetStart?: number | null;
  offsetEnd?: number | null;
  linkUrl?: string | null;
  linkTitle?: string | null;
  mediaRef?: string | null;
  mediaThumb?: string | null;
  changedInDom?: boolean;
  point?: { left: number; top: number };
}

export function BookmarkPopoverEditor({
  draft,
  onSaved,
  onDeleted,
  onClose,
}: {
  draft: BookmarkDraftTarget;
  onSaved?: (bookmark: BookmarkRecord) => void;
  onDeleted?: (id: string) => void;
  onClose: () => void;
}) {
  const existing = draft.existing;
  const [color, setColor] = useState<BookmarkColor>(existing?.color ?? draft.color ?? "amber");
  const [note, setNote] = useState(existing?.note ?? "");
  const [tagsInput, setTagsInput] = useState((existing?.tags ?? []).join(", "));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || typeof window === "undefined") return;
    if (!draft.point) return;
    const rect = el.getBoundingClientRect();
    const left = Math.max(12, Math.min(draft.point.left, window.innerWidth - rect.width - 12));
    const top = Math.max(12, Math.min(draft.point.top, window.innerHeight - rect.height - 12));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [draft.point]);

  useEffect(() => {
    textareaRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const previewText = existing ? bookmarkSummaryText(existing) : (
    draft.targetKind === "link"
      ? (draft.linkTitle || draft.linkUrl || "")
      : draft.targetKind === "media"
        ? (parseBookmarkMediaRef(draft.mediaRef)?.name || draft.quoteExact || "")
        : (draft.quoteExact || "")
  );

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const tags = normalizeBookmarkTags(tagsInput);
    try {
      let saved: BookmarkRecord;
      if (existing) {
        saved = await updateBookmarkApi(existing.id, { color, note, tags });
      } else {
        saved = await createBookmarkApi({
          threadId: draft.threadId,
          botId: draft.botId,
          isGroup: draft.isGroup,
          messageId: draft.messageId,
          targetKind: draft.targetKind,
          color,
          quoteExact: draft.quoteExact ?? null,
          quotePrefix: draft.quotePrefix ?? null,
          quoteSuffix: draft.quoteSuffix ?? null,
          offsetStart: draft.offsetStart ?? null,
          offsetEnd: draft.offsetEnd ?? null,
          linkUrl: sanitizeSafeLinkUrl(draft.linkUrl) ?? null,
          linkTitle: draft.linkTitle ?? null,
          mediaRef: draft.mediaRef ?? null,
          mediaThumb: draft.mediaThumb ?? null,
          note,
          tags,
        });
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("bookmarks.common.saveError"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!existing || saving) return;
    setSaving(true);
    try {
      await deleteBookmarkApi(existing.id);
      onDeleted?.(existing.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("bookmarks.common.saveError"));
      setSaving(false);
    }
  };

  const parsedTags = normalizeBookmarkTags(tagsInput);

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/25 p-3"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        data-bookmark-editor=""
        role="dialog"
        aria-modal="true"
        aria-label={t(existing ? "bookmarks.editor.titleEdit" : "bookmarks.editor.titleAdd")}
        style={draft.point ? {
          position: "fixed",
          left: typeof window !== "undefined" ? Math.max(12, Math.min(draft.point.left, Math.max(12, window.innerWidth - 428))) : draft.point.left,
          top: typeof window !== "undefined" ? Math.max(12, Math.min(draft.point.top, Math.max(12, window.innerHeight - 360))) : draft.point.top,
        } : undefined}
        className="max-h-[calc(100vh-1.5rem)] w-[min(26rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl border border-hairline/60 bg-panel p-4 text-ink shadow-2xl"
        onKeyDown={(event) => {
          event.stopPropagation();
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void handleSave();
          }
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
            <BookmarkCheck size={15} className={BOOKMARK_SWATCH[color].badge} />
            <span>{t(existing ? "bookmarks.editor.titleEdit" : "bookmarks.editor.titleAdd")}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("bookmarks.editor.cancel")}
            className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>

        {previewText && (
          <div className={cn("mt-2.5 max-h-24 overflow-auto rounded-lg border border-hairline/30 border-l-[3px] bg-inset px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary", BOOKMARK_SWATCH[color].border)}>
            <div className="mb-0.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-ink-tertiary">
              <BookmarkKindIcon kind={existing?.targetKind ?? draft.targetKind} size={11} />
              <span>{bookmarkKindLabel(existing?.targetKind ?? draft.targetKind)}</span>
              {draft.changedInDom && (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                  {t("bookmarks.badge.changed")}
                </span>
              )}
              {existing?.detached && (
                <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">
                  {t("bookmarks.badge.detached")}
                </span>
              )}
            </div>
            <div dir="auto" className="line-clamp-3 whitespace-pre-wrap break-words text-ink">
              {previewText}
            </div>
          </div>
        )}

        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-ink-secondary">{t("bookmarks.editor.colorLabel")}</span>
          <BookmarkColorPicker value={color} onChange={setColor} />
        </div>

        <label className="mt-3 block">
          <span className="mb-1 block text-[12px] font-medium text-ink-secondary">{t("bookmarks.editor.noteLabel")}</span>
          <textarea
            ref={textareaRef}
            dir="auto"
            rows={3}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t("bookmarks.editor.notePlaceholder")}
            className="w-full resize-y rounded-xl border border-hairline/45 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
          />
        </label>

        <label className="mt-2.5 block">
          <span className="mb-1 block text-[12px] font-medium text-ink-secondary">{t("bookmarks.editor.tagsLabel")}</span>
          <input
            type="text"
            dir="auto"
            value={tagsInput}
            onChange={(event) => setTagsInput(event.target.value)}
            placeholder={t("bookmarks.editor.tagsPlaceholder")}
            className="w-full rounded-xl border border-hairline/45 bg-inset px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
          />
        </label>

        {parsedTags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {parsedTags.map((tag) => (
              <span key={tag} className="inline-flex items-center rounded-full bg-raised px-2 py-0.5 text-[11px] text-ink-secondary">
                #{tag}
              </span>
            ))}
          </div>
        )}

        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}

        <div className="mt-4 flex items-center justify-between gap-2">
          {existing ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleDelete()}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] text-danger hover:bg-danger/10 disabled:opacity-50"
            >
              <Trash2 size={13} />
              <span>{t("bookmarks.editor.remove")}</span>
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-3 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"
            >
              {t("bookmarks.editor.cancel")}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="rounded-xl bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              {t("bookmarks.editor.save")}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function BookmarkCornerBadge({
  bookmark,
  onClick,
  align = "left",
}: {
  bookmark: BookmarkRecord;
  onClick: () => void;
  align?: "left" | "right";
}) {
  const swatch = BOOKMARK_SWATCH[bookmark.color];
  return (
    <button
      type="button"
      data-bookmark-corner={bookmark.color}
      onClick={onClick}
      aria-label={t("bookmarks.menu.edit")}
      title={bookmark.note ? bookmark.note : t("bookmarks.menu.edit")}
      className={cn(
        "doro-bookmark-corner inline-flex items-center gap-1 rounded-full border border-hairline/40 px-1.5 py-0.5 text-[11px] font-medium shadow-xs transition-transform hover:scale-105",
        swatch.bgSoft,
        swatch.badge,
        align === "right" ? "ms-auto" : "",
      )}
    >
      <BookmarkCheck size={11} className="fill-current" aria-hidden="true" />
      {bookmark.tags.length > 0 && (
        <span className="max-w-[7rem] truncate text-[10px] text-ink-secondary">
          #{bookmark.tags[0]}
        </span>
      )}
    </button>
  );
}

export function BookmarkNoteStrip({
  bookmarks,
  onEdit,
  align = "start",
}: {
  bookmarks: readonly BookmarkRecord[];
  onEdit: (bookmark: BookmarkRecord) => void;
  align?: "start" | "end";
}) {
  const noted = bookmarks.filter((bm) => bm.note.trim().length > 0 || bm.tags.length > 0);
  const [folded, setFolded] = useState(false);
  if (noted.length === 0) return null;

  return (
    <div className={cn("mt-1.5 flex max-w-full flex-col gap-1", align === "end" ? "items-end" : "items-start")}>
      {noted.length > 1 && (
        <button
          type="button"
          onClick={() => setFolded((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"
        >
          {folded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          <span>{noted.length === 1 ? t("bookmarks.badge.countOne") : t("bookmarks.badge.countMany", { count: noted.length })}</span>
        </button>
      )}
      {!folded && noted.map((bm) => {
        const swatch = BOOKMARK_SWATCH[bm.color];
        return (
          <button
            key={bm.id}
            type="button"
            data-bookmark-note-strip={bm.color}
            onClick={() => onEdit(bm)}
            className={cn(
              "doro-bookmark-note-strip group/note flex max-w-[min(32rem,100%)] items-start gap-2 rounded-lg border border-hairline/35 border-l-[3px] bg-panel/85 px-2.5 py-1.5 text-left text-[12px] text-ink shadow-xs transition-colors hover:bg-raised/80",
              swatch.border,
            )}
          >
            <BookmarkKindIcon kind={bm.targetKind} size={12} className={cn("mt-0.5 shrink-0", swatch.badge)} />
            <div className="min-w-0 flex-1">
              {bm.targetKind === "quote" && bm.quoteExact && (
                <div dir="auto" className="mb-0.5 truncate text-[11px] italic text-ink-tertiary">
                  “{bm.quoteExact}”
                </div>
              )}
              {bm.note.trim() && (
                <div dir="auto" className="whitespace-pre-wrap break-words leading-snug text-ink">
                  {bm.note}
                </div>
              )}
              {bm.tags.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {bm.tags.map((tag) => (
                    <span key={tag} className="rounded-full bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function BookmarkDeleteConfirmDialog({
  open,
  count,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  count: number;
  onCancel: () => void;
  onConfirm: (mode: BookmarkMode) => void;
}) {
  const [keepDetached, setKeepDetached] = useState(true);
  useEffect(() => {
    if (open) setKeepDetached(true);
  }, [open]);

  return (
    <ConfirmDialog
      open={open}
      title={t("bookmarks.deleteConfirm.title")}
      confirmLabel={t("bookmarks.deleteConfirm.confirm")}
      tone="danger"
      body={
        <span className="flex flex-col gap-3">
          <span>
            {count === 1
              ? t("bookmarks.deleteConfirm.bodyOne")
              : t("bookmarks.deleteConfirm.bodyMany", { count })}
          </span>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-2.5 py-2 text-[12px] text-ink">
            <input
              type="checkbox"
              checked={keepDetached}
              onChange={(event) => setKeepDetached(event.target.checked)}
              className="size-4 accent-accent"
            />
            <span>{t("bookmarks.deleteConfirm.keepLabel")}</span>
          </label>
        </span>
      }
      onCancel={onCancel}
      onConfirm={() => onConfirm(keepDetached ? "detach" : "delete")}
    />
  );
}

export function BookmarkHeaderButton({
  count,
  open,
  onClick,
  style,
}: {
  count: number;
  open: boolean;
  onClick: () => void;
  style?: CSSProperties;
}) {
  const label = count > 0
    ? t("bookmarks.drawer.buttonTitle", { count })
    : t("bookmarks.drawer.buttonEmptyTitle");
  return (
    <button
      type="button"
      data-testid="thread-bookmarks-toggle"
      style={style}
      onClick={onClick}
      aria-label={label}
      aria-pressed={open}
      title={label}
      className={cn(
        "relative flex size-8 items-center justify-center rounded-full transition-colors hover:bg-ink/[0.06]",
        open ? "text-accent" : "text-ink-secondary hover:text-ink",
      )}
    >
      <Bookmark size={17} className={open || count > 0 ? "fill-accent/20" : undefined} />
      {count > 0 && (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}
