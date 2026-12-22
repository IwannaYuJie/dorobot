import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileCode2,
  FolderKanban,
  GitBranch,
  History,
  MessageSquareQuote,
  Paperclip,
  Pencil,
  RotateCcw,
  StickyNote,
  X,
} from "lucide-react";

import type { TaskBoardAssigneeChip, TaskBoardItem } from "../../shared/task-board";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import {
  jumpToAssigneeThread,
  jumpToProjectLeadThread,
  jumpToProjectMainWindow,
} from "@/lib/task-board-nav";
import { useStore } from "@/state/store";
import { fetchTaskBoardItemApi, patchTaskBoardItemApi } from "@/state/task-board";
import { assigneeDotClass, formatRelativeAge, phaseBadgeInfo } from "./TaskBoardCard";

type ExecutionNode = {
  key: string;
  chip: TaskBoardAssigneeChip;
  children: ExecutionNode[];
};

function buildExecutionTree(item: TaskBoardItem): {
  showSeparateLeadHeader: boolean;
  roots: ExecutionNode[];
} {
  const assignees = item.assignees ?? [];
  const hasLeadInAssignees = assignees.some(
    (a) => a.role === "lead" || (item.leadBotId && a.botId === item.leadBotId && a.threadId === item.leadThreadId),
  );
  const byAssignmentId = new Map<string, ExecutionNode>();
  const allNodes: ExecutionNode[] = assignees.map((chip, idx) => {
    const node: ExecutionNode = {
      key: chip.assignmentId ?? `${chip.botId}:${chip.threadId}:${idx}`,
      chip,
      children: [],
    };
    if (chip.assignmentId) {
      byAssignmentId.set(chip.assignmentId, node);
    }
    return node;
  });

  const roots: ExecutionNode[] = [];
  for (const node of allNodes) {
    const parentId = node.chip.parentAssignmentId;
    const parent = parentId ? byAssignmentId.get(parentId) : undefined;
    if (parent && parent !== node) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return {
    showSeparateLeadHeader: Boolean(item.leadBotName && !hasLeadInAssignees),
    roots,
  };
}

function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return formatRelativeAge(ts);
  }
}

