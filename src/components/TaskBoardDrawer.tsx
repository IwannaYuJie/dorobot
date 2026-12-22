import { useMemo, useRef, useState } from "react";
import { ClipboardList, ExternalLink, Plus, RefreshCw, X } from "lucide-react";

import { useDrawerDismiss } from "@/hooks/use-drawer-dismiss";
import { t } from "@/lib/i18n";
import { createManualTaskApi, loadTaskBoard, useTaskBoard } from "@/state/task-board";
import { useStore } from "@/state/store";
import { TaskBoardCard } from "./TaskBoardCard";
import { TaskBoardProjectSheet } from "./TaskBoardProjectSheet";

export function TaskBoardDrawer({
  currentThreadId,
  currentBotId,
  currentGroupId,
  onClose,
}: {
  currentThreadId: string;
  currentBotId?: string;
  currentGroupId?: string;
  onClose: () => void;
}) {
  const { dispatch } = useStore();
  const { items, counts, loading } = useTaskBoard();
  const [newTitle, setNewTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  useDrawerDismiss(drawerRef, onClose);

  const selectedProject = useMemo(
    () => (selectedProjectId ? items.find((i) => i.id === selectedProjectId) ?? null : null),
    [items, selectedProjectId],
  );

  const visibleItems = useMemo(() => {
    const active = items.filter((i) => i.status === "needs_input" || i.status === "active");
    const recent = items.filter((i) => i.status === "completed").slice(0, 6);
    return [...active, ...recent];
  }, [items]);

  const handleAdd = async () => {
    const title = newTitle.trim();
    if (!title || adding) return;
    setAdding(true);
    try {
      await createManualTaskApi({
        title,
        publisherBotId: currentBotId ?? null,
        groupId: currentGroupId ?? null,
        originThreadId: currentThreadId,
      });
      setNewTitle("");
    } finally {
      setAdding(false);
    }
  };

  return (
    <>
    <div data-doro-drawer-scrim="" aria-hidden="true" className="doro-drawer-scrim" onClick={onClose} />
    <aside
      ref={drawerRef}
      data-testid="task-board-drawer"
      data-doro-side-drawer="task-board"
      aria-label={t("taskBoard.title")}
      className="doro-side-drawer flex h-full w-[340px] max-w-[90vw] shrink-0 flex-col border-l border-hairline bg-panel"
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <ClipboardList size={16} className="shrink-0 text-accent-text" />
          <span className="truncate text-[14px] font-semibold text-ink">{t("taskBoard.title")}</span>
          {(counts.active + counts.needsInput) > 0 && (
            <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-semibold text-accent-text">
              {counts.active + counts.needsInput}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void loadTaskBoard(true)}
            title={t("taskBoard.refresh")}
            aria-label={t("taskBoard.refresh")}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              dispatch({ type: "showTaskBoard" });
            }}
            title={t("taskBoard.openFull")}
            aria-label={t("taskBoard.openFull")}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="border-b border-hairline px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleAdd();
            }}
            placeholder={t("taskBoard.addPlaceholder")}
            className="min-w-0 flex-1 rounded-xl border border-hairline bg-inset px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none"
          />
          <button
            type="button"
            disabled={!newTitle.trim() || adding}
            onClick={() => void handleAdd()}
            title={t("taskBoard.addTodo")}
            aria-label={t("taskBoard.addTodo")}
            className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-ink disabled:opacity-40"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {visibleItems.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-hairline px-4 py-8 text-center text-[12px] text-ink-secondary">
            {t("taskBoard.empty")}
          </div>
        ) : (
          visibleItems.map((item) => (
            <TaskBoardCard
              key={item.id}
              item={item}
              compact
              onAfterJump={onClose}
              onOpenProject={(it) => setSelectedProjectId(it.id)}
            />
          ))
        )}
      </div>

      <TaskBoardProjectSheet
        item={selectedProject}
        onClose={() => setSelectedProjectId(null)}
        onNavigateAway={onClose}
      />
    </aside>
    </>
  );
}
