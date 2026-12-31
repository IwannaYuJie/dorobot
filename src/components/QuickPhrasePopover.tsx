import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronUp,
  MessageSquareQuote,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import {
  createQuickPhraseApi,
  deleteQuickPhraseApi,
  reorderQuickPhrasesApi,
  updateQuickPhraseApi,
  useQuickPhrases,
} from "@/state/quick-phrases";
import {
  QUICK_PHRASES_MAX,
  QUICK_PHRASE_CONTENT_MAX,
  QUICK_PHRASE_TITLE_MAX,
  type QuickPhrase,
} from "../../shared/quick-phrases";
import { SIMPLE_CONTROL } from "./composer-simple";

export function insertPhraseAtSelection(
  currentText: string,
  phraseContent: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
): { text: string; caret: number } {
  const len = currentText.length;
  const rawStart = typeof selectionStart === "number" && Number.isFinite(selectionStart)
    ? Math.trunc(selectionStart)
    : len;
  const rawEnd = typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
    ? Math.trunc(selectionEnd)
    : rawStart;
  const start = Math.max(0, Math.min(len, rawStart));
  const end = Math.max(start, Math.min(len, rawEnd));
  const text = `${currentText.slice(0, start)}${phraseContent}${currentText.slice(end)}`;
  return { text, caret: start + phraseContent.length };
}

export function filterQuickPhrases(
  phrases: readonly QuickPhrase[],
  query: string,
): QuickPhrase[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...phrases];
  return phrases.filter(
    (item) =>
      item.title.toLowerCase().includes(needle)
      || item.content.toLowerCase().includes(needle),
  );
}

export function moveQuickPhraseOrder(
  phrases: readonly Pick<QuickPhrase, "id">[],
  id: string,
  direction: -1 | 1,
): string[] | null {
  const index = phrases.findIndex((item) => item.id === id);
  if (index < 0) return null;
  const target = index + direction;
  if (target < 0 || target >= phrases.length) return null;
  const ids = phrases.map((item) => item.id);
  const [moved] = ids.splice(index, 1);
  ids.splice(target, 0, moved!);
  return ids;
}

export function canAddQuickPhrase(count: number, max = QUICK_PHRASES_MAX): boolean {
  return count < max;
}

export function shouldIgnoreQuickPhraseKey(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  composingState: boolean,
): boolean {
  return composingState || imeComposing(event);
}

export interface QuickPhrasePopoverProps {
  disabled?: boolean;
  simpleDock?: boolean;
  singleRow?: boolean;
  isComposing?: () => boolean;
  onInsert: (content: string) => void;
}

type EditorMode =
  | { kind: "closed" }
  | { kind: "create" }
  | { kind: "edit"; phrase: QuickPhrase };

