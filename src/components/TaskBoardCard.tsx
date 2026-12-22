import { useState, type CSSProperties } from "react";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  ClipboardList,
  Compass,
  FolderKanban,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  StickyNote,
  Trash2,
  X,
  Zap,
} from "lucide-react";

import { deduplicateAssigneeChips, type TaskBoardAssigneeChip, type TaskBoardItem, type TaskBoardPhase } from "../../shared/task-board";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { jumpToAssigneeThread, jumpToProjectLeadThread, jumpToTaskMainline } from "@/lib/task-board-nav";
import { deleteTaskBoardItemApi, patchTaskBoardItemApi } from "@/state/task-board";
import { useStore } from "@/state/store";
import { BotAvatar } from "./Avatar";
import type { BotStatusAvatarKey } from "../../shared/bot-avatar";

export function formatRelativeAge(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

export function phaseBadgeInfo(phase: TaskBoardPhase) {
  switch (phase) {
    case "planning":
      return {
        label: t("taskBoard.phase.planning"),
        tone: "bg-accent/12 text-accent-text border-accent/25",
        icon: Compass,
      };
    case "running":
      return {
        label: t("taskBoard.phase.running"),
        tone: "bg-accent/15 text-accent-text border-accent/30",
        icon: Zap,
      };
    case "queued":
      return {
        label: t("taskBoard.phase.queued"),
        tone: "bg-raised text-ink-secondary border-hairline",
        icon: Clock,
      };
    case "verifying":
      return {
        label: t("taskBoard.phase.verifying"),
        tone: "bg-accent/12 text-accent-text border-accent/25",
        icon: PauseCircle,
      };
    case "needs_input":
      return {
        label: t("taskBoard.phase.needsInput"),
        tone: "bg-warning/15 text-warning border-warning/40",
        icon: AlertCircle,
      };
    case "failed":
      return {
        label: t("taskBoard.phase.failed"),
        tone: "bg-danger/15 text-danger border-danger/35",
        icon: AlertCircle,
      };
    case "manual":
      return {
        label: t("taskBoard.phase.manual"),
        tone: "bg-raised text-ink border-hairline",
        icon: ClipboardList,
      };
    case "completed":
    default:
      return {
        label: t("taskBoard.phase.completed"),
        tone: "bg-success/15 text-success border-success/35",
        icon: CheckCircle2,
      };
  }
}

export function progressDotClass(phase: TaskBoardPhase): string {
  switch (phase) {
    case "planning":
    case "running":
    case "verifying":
      return "bg-accent animate-pulse";
    case "needs_input":
      return "bg-warning animate-pulse";
    case "failed":
      return "bg-danger";
    case "completed":
      return "bg-success";
    case "queued":
    case "manual":
    default:
      return "bg-ink-secondary";
  }
}

export function progressBlockTone(phase: TaskBoardPhase): string {
  switch (phase) {
    case "needs_input":
      return "border-warning/35 bg-inset";
    case "failed":
      return "border-danger/35 bg-inset";
    case "planning":
    case "running":
    case "verifying":
      return "border-accent/25 bg-inset";
    case "completed":
      return "border-success/25 bg-inset";
    case "queued":
    case "manual":
    default:
      return "border-hairline/80 bg-inset";
  }
}

export function assigneeDotClass(state: TaskBoardAssigneeChip["state"], interruptedByChief?: boolean): string {
  if (state === "cancelled" && interruptedByChief) return "bg-warning";
  switch (state) {
    case "running":
      return "bg-accent animate-pulse";
    case "needs_input":
      return "bg-warning animate-pulse";
    case "queued":
    case "waiting":
      return "bg-ink-secondary";
    case "failed":
    case "cancelled":
      return "bg-danger";
    case "completed":
    default:
      return "bg-success";
  }
}

export function TaskBoardHeaderButton({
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
    ? t("taskBoard.drawer.buttonTitle", { count })
    : t("taskBoard.drawer.buttonEmptyTitle");
  return (
    <button
      type="button"
      data-testid="task-board-drawer-toggle"
      style={style}
      onClick={onClick}
      aria-label={label}
      aria-pressed={open}
      title={label}
      className={cn(
        "relative flex size-8 items-center justify-center rounded-full transition-colors hover:bg-ink/[0.06]",
        open ? "text-accent-text" : "text-ink-secondary hover:text-ink",
      )}
    >
      <ClipboardList size={16} />
      {count > 0 && (
        <span
          aria-hidden="true"
          className="absolute -right-0.5 -top-0.5 flex min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-4 text-accent-ink"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}

export function TaskBoardCard({
  item,
  compact = false,
  onAfterJump,
  onOpenProject,
}: {
  item: TaskBoardItem;
  compact?: boolean;
  onAfterJump?: () => void;
  onOpenProject?: (item: TaskBoardItem) => void;
}) {
  const { state, dispatch } = useStore();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(item.customTitle ?? item.title);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState(item.manualNote ?? "");
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const runCardAction = async (fn: () => Promise<void>) => {
    if (busyAction) return;
    setActionError(null);
    setBusyAction(true);
    try {
      await fn();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyAction(false);
    }
  };

  const isProject = item.kind === "project";
  const supportsAutoTitle = item.kind === "thread" || isProject;
  const badge = phaseBadgeInfo(item.phase);
  const BadgeIcon = badge.icon;
  const hasCustomTitle = supportsAutoTitle && Boolean(item.customTitle && item.customTitle.trim());
  const displayTitle = (item.customTitle?.trim() || item.title).trim();
  const taskBrief = (item.taskBrief ?? "").trim();
  const normalizedBrief = taskBrief.replace(/^任务目标[：:]\s*/u, "").trim();
  const showTaskBrief = Boolean(normalizedBrief) && normalizedBrief !== displayTitle;
  const noteText = (item.manualNote ?? "").trim();
  const rawProgress = (item.progressText || item.summary || "").trim();
  const progressText = item.kind === "manual" && noteText && rawProgress === noteText ? "" : rawProgress;
  const versionTag = (item.versionTag ?? "").trim();
  const iterationCount = item.iterations?.length ?? 0;
  const leadName = (item.leadBotName ?? "").trim();
  const leadBot = item.leadBotId ? state.bots.find((candidate) => candidate.id === item.leadBotId) : undefined;
  const chipStatusKey = (chipState: TaskBoardAssigneeChip["state"]): BotStatusAvatarKey | undefined => {
    switch (chipState) {
      case "running": return "working";
      case "needs_input":
      case "failed": return "alerting";
      case "queued": return "busy";
      case "waiting": return "handoff";
      default: return undefined;
    }
  };
  const rawVisibleAssignees = isProject && leadName
    ? item.assignees.filter((chip) => chip.role !== "lead")
    : item.assignees;
  const visibleAssignees = deduplicateAssigneeChips(rawVisibleAssignees);
  const displayProgressStep = visibleAssignees.length < rawVisibleAssignees.length
    ? {
        completed: visibleAssignees.filter((chip) => chip.state === "completed").length,
        total: visibleAssignees.length,
      }
    : item.progressStep;
  const hasProgressStep = Boolean(displayProgressStep && displayProgressStep.total > 0);
  const canJumpMainline = Boolean(item.originThreadId || item.publisherBotId || item.groupId);
  const canOpenProject = isProject && Boolean(onOpenProject);
  const cardClickable = canOpenProject || (!isProject && canJumpMainline) || (isProject && canJumpMainline);

  const handleMainClick = () => {
    if (editing || editingNote) return;
    if (canOpenProject) {
      onOpenProject?.(item);
      return;
    }
    if (!canJumpMainline) return;
    jumpToTaskMainline(dispatch, item);
    onAfterJump?.();
  };

  const commitRename = async () => {
    const trimmed = draftTitle.trim();
    setEditing(false);
    if (supportsAutoTitle) {
      if (!trimmed) {
        if (item.customTitle !== null) {
          await runCardAction(() => patchTaskBoardItemApi(item.id, { customTitle: null }));
        }
        return;
      }
      if (trimmed === (item.customTitle ?? item.title)) return;
      await runCardAction(() => patchTaskBoardItemApi(item.id, { customTitle: trimmed }));
      return;
    }
    if (!trimmed || trimmed === (item.customTitle ?? item.title)) return;
    await runCardAction(() => patchTaskBoardItemApi(item.id, { customTitle: trimmed }));
  };

  const commitNote = async () => {
    const trimmed = draftNote.trim();
    setEditingNote(false);
    if (trimmed === noteText) return;
    await runCardAction(() => patchTaskBoardItemApi(item.id, { manualNote: trimmed }));
  };

  return (
    <div
      role={cardClickable ? "button" : undefined}
      tabIndex={cardClickable ? 0 : undefined}
      data-testid={`task-board-card-${item.id}`}
      onClick={handleMainClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (cardClickable && !editing && !editingNote && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          handleMainClick();
        }
      }}
      className={cn(
        "doro-taskboard-card group relative rounded-2xl border border-hairline bg-card transition-all",
        compact ? "p-3" : "p-4",
        cardClickable && "cursor-pointer hover:border-accent/45 hover:bg-raised/40",
        item.status === "needs_input" && "border-warning/45",
        item.pinned && "ring-1 ring-accent/25",
      )}
    >
      {/* Top meta & action bar */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium", badge.tone)}>
            <BadgeIcon size={12} />
            {badge.label}
          </span>
          {versionTag && (
            <span
              data-testid={`task-version-tag-${item.id}`}
              className="inline-flex items-center gap-1 rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 font-mono text-[10px] font-medium text-accent-text"
            >
              {versionTag}
            </span>
          )}
          {iterationCount > 1 && (
            <span
              data-testid={`task-iteration-badge-${item.id}`}
              className="inline-flex items-center rounded-full border border-hairline bg-raised px-2 py-0.5 text-[10px] font-medium text-ink-secondary"
            >
              {t("taskBoard.project.iterationBadge", { count: iterationCount })}
            </span>
          )}
          {!isProject && item.publisherBotName && (
            <span className="inline-flex items-center gap-1 rounded-full bg-raised px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
              <span className="truncate max-w-[140px]">@{item.publisherBotName}</span>
            </span>
          )}
          {hasProgressStep && displayProgressStep && (
            <span
              data-testid={`task-progress-step-${item.id}`}
              title={t("taskBoard.progressStep", {
                completed: displayProgressStep.completed,
                total: displayProgressStep.total,
              })}
              aria-label={t("taskBoard.progressStep", {
                completed: displayProgressStep.completed,
                total: displayProgressStep.total,
              })}
              className="inline-flex items-center rounded-full border border-hairline bg-raised px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary"
            >
              {isProject
                ? t("taskBoard.project.stepBadge", {
                    completed: displayProgressStep.completed,
                    total: displayProgressStep.total,
                  })
                : `${displayProgressStep.completed}/${displayProgressStep.total}`}
            </span>
          )}
          <span className="text-[11px] text-ink-tertiary">{formatRelativeAge(item.lastActivityAt)}</span>
        </div>

        <div
          className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          {isProject && canJumpMainline && (
            <button
              type="button"
              data-testid={`task-open-mainline-${item.id}`}
              disabled={busyAction}
              onClick={() => {
                jumpToTaskMainline(dispatch, item);
                onAfterJump?.();
              }}
              title={t("taskBoard.project.openMainline")}
              aria-label={t("taskBoard.project.openMainline")}
              className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-accent-text"
            >
              <ArrowUpRight size={13} />
            </button>
          )}
          {item.kind === "manual" && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void runCardAction(() => patchTaskBoardItemApi(item.id, { completed: item.status !== "completed" }))}
              title={item.status === "completed" ? t("taskBoard.action.reopen") : t("taskBoard.action.complete")}
              aria-label={item.status === "completed" ? t("taskBoard.action.reopen") : t("taskBoard.action.complete")}
              className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <Check size={14} />
            </button>
          )}
          <button
            type="button"
            data-testid={`task-rename-btn-${item.id}`}
            disabled={busyAction}
            onClick={() => {
              setDraftTitle(item.customTitle ?? item.title);
              setEditing(true);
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
              data-testid={`task-restore-title-${item.id}`}
              disabled={busyAction}
              onClick={() => void runCardAction(() => patchTaskBoardItemApi(item.id, { customTitle: null }))}
              title={t("taskBoard.action.restoreAutoTitle")}
              aria-label={t("taskBoard.action.restoreAutoTitle")}
              className="rounded-lg p-1 text-accent-text hover:bg-raised"
            >
              <RotateCcw size={13} />
            </button>
          )}
          <button
            type="button"
            data-testid={`task-edit-note-${item.id}`}
            disabled={busyAction}
            onClick={() => {
              setDraftNote(item.manualNote ?? "");
              setEditingNote(true);
            }}
            title={t("taskBoard.action.editNote")}
            aria-label={t("taskBoard.action.editNote")}
            className={cn(
              "rounded-lg p-1 hover:bg-raised",
              noteText ? "text-accent-text" : "text-ink-secondary hover:text-ink",
            )}
          >
            <StickyNote size={13} />
          </button>
          <button
            type="button"
            disabled={busyAction}
            onClick={() => void runCardAction(() => patchTaskBoardItemApi(item.id, { pinned: !item.pinned }))}
            title={item.pinned ? t("taskBoard.action.unpin") : t("taskBoard.action.pin")}
            aria-label={item.pinned ? t("taskBoard.action.unpin") : t("taskBoard.action.pin")}
            className={cn("rounded-lg p-1 hover:bg-raised", item.pinned ? "text-accent-text" : "text-ink-secondary hover:text-ink")}
          >
            {item.pinned ? <PinOff size={13} /> : <Pin size={13} />}
          </button>
          <button
            type="button"
            disabled={busyAction}
            onClick={() => void runCardAction(() => patchTaskBoardItemApi(item.id, { archived: item.status !== "archived" }))}
            title={item.status === "archived" ? t("taskBoard.action.unarchive") : t("taskBoard.action.archive")}
            aria-label={item.status === "archived" ? t("taskBoard.action.unarchive") : t("taskBoard.action.archive")}
            className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            {item.status === "archived" ? <ArchiveRestore size={13} /> : <Archive size={13} />}
          </button>
          {item.kind === "manual" && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void runCardAction(() => deleteTaskBoardItemApi(item.id))}
              title={t("taskBoard.action.delete")}
              aria-label={t("taskBoard.action.delete")}
              className="rounded-lg p-1 text-ink-secondary hover:bg-danger/10 hover:text-danger"
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Section 1: Title (inline edit or display) */}
      <div className={compact ? "mt-1.5" : "mt-2"}>
        {editing ? (
          <div
            className="flex items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <input
              data-testid={`task-title-input-${item.id}`}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRename();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(false);
                }
              }}
              placeholder={supportsAutoTitle ? t("taskBoard.renamePlaceholder") : t("taskBoard.manualRenamePlaceholder")}
              autoFocus
              className="min-w-0 flex-1 rounded-lg border border-focus bg-inset px-2.5 py-1 text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none"
            />
            <button
              type="button"
              data-testid={`task-title-save-${item.id}`}
              onClick={() => void commitRename()}
              aria-label={t("taskBoard.action.rename")}
              className="rounded-lg bg-accent px-2 py-1 text-[12px] font-medium text-accent-ink"
            >
              <Check size={13} />
            </button>
            <button
              type="button"
              data-testid={`task-title-cancel-${item.id}`}
              onClick={() => setEditing(false)}
              aria-label={t("common.cancel")}
              className="rounded-lg px-1.5 py-1 text-ink-secondary hover:bg-raised"
            >
              <X size={13} />
            </button>
          </div>
        ) : (
          <div className="flex items-start gap-1.5">
            {isProject && (
              <FolderKanban size={15} className="mt-[3px] shrink-0 text-accent-text" />
            )}
            <div
              data-testid={`task-title-${item.id}`}
              className={cn(
                "min-w-0 flex-1 line-clamp-2 font-semibold text-ink",
                compact ? "text-[13px] leading-5" : "text-[14px] leading-5",
              )}
            >
              {displayTitle}
            </div>
            {hasCustomTitle && (
              <span
                data-testid={`task-custom-title-badge-${item.id}`}
                title={t("taskBoard.customTitleHint")}
                className="mt-0.5 shrink-0 rounded-md border border-accent/25 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent-text"
              >
                {t("taskBoard.customTitleBadge")}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Role & Execution Topology row for project cards */}
      {isProject && (leadName || visibleAssignees.length > 0) && (
        <div
          data-testid={`task-topology-${item.id}`}
          className={cn("flex flex-wrap items-center gap-1.5", compact ? "mt-1.5" : "mt-2")}
        >
          {leadName && (
            <div
              data-testid={`task-lead-badge-${item.id}`}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent/30 bg-accent/10 py-0.5 pl-2 pr-1 text-[11px] font-medium text-accent-text"
            >
              {leadBot && <BotAvatar bot={leadBot} deriveStatusFromBot size={16} animated={false} />}
              <span className="truncate max-w-[140px]">@{leadName}</span>
              <span className="text-[10px] opacity-80">{t("taskBoard.project.leadRole")}</span>
              {item.leadBotId && item.leadThreadId && (
                <button
                  type="button"
                  data-testid={`task-lead-jump-${item.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpToProjectLeadThread(dispatch, item);
                    onAfterJump?.();
                  }}
                  title={t("taskBoard.project.openLeadThread")}
                  aria-label={t("taskBoard.project.openLeadThread")}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-accent/15"
                >
                  <ArrowUpRight size={11} />
                </button>
              )}
            </div>
          )}
          {visibleAssignees.map((chip) => {
            const chipSummary = chip.summary?.trim();
            const chipTooltip = chipSummary ? `@${chip.botName}: ${chipSummary}` : `@${chip.botName}`;
            const assigneeBot = state.bots.find((candidate) => candidate.id === chip.botId);
            const forcedStatus = chipStatusKey(chip.state);
            return (
              <div
                key={`${chip.botId}:${chip.threadId}`}
                data-testid={`task-assignee-chip-${chip.botId}-${chip.threadId}`}
                title={chipTooltip}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-hairline/80 bg-app/70 py-0.5 pl-1.5 pr-1 text-[11px] text-ink"
              >
                {assigneeBot ? (
                  <BotAvatar bot={assigneeBot} deriveStatusFromBot statusKey={forcedStatus} size={16} animated={false} />
                ) : (
                  <span className={cn("size-1.5 shrink-0 rounded-full", assigneeDotClass(chip.state, Boolean(chip.interruptedByChief)))} />
                )}
                <span className="truncate max-w-[130px] font-medium">@{chip.botName}</span>
                {chip.interruptedByChief && (
                  <span
                    data-chief-interrupted={chip.interruptedByChief.intervened ? "intervene" : "stop"}
                    className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0 text-[10px] font-medium text-warning"
                  >
                    {chip.interruptedByChief.intervened ? t("taskBoard.chip.intervenedByChief") : t("taskBoard.chip.interruptedByChief")}
                  </span>
                )}
                <button
                  type="button"
                  data-testid={`task-assignee-jump-${chip.botId}-${chip.threadId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpToAssigneeThread(dispatch, chip);
                    onAfterJump?.();
                  }}
                  title={t("taskBoard.viewSubThread")}
                  aria-label={t("taskBoard.viewSubThread")}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-accent-text"
                >
                  <ArrowUpRight size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Section 2: Task Brief */}
      {showTaskBrief && (
        <div
          data-testid={`task-brief-${item.id}`}
          className={cn("flex items-start gap-1.5", compact ? "mt-1.5" : "mt-2")}
        >
          <span className="mt-[2px] shrink-0 rounded bg-raised px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-secondary">
            {t("taskBoard.section.taskBrief")}
          </span>
          <p className="min-w-0 flex-1 line-clamp-2 text-[12px] leading-relaxed text-ink-secondary">
            {taskBrief}
          </p>
        </div>
      )}

      {/* Section 3: Embedded Progress Block */}
      {progressText && (
        <div
          data-testid={`task-progress-${item.id}`}
          className={cn(
            "rounded-xl border px-2.5",
            compact ? "mt-1.5 py-1.5" : "mt-2 py-2",
            progressBlockTone(item.phase),
          )}
        >
          <div className="mb-1 flex items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", progressDotClass(item.phase))} />
            <span
              className={cn(
                "text-[11px] font-medium leading-none",
                item.phase === "planning" || item.phase === "running" || item.phase === "verifying"
                  ? "text-accent-text"
                  : "text-ink-secondary",
              )}
            >
              {t("taskBoard.section.progress")}
            </span>
          </div>
          <p
            className={cn(
              "text-[12px] leading-relaxed text-ink",
              compact ? "line-clamp-2" : "line-clamp-3",
            )}
          >
            {progressText}
          </p>
        </div>
      )}

      {/* Personal Note: inline editor or independent note strip */}
      {editingNote ? (
        <div
          data-testid={`task-note-editor-${item.id}`}
          className="mt-2 flex items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <input
            data-testid={`task-note-input-${item.id}`}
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
            className="min-w-0 flex-1 rounded-lg border border-focus bg-inset px-2.5 py-1 text-[12px] text-ink placeholder:text-ink-tertiary focus:outline-none"
          />
          <button
            type="button"
            data-testid={`task-note-save-${item.id}`}
            onClick={() => void commitNote()}
            title={t("taskBoard.action.saveNote")}
            aria-label={t("taskBoard.action.saveNote")}
            className="rounded-lg bg-accent px-2 py-1 text-[12px] font-medium text-accent-ink"
          >
            <Check size={13} />
          </button>
          <button
            type="button"
            data-testid={`task-note-cancel-${item.id}`}
            onClick={() => setEditingNote(false)}
            title={t("common.cancel")}
            aria-label={t("common.cancel")}
            className="rounded-lg px-1.5 py-1 text-ink-secondary hover:bg-raised"
          >
            <X size={13} />
          </button>
        </div>
      ) : noteText ? (
        <div
          data-testid={`task-note-${item.id}`}
          onClick={(e) => {
            e.stopPropagation();
            setDraftNote(item.manualNote ?? "");
            setEditingNote(true);
          }}
          title={t("taskBoard.action.editNote")}
          className="mt-2 flex cursor-pointer items-start gap-1.5 rounded-lg border border-hairline/70 bg-raised/70 px-2.5 py-1.5 text-[11px] leading-relaxed text-ink-secondary transition-colors hover:bg-raised hover:text-ink"
        >
          <StickyNote size={12} className="mt-0.5 shrink-0 text-ink-secondary" />
          <span className="shrink-0 font-medium text-ink">{t("taskBoard.section.note")}:</span>
          <span className="min-w-0 flex-1 line-clamp-2 break-words">{noteText}</span>
        </div>
      ) : null}

      {actionError && (
        <div className="mt-1.5 text-[11px] text-danger">{actionError}</div>
      )}

      {/* Sub-assignee chips for non-project cards */}
      {!isProject && visibleAssignees.length > 0 && (
        <div className={cn("flex flex-wrap items-center gap-1.5", compact ? "mt-2" : "mt-2.5")}>
          {visibleAssignees.map((chip) => {
            const chipSummary = chip.summary?.trim();
            const chipTooltip = chipSummary ? `@${chip.botName}: ${chipSummary}` : `@${chip.botName}`;
            return (
              <div
                key={`${chip.botId}:${chip.threadId}`}
                data-testid={`task-assignee-chip-${chip.botId}-${chip.threadId}`}
                title={chipTooltip}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-hairline/80 bg-app/70 py-0.5 pl-2 pr-1 text-[11px] text-ink"
              >
                <span className={cn("size-1.5 shrink-0 rounded-full", assigneeDotClass(chip.state, Boolean(chip.interruptedByChief)))} />
                <span className="truncate max-w-[130px] font-medium">@{chip.botName}</span>
                {chip.interruptedByChief && (
                  <span
                    data-chief-interrupted={chip.interruptedByChief.intervened ? "intervene" : "stop"}
                    className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0 text-[10px] font-medium text-warning"
                  >
                    {chip.interruptedByChief.intervened ? t("taskBoard.chip.intervenedByChief") : t("taskBoard.chip.interruptedByChief")}
                  </span>
                )}
                <button
                  type="button"
                  data-testid={`task-assignee-jump-${chip.botId}-${chip.threadId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpToAssigneeThread(dispatch, chip);
                    onAfterJump?.();
                  }}
                  title={t("taskBoard.viewSubThread")}
                  aria-label={t("taskBoard.viewSubThread")}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-accent-text"
                >
                  <ArrowUpRight size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