export function TaskBoardProjectSheet({
  item,
  onClose,
  onNavigateAway,
}: {
  item: TaskBoardItem | null;
  onClose: () => void;
  onNavigateAway?: () => void;
}) {
  const { state, dispatch } = useStore();
  const [hydrated, setHydrated] = useState<TaskBoardItem | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const close = useCallback(() => onCloseRef.current(), []);

  useEffect(() => {
    if (!item) {
      setHydrated(null);
      setEditingTitle(false);
      setEditingNote(false);
      setActionError(null);
      return;
    }
    setHydrated(item);
    setDraftTitle(item.customTitle ?? item.title);
    setDraftNote(item.manualNote ?? "");
    setEditingTitle(false);
    setEditingNote(false);
    setActionError(null);

    let cancelled = false;
    setSyncing(true);
    void fetchTaskBoardItemApi(item.id)
      .then((fresh) => {
        if (!cancelled && fresh) {
          setHydrated(fresh);
        }
      })
      .catch(() => {
        // Keep cached board item when detail sync fails.
      })
      .finally(() => {
        if (!cancelled) setSyncing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [item?.id]);

  // Keep local hydrated view aligned with live store/WS updates for the same id
  useEffect(() => {
    if (!item) return;
    setHydrated((prev) => {
      if (!prev || prev.id !== item.id) return item;
      const sameSpecPath = (item.specPath ?? "") === (prev.specPath ?? "");
      const prevExcerpt = prev.specExcerpt ?? "";
      const keepPrevExcerpt = sameSpecPath && Boolean(prevExcerpt) && (!item.specExcerpt || item.specExcerpt.length < prevExcerpt.length);
      return {
        ...prev,
        ...item,
        specExcerpt: keepPrevExcerpt ? prev.specExcerpt : (item.specExcerpt || prev.specExcerpt),
        verbatimRequest: item.verbatimRequest || prev.verbatimRequest,
        verbatimAttachments: item.verbatimAttachments?.length ? item.verbatimAttachments : prev.verbatimAttachments,
        iterations: item.iterations?.length ? item.iterations : prev.iterations,
        verificationSummary: item.verificationSummary || prev.verificationSummary,
      };
    });
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
          target.blur();
          return;
        }
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      prevFocus?.focus();
    };
  }, [item?.id, close]);

  const activeItem = hydrated ?? item;
  const specPath = (activeItem?.specPath ?? "").trim();
  const { state: copySpecState, copy: copySpecPath } = useCopyFeedback(specPath);

  const executionTree = useMemo(
    () => (activeItem ? buildExecutionTree(activeItem) : { showSeparateLeadHeader: false, roots: [] }),
    [activeItem],
  );

  if (!activeItem) return null;

  const badge = phaseBadgeInfo(activeItem.phase);
  const BadgeIcon = badge.icon;
  const displayTitle = (activeItem.customTitle?.trim() || activeItem.title).trim();
  const hasCustomTitle = Boolean(activeItem.customTitle && activeItem.customTitle.trim());
  const versionTag = (activeItem.versionTag ?? "").trim();
  const verbatimText = (activeItem.verbatimRequest ?? "").trim() || (activeItem.taskBrief ?? "").trim();
  const attachments = activeItem.verbatimAttachments ?? [];
  const specExcerpt = (activeItem.specExcerpt ?? "").trim();
  const iterations = activeItem.iterations ?? [];
  const verificationSummary = (activeItem.verificationSummary ?? "").trim();
  const noteText = (activeItem.manualNote ?? "").trim();
  const canOpenLead = Boolean(activeItem.leadBotId && activeItem.leadThreadId);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setActionError(null);
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const commitTitle = async () => {
    const trimmed = draftTitle.trim();
    setEditingTitle(false);
    if (!trimmed) {
      if (activeItem.customTitle !== null) {
        await runAction(async () => {
          await patchTaskBoardItemApi(activeItem.id, { customTitle: null });
          setHydrated((prev) => (prev ? { ...prev, customTitle: null } : prev));
        });
      }
      return;
    }
    if (trimmed === (activeItem.customTitle ?? activeItem.title)) return;
    await runAction(async () => {
      await patchTaskBoardItemApi(activeItem.id, { customTitle: trimmed });
      setHydrated((prev) => (prev ? { ...prev, customTitle: trimmed } : prev));
    });
  };

  const commitNote = async () => {
    const trimmed = draftNote.trim();
    setEditingNote(false);
    if (trimmed === noteText) return;
    await runAction(async () => {
      await patchTaskBoardItemApi(activeItem.id, { manualNote: trimmed });
      setHydrated((prev) => (prev ? { ...prev, manualNote: trimmed } : prev));
    });
  };

  const renderNode = (node: ExecutionNode, nested = false): React.ReactNode => {
    const { chip } = node;
    const isLeadNode = chip.role === "lead" || (activeItem.leadBotId && chip.botId === activeItem.leadBotId && chip.threadId === activeItem.leadThreadId);
    return (
      <div key={node.key} className={cn(nested && "ml-4 border-l border-hairline pl-3")}>
        <div
          data-testid={`project-sheet-node-${chip.botId}-${chip.threadId}`}
          className="flex items-start justify-between gap-2 rounded-xl border border-hairline/80 bg-card px-3 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={cn("size-2 shrink-0 rounded-full", assigneeDotClass(chip.state))} />
              <span className="truncate text-[12px] font-semibold text-ink">@{chip.botName}</span>
              <span
                className={cn(
                  "rounded-md px-1.5 py-0.5 text-[10px] font-medium leading-none",
                  isLeadNode ? "bg-accent/15 text-accent-text" : "bg-raised text-ink-secondary",
                )}
              >
                {t(isLeadNode ? "taskBoard.project.leadRole" : "taskBoard.project.specialistRole")}
              </span>
              <span className="text-[11px] text-ink-tertiary">{formatRelativeAge(chip.lastActivityAt)}</span>
            </div>
            {chip.summary?.trim() && (
              <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{chip.summary.trim()}</p>
            )}
          </div>
          <button
            type="button"
            data-testid={`project-sheet-node-jump-${chip.botId}-${chip.threadId}`}
            onClick={() => {
              jumpToAssigneeThread(dispatch, chip);
              onNavigateAway?.();
              close();
            }}
            title={t("taskBoard.project.openThread")}
            aria-label={t("taskBoard.project.openThread")}
            className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-lg border border-hairline bg-raised px-2 py-1 text-[11px] font-medium text-ink-secondary hover:border-accent/40 hover:text-accent-text"
          >
            <span>{t("taskBoard.project.openThread")}</span>
            <ArrowUpRight size={12} />
          </button>
        </div>
        {node.children.length > 0 && (
          <div className="mt-2 space-y-2">
            {node.children.map((child) => renderNode(child, true))}
          </div>
        )}
      </div>
    );
  };

  const sheetContent = (
    <div
      data-testid="task-board-project-sheet-backdrop"
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-sheet-title"
        data-testid="task-board-project-sheet"
        tabIndex={-1}
        className="flex h-full w-full max-w-[660px] flex-col border-l border-hairline bg-panel shadow-2xl outline-none"
      >
        {/* Header */}
        <header className="border-b border-hairline px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent-text">
                  <FolderKanban size={12} />
                  {activeItem.projectSlug || t("taskBoard.project.badge")}
                </span>
                <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium", badge.tone)}>
                  <BadgeIcon size={12} />
                  {badge.label}
                </span>
                {versionTag && (
                  <span
                    data-testid="project-sheet-version-tag"
                    className="inline-flex items-center rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 font-mono text-[11px] font-medium text-accent-text"
                  >
                    {versionTag}
                  </span>
                )}
                {iterations.length > 1 && (
                  <span className="inline-flex items-center rounded-full border border-hairline bg-raised px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                    {t("taskBoard.project.iterationBadge", { count: iterations.length })}
                  </span>
                )}
              </div>

              <div className="mt-2">
                {editingTitle ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      data-testid="project-sheet-title-input"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitTitle();
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingTitle(false);
                        }
                      }}
                      placeholder={t("taskBoard.renamePlaceholder")}
                      autoFocus
                      className="min-w-0 flex-1 rounded-lg border border-focus bg-inset px-2.5 py-1.5 text-[15px] font-semibold text-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      data-testid="project-sheet-title-save"
                      onClick={() => void commitTitle()}
                      className="rounded-lg bg-accent px-2.5 py-1.5 text-[12px] font-medium text-accent-ink"
                    >
                      <Check size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingTitle(false)}
                      className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised"
                    >
                      <X size={14} />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <h2 id="project-sheet-title" className="min-w-0 flex-1 text-[17px] font-semibold leading-snug text-ink">
                      {displayTitle}
                    </h2>
                    <button
                      type="button"
                      data-testid="project-sheet-rename-btn"
                      disabled={busy}
                      onClick={() => {
                        setDraftTitle(activeItem.customTitle ?? activeItem.title);
                        setEditingTitle(true);
                      }}
                      title={t("taskBoard.action.rename")}
                      aria-label={t("taskBoard.action.rename")}
                      className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
                    >
                      <Pencil size={13} />
                    </button>
                    {hasCustomTitle && (
                      <button
                        type="button"
                        data-testid="project-sheet-restore-title"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            await patchTaskBoardItemApi(activeItem.id, { customTitle: null });
                            setHydrated((prev) => (prev ? { ...prev, customTitle: null } : prev));
                          })
                        }
                        title={t("taskBoard.action.restoreAutoTitle")}
                        aria-label={t("taskBoard.action.restoreAutoTitle")}
                        className="rounded-lg p-1 text-accent-text hover:bg-raised"
                      >
                        <RotateCcw size={13} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            <button
              type="button"
              data-testid="project-sheet-close"
              onClick={close}
              aria-label={t("common.close")}
              className="rounded-xl p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <X size={17} />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="project-sheet-append-iteration"
              onClick={() => {
                const prefill = t("taskBoard.project.appendIterationPrefill", { title: displayTitle });
                jumpToProjectMainWindow(dispatch, activeItem, state.bots, prefill);
                onNavigateAway?.();
                close();
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink transition-opacity hover:opacity-90"
            >
              <ArrowUpRight size={14} />
              <span>{t("taskBoard.project.appendIteration")}</span>
            </button>

            <button
              type="button"
              data-testid="project-sheet-open-lead-thread"
              disabled={!canOpenLead}
              onClick={() => {
                if (jumpToProjectLeadThread(dispatch, activeItem)) {
                  onNavigateAway?.();
                  close();
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-card px-3 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-raised disabled:cursor-not-allowed disabled:opacity-45"
            >
              <GitBranch size={14} className="text-accent-text" />
              <span>{t("taskBoard.project.openLeadThread")}</span>
            </button>

            {syncing && (
              <span className="text-[11px] text-ink-tertiary">{t("taskBoard.project.loadingDetails")}</span>
            )}
          </div>

          {actionError && <div className="mt-2 text-[12px] text-danger">{actionError}</div>}
        </header>

        {/* Scrollable body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* 1. Original Request Snapshot */}
          <section data-testid="project-sheet-verbatim" className="space-y-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-secondary">
              <MessageSquareQuote size={14} className="text-accent-text" />
              <span>{t("taskBoard.project.section.verbatim")}</span>
            </div>
            {verbatimText ? (
              <blockquote className="rounded-xl border border-hairline bg-inset px-3.5 py-2.5 text-[13px] leading-relaxed text-ink whitespace-pre-wrap break-words">
                {verbatimText}
              </blockquote>
            ) : (
              <div className="rounded-xl border border-dashed border-hairline px-3.5 py-2.5 text-[12px] text-ink-tertiary">
                {t("taskBoard.project.section.verbatimEmpty")}
              </div>
            )}
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {attachments.map((att, idx) =>
                  att.url ? (
                    <a
                      key={`${att.name}:${idx}`}
                      href={att.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-card px-2.5 py-1 text-[11px] text-accent-text hover:bg-raised"
                    >
                      <Paperclip size={12} />
                      <span className="truncate max-w-[220px]">{att.name}</span>
                    </a>
                  ) : (
                    <span
                      key={`${att.name}:${idx}`}
                      title={att.path || att.name}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-card px-2.5 py-1 text-[11px] text-ink-secondary"
                    >
                      <Paperclip size={12} />
                      <span className="truncate max-w-[220px]">{att.name}</span>
                    </span>
                  ),
                )}
              </div>
            )}
          </section>

          {/* 2. Project Spec Summary */}
          <section data-testid="project-sheet-spec" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-secondary">
                <FileCode2 size={14} className="text-accent-text" />
                <span>{t("taskBoard.project.section.spec")}</span>
              </div>
              {specPath && (
                <button
                  type="button"
                  onClick={copySpecPath}
                  className="inline-flex items-center gap-1 rounded-lg border border-hairline bg-card px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"
                >
                  {copySpecState === "copied" ? <Check size={11} className="text-success" /> : <Copy size={11} />}
                  <span>{t(copySpecState === "copied" ? "taskBoard.project.copiedSpecPath" : "taskBoard.project.copySpecPath")}</span>
                </button>
              )}
            </div>
            {specPath || specExcerpt ? (
              <div className="space-y-2 rounded-xl border border-hairline bg-inset p-3">
                {specPath && (
                  <code className="block truncate rounded-md bg-card px-2 py-1 font-mono text-[11px] text-accent-text">
                    {specPath}
                  </code>
                )}
                {specExcerpt && (
                  <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[12px] leading-relaxed text-ink">
                    {specExcerpt}
                  </pre>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-hairline px-3.5 py-2.5 text-[12px] text-ink-tertiary">
                {t("taskBoard.project.section.specEmpty")}
              </div>
            )}
          </section>

          {/* 3. Multi-hop Execution Tree */}
          <section data-testid="project-sheet-topology" className="space-y-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-secondary">
              <GitBranch size={14} className="text-accent-text" />
              <span>{t("taskBoard.project.section.topology")}</span>
            </div>

            {!executionTree.showSeparateLeadHeader && executionTree.roots.length === 0 ? (
              <div className="rounded-xl border border-dashed border-hairline px-3.5 py-2.5 text-[12px] text-ink-tertiary">
                {t("taskBoard.project.section.topologyEmpty")}
              </div>
            ) : (
              <div className="space-y-2">
                {executionTree.showSeparateLeadHeader && activeItem.leadBotName && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/10 px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[12px] font-semibold text-accent-text">
                        @{activeItem.leadBotName}
                      </span>
                      <span className="rounded-md bg-panel/70 px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                        {t("taskBoard.project.leadRole")}
                      </span>
                    </div>
                    {canOpenLead && (
                      <button
                        type="button"
                        onClick={() => {
                          if (jumpToProjectLeadThread(dispatch, activeItem)) {
                            onNavigateAway?.();
                            close();
                          }
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-panel px-2 py-1 text-[11px] font-medium text-accent-text hover:bg-raised"
                      >
                        <span>{t("taskBoard.project.openThread")}</span>
                        <ArrowUpRight size={12} />
                      </button>
                    )}
                  </div>
                )}

                <div className={cn("space-y-2", executionTree.showSeparateLeadHeader && "ml-3 border-l border-hairline pl-3")}>
                  {executionTree.roots.map((node) => renderNode(node))}
                </div>
              </div>
            )}
          </section>

          {/* 4. Iterations Timeline */}
          {iterations.length > 0 && (
            <section data-testid="project-sheet-iterations" className="space-y-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-secondary">
                <History size={14} className="text-accent-text" />
                <span>{t("taskBoard.project.section.iterations")}</span>
              </div>
              <div className="space-y-2">
                {iterations.map((iter) => {
                  const done = Boolean(iter.completedAt);
                  return (
                    <div
                      key={`${iter.round}:${iter.requestedAt}`}
                      className="rounded-xl border border-hairline bg-card px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          {done ? (
                            <CheckCircle2 size={13} className="text-success" />
                          ) : (
                            <Clock size={13} className="text-accent-text" />
                          )}
                          <span className="text-[12px] font-semibold text-ink">
                            {t("taskBoard.project.roundLabel", { round: iter.round })}
                          </span>
                        </div>
                        <span className="text-[11px] text-ink-tertiary">{formatShortTime(iter.requestedAt)}</span>
                      </div>
                      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary whitespace-pre-wrap">
                        {iter.userPrompt}
                      </p>
                      {iter.summary?.trim() && (
                        <div className="mt-1.5 rounded-lg bg-inset px-2.5 py-1.5 text-[12px] leading-relaxed text-ink">
                          {iter.summary.trim()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 5. Verification Summary & Personal Note */}
          <section data-testid="project-sheet-verification" className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-secondary">
                <CheckCircle2 size={14} className="text-success" />
                <span>{t("taskBoard.project.section.verification")}</span>
              </div>
              {!editingNote && (
                <button
                  type="button"
                  data-testid="project-sheet-note-edit"
                  onClick={() => {
                    setDraftNote(activeItem.manualNote ?? "");
                    setEditingNote(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-hairline bg-card px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"
                >
                  <StickyNote size={11} />
                  <span>{t("taskBoard.action.editNote")}</span>
                </button>
              )}
            </div>

            {verificationSummary ? (
              <div className="rounded-xl border border-success/25 bg-inset px-3.5 py-2.5 text-[12px] leading-relaxed text-ink whitespace-pre-wrap">
                {verificationSummary}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-hairline px-3.5 py-2.5 text-[12px] text-ink-tertiary">
                {t("taskBoard.project.section.verificationEmpty")}
              </div>
            )}

            {editingNote ? (
              <div className="flex items-center gap-1.5">
                <input
                  data-testid="project-sheet-note-input"
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void commitNote();
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setEditingNote(false);
                    }
                  }}
                  placeholder={t("taskBoard.notePlaceholder")}
                  autoFocus
                  className="min-w-0 flex-1 rounded-lg border border-focus bg-inset px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-tertiary focus:outline-none"
                />
                <button
                  type="button"
                  data-testid="project-sheet-note-save"
                  onClick={() => void commitNote()}
                  className="rounded-lg bg-accent px-2.5 py-1.5 text-[12px] font-medium text-accent-ink"
                >
                  <Check size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingNote(false)}
                  className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised"
                >
                  <X size={13} />
                </button>
              </div>
            ) : noteText ? (
              <div
                data-testid="project-sheet-note"
                onClick={() => {
                  setDraftNote(activeItem.manualNote ?? "");
                  setEditingNote(true);
                }}
                className="flex cursor-pointer items-start gap-1.5 rounded-xl border border-hairline bg-card px-3 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"
              >
                <StickyNote size={13} className="mt-0.5 shrink-0" />
                <span className="shrink-0 font-medium text-ink">{t("taskBoard.section.note")}:</span>
                <span className="min-w-0 flex-1 break-words">{noteText}</span>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return sheetContent;
  return createPortal(sheetContent, document.body);
}