export function QuickPhrasePopover({
  disabled = false,
  simpleDock = false,
  singleRow = false,
  isComposing,
  onInsert,
}: QuickPhrasePopoverProps) {
  const { phrases, max, loading, saving, error, unavailable } = useQuickPhrases();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (unavailable) setOpen(false);
  }, [unavailable]);
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorMode>({ kind: "closed" });
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [localComposing, setLocalComposing] = useState(false);
  const [position, setPosition] = useState<{ left: number; bottom: number; width: number }>({
    left: 12,
    bottom: 72,
    width: 340,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(352, Math.max(240, vw - 16));
    const left = Math.max(8, Math.min(rect.left, vw - width - 8));
    const bottom = Math.max(8, vh - rect.top + 8);
    setPosition({ left, bottom, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    const root = document.getElementById("root");
    const resize = singleRow && root ? new ResizeObserver(onResize) : null;
    if (root) resize?.observe(root);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [open, singleRow, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (shouldIgnoreQuickPhraseKey(event, localComposing)) return;
      event.preventDefault();
      event.stopPropagation();
      if (editor.kind !== "closed") {
        setEditor({ kind: "closed" });
        setFormError(null);
      } else {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, localComposing, editor.kind]);

  const filtered = useMemo(() => filterQuickPhrases(phrases, query), [phrases, query]);
  const atLimit = !canAddQuickPhrase(phrases.length, max);
  const isFiltering = query.trim().length > 0;

  const openCreate = () => {
    if (atLimit) return;
    setDraftTitle("");
    setDraftContent("");
    setFormError(null);
    setEditor({ kind: "create" });
  };

  const openEdit = (phrase: QuickPhrase) => {
    setDraftTitle(phrase.title);
    setDraftContent(phrase.content);
    setFormError(null);
    setEditor({ kind: "edit", phrase });
  };

  const handleSave = async () => {
    if (saving || localComposing) return;
    const trimmedContent = draftContent.trim();
    if (!trimmedContent) {
      setFormError(t("quickPhrases.contentRequired"));
      return;
    }
    setFormError(null);
    try {
      if (editor.kind === "create") {
        await createQuickPhraseApi({
          title: draftTitle.trim() || undefined,
          content: draftContent,
        });
      } else if (editor.kind === "edit") {
        await updateQuickPhraseApi(editor.phrase.id, {
          title: draftTitle.trim(),
          content: draftContent,
        });
      }
      setEditor({ kind: "closed" });
      setDraftTitle("");
      setDraftContent("");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMove = async (id: string, direction: -1 | 1) => {
    if (saving || isFiltering) return;
    const nextIds = moveQuickPhraseOrder(phrases, id, direction);
    if (!nextIds) return;
    try {
      await reorderQuickPhrasesApi(nextIds);
    } catch {
      // Store error state displays the server message.
    }
  };

  const handleDelete = async (id: string) => {
    if (saving) return;
    try {
      await deleteQuickPhraseApi(id);
      if (editor.kind === "edit" && editor.phrase.id === id) {
        setEditor({ kind: "closed" });
      }
    } catch {
      // Store error state displays the server message.
    }
  };

  const handleInsert = (phrase: QuickPhrase) => {
    if (disabled || isComposing?.() || localComposing) return;
    onInsert(phrase.content);
    setOpen(false);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled || unavailable}
        onClick={() => setOpen((prev) => !prev)}
        aria-label={t("quickPhrases.buttonAria")}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={unavailable && error ? error : t("quickPhrases.buttonTitle")}
        data-testid="quick-phrases-trigger"
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-45",
          singleRow
            ? "size-11 bg-composer text-ink ring-1 ring-composer-ring hover:bg-ink/[0.1]"
            : simpleDock
              ? SIMPLE_CONTROL
              : "size-8 text-ink-secondary hover:bg-control hover:text-ink",
          open && "text-accent",
        )}
      >
        <MessageSquareQuote size={singleRow ? 18 : simpleDock ? 15 : 16} strokeWidth={1.75} absoluteStrokeWidth />
      </button>

      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="false"
          aria-label={t("quickPhrases.title")}
          data-testid="quick-phrases-popover"
          style={{
            left: `${position.left}px`,
            bottom: `${position.bottom}px`,
            width: `${position.width}px`,
            maxHeight: singleRow ? `min(27rem, calc(100dvh - ${position.bottom + 8}px - env(safe-area-inset-top, 0px)))` : undefined,
          }}
          className="fixed z-[75] flex max-h-[min(27rem,calc(100dvh-5.5rem))] flex-col overflow-hidden rounded-2xl border border-hairline/55 bg-panel shadow-2xl max-md:overflow-y-auto max-md:[&_input]:text-base max-md:[&_textarea]:text-base"
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/35 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[13px] font-semibold text-ink">
                {t("quickPhrases.title")}
              </span>
              <span
                data-testid="quick-phrases-count"
                className={cn(
                  "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
                  atLimit
                    ? "bg-warning/15 text-warning"
                    : "bg-inset text-ink-secondary",
                )}
              >
                {t("quickPhrases.countBadge", { count: phrases.length, max })}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={atLimit || saving}
                onClick={openCreate}
                title={atLimit ? t("quickPhrases.limitReached", { max }) : t("quickPhrases.addButton")}
                data-testid="quick-phrases-add"
                className="inline-flex items-center gap-1 rounded-lg bg-accent/12 px-2.5 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Plus size={13} />
                {t("quickPhrases.addButton")}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t("quickPhrases.close")}
                className="flex size-7 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
              >
                <X size={14} />
              </button>
            </div>
          </header>

          <div className="shrink-0 border-b border-hairline/30 px-3 py-2">
            <div className="relative flex items-center">
              <Search size={13} className="pointer-events-none absolute left-2.5 text-ink-tertiary" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onCompositionStart={() => setLocalComposing(true)}
                onCompositionEnd={() => setLocalComposing(false)}
                onKeyDown={(event) => {
                  if (shouldIgnoreQuickPhraseKey(event.nativeEvent, localComposing)) return;
                }}
                placeholder={t("quickPhrases.searchPlaceholder")}
                aria-label={t("quickPhrases.searchPlaceholder")}
                data-testid="quick-phrases-search"
                className="w-full rounded-lg border border-hairline/45 bg-inset py-1.5 pl-8 pr-2.5 text-[12px] text-ink placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
              />
            </div>
          </div>

          {editor.kind !== "closed" && (
            <div
              className="shrink-0 space-y-2 border-b border-hairline/35 bg-inset/55 px-3 py-2.5"
              data-testid="quick-phrases-editor"
            >
              <input
                type="text"
                value={draftTitle}
                maxLength={QUICK_PHRASE_TITLE_MAX}
                onChange={(event) => setDraftTitle(event.target.value)}
                onCompositionStart={() => setLocalComposing(true)}
                onCompositionEnd={() => setLocalComposing(false)}
                onKeyDown={(event) => {
                  if (shouldIgnoreQuickPhraseKey(event.nativeEvent, localComposing)) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder={t("quickPhrases.titlePlaceholder")}
                aria-label={t("quickPhrases.titlePlaceholder")}
                className="w-full rounded-lg border border-hairline/45 bg-card px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
              />
              <textarea
                rows={3}
                value={draftContent}
                maxLength={QUICK_PHRASE_CONTENT_MAX}
                onChange={(event) => setDraftContent(event.target.value)}
                onCompositionStart={() => setLocalComposing(true)}
                onCompositionEnd={() => setLocalComposing(false)}
                onKeyDown={(event) => {
                  if (shouldIgnoreQuickPhraseKey(event.nativeEvent, localComposing)) return;
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder={t("quickPhrases.contentPlaceholder")}
                aria-label={t("quickPhrases.contentPlaceholder")}
                className="w-full resize-none rounded-lg border border-hairline/45 bg-card px-2.5 py-1.5 text-[12px] leading-relaxed text-ink placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
              />
              {formError && (
                <p role="alert" className="text-[11px] text-danger">
                  {formError}
                </p>
              )}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setEditor({ kind: "closed" });
                    setFormError(null);
                  }}
                  className="rounded-lg border border-hairline/45 px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"
                >
                  {t("quickPhrases.cancel")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  data-testid="quick-phrases-save"
                  className="rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-50"
                >
                  {t("quickPhrases.save")}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="shrink-0 border-b border-danger/25 bg-danger/10 px-3 py-1.5 text-[11px] text-danger">
              {error}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {loading && phrases.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] text-ink-secondary">
                {t("common.checking")}
              </p>
            ) : phrases.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] leading-relaxed text-ink-secondary">
                {t("quickPhrases.empty")}
              </p>
            ) : filtered.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] text-ink-secondary">
                {t("quickPhrases.noMatch")}
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {filtered.map((phrase, index) => {
                  const first = index === 0;
                  const last = index === filtered.length - 1;
                  return (
                    <li
                      key={phrase.id}
                      data-testid={`quick-phrase-item-${phrase.id}`}
                      className="group flex min-w-0 items-center gap-1 rounded-xl px-2 py-1.5 transition-colors hover:bg-raised/70"
                    >
                      <button
                        type="button"
                        onClick={() => handleInsert(phrase)}
                        className="min-w-0 flex-1 text-left focus-visible:outline-none"
                      >
                        <div className="truncate text-[12px] font-medium text-ink">
                          {phrase.title}
                        </div>
                        <div className="truncate text-[11px] text-ink-secondary">
                          {phrase.content}
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {!isFiltering && (
                          <>
                            <button
                              type="button"
                              disabled={first || saving}
                              onClick={() => void handleMove(phrase.id, -1)}
                              aria-label={t("quickPhrases.moveUp")}
                              title={t("quickPhrases.moveUp")}
                              className="flex size-6 items-center justify-center rounded-md text-ink-tertiary hover:bg-control hover:text-ink disabled:opacity-30"
                            >
                              <ChevronUp size={13} />
                            </button>
                            <button
                              type="button"
                              disabled={last || saving}
                              onClick={() => void handleMove(phrase.id, 1)}
                              aria-label={t("quickPhrases.moveDown")}
                              title={t("quickPhrases.moveDown")}
                              className="flex size-6 items-center justify-center rounded-md text-ink-tertiary hover:bg-control hover:text-ink disabled:opacity-30"
                            >
                              <ChevronDown size={13} />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => openEdit(phrase)}
                          aria-label={t("quickPhrases.edit")}
                          title={t("quickPhrases.edit")}
                          className="flex size-6 items-center justify-center rounded-md text-ink-tertiary hover:bg-control hover:text-ink disabled:opacity-30"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleDelete(phrase.id)}
                          aria-label={t("quickPhrases.delete")}
                          title={t("quickPhrases.delete")}
                          className="flex size-6 items-center justify-center rounded-md text-ink-tertiary hover:bg-danger/15 hover:text-danger disabled:opacity-30"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
