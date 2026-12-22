import { useMemo, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";

import { t } from "@/lib/i18n";
import {
  archiveCompletedTaskBoardItemsApi,
  createManualTaskApi,
  loadTaskBoard,
  useTaskBoard,
} from "@/state/task-board";
import { TaskBoardCard } from "./TaskBoardCard";
import { TaskBoardProjectSheet } from "./TaskBoardProjectSheet";
import { WindowDragStrip } from "./DesktopCapabilities";

export function TaskBoardView() {
  const { items, counts, loading } = useTaskBoard();
  const [query, setQuery] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newNote, setNewNote] = useState("");
  const [adding, setAdding] = useState(false);
  const [archivingCompleted, setArchivingCompleted] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [completedCollapsed, setCompletedCollapsed] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  const selectedProject = useMemo(
    () => (selectedProjectId ? items.find((i) => i.id === selectedProjectId) ?? null : null),
    [items, selectedProjectId],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [
        item.customTitle ?? "",
        item.title,
        item.projectSlug ?? "",
        item.versionTag ?? "",
        item.taskBrief ?? "",
        item.progressText ?? "",
        item.summary,
        item.manualNote ?? "",
        item.publisherBotName ?? "",
        item.leadBotName ?? "",
        item.specPath ?? "",
        item.verbatimRequest ?? "",
        item.verificationSummary ?? "",
        ...item.assignees.map((a) => `${a.botName} ${a.summary ?? ""}`),
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const activeItems = useMemo(() => filtered.filter((i) => i.status === "active"), [filtered]);
  const needsInputItems = useMemo(() => filtered.filter((i) => i.status === "needs_input"), [filtered]);
  const completedItems = useMemo(
    () => filtered.filter((i) => i.status === "completed" || (showArchived && i.status === "archived")),
    [filtered, showArchived],
  );
  const archivableCompletedCount = useMemo(
    () => items.filter((i) => i.status === "completed" && !i.pinned).length,
    [items],
  );

  const handleCreate = async () => {
    const title = newTitle.trim();
    if (!title || adding) return;
    setAdding(true);
    try {
      await createManualTaskApi({ title, manualNote: newNote.trim() });
      setNewTitle("");
      setNewNote("");
    } finally {
      setAdding(false);
    }
  };

  const handleArchiveCompleted = async () => {
    if (archivingCompleted || archivableCompletedCount === 0) return;
    setArchivingCompleted(true);
    try {
      await archiveCompletedTaskBoardItemsApi();
    } finally {
      setArchivingCompleted(false);
    }
  };

  return (
    <main data-testid="task-board-view" className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <WindowDragStrip />
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-3 sm:px-6 sm:py-4">
        <div className="flex items-center gap-3">
          <div className="flex size-9 items-center justify-center rounded-xl bg-accent/15 text-accent-text">
            <ClipboardList size={19} />
          </div>
          <div>
            <h1 className="text-[18px] font-semibold leading-tight text-ink">{t("taskBoard.title")}</h1>
            <p className="text-[12px] text-ink-secondary">{t("taskBoard.subtitle")}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 rounded-xl border border-hairline bg-card px-3 py-1.5 text-[12px]">
            <span className="font-medium text-accent-text">{t("taskBoard.count.active", { count: counts.active })}</span>
            <span className="text-ink-secondary">·</span>
            <span className="font-medium text-warning">{t("taskBoard.count.needsInput", { count: counts.needsInput })}</span>
            <span className="text-ink-secondary">·</span>
            <span className="text-ink-secondary">{t("taskBoard.count.completed", { count: counts.completed })}</span>
          </div>
          <div className="flex items-center gap-1.5 rounded-xl border border-hairline bg-inset px-2.5 py-1.5">
            <Search size={14} className="text-ink-secondary" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("taskBoard.searchPlaceholder")}
              className="w-40 bg-transparent text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void loadTaskBoard(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-card px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-raised"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
            {t("taskBoard.refresh")}
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        <div className="mx-auto max-w-5xl space-y-6">
          {/* Quick manual task creation bar */}
          <div className="rounded-2xl border border-hairline bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCreate();
                }}
                placeholder={t("taskBoard.addPlaceholder")}
                className="min-w-[200px] flex-1 rounded-xl border border-hairline bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none"
              />
              <input
                value={newNote}
                onChange={(e) => setNewNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCreate();
                }}
                placeholder={t("taskBoard.notePlaceholder")}
                className="min-w-[180px] flex-1 rounded-xl border border-hairline bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none"
              />
              <button
                type="button"
                disabled={!newTitle.trim() || adding}
                onClick={() => void handleCreate()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink disabled:opacity-40"
              >
                <Plus size={15} />
                {t("taskBoard.addTodo")}
              </button>
            </div>
          </div>

          {filtered.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-hairline px-6 py-14 text-center">
              <ClipboardList size={28} className="mx-auto mb-2 text-ink-secondary" />
              <div className="text-[14px] font-medium text-ink">{t("taskBoard.emptyTitle")}</div>
              <p className="mt-1 text-[13px] text-ink-secondary">{t("taskBoard.empty")}</p>
            </div>
          ) : (
            <>
              {/* Group 2 highlighted when there are blockers, or Group 1 first */}
              {needsInputItems.length > 0 && (
                <section aria-label={t("taskBoard.group.needsInput")}>
                  <div className="mb-3 flex items-center gap-2">
                    <h2 className="text-[13px] font-semibold uppercase tracking-wider text-warning">
                      {t("taskBoard.group.needsInput")}
                    </h2>
                    <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-semibold text-warning">
                      {needsInputItems.length}
                    </span>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {needsInputItems.map((item) => (
                      <TaskBoardCard
                        key={item.id}
                        item={item}
                        onOpenProject={(it) => setSelectedProjectId(it.id)}
                      />
                    ))}
                  </div>
                </section>
              )}

              <section aria-label={t("taskBoard.group.active")}>
                <div className="mb-3 flex items-center gap-2">
                  <h2 className="text-[13px] font-semibold uppercase tracking-wider text-ink-secondary">
                    {t("taskBoard.group.active")}
                  </h2>
                  <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent-text">
                    {activeItems.length}
                  </span>
                </div>
                {activeItems.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-hairline px-4 py-6 text-center text-[13px] text-ink-secondary">
                    {t("taskBoard.group.activeEmpty")}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {activeItems.map((item) => (
                      <TaskBoardCard
                        key={item.id}
                        item={item}
                        onOpenProject={(it) => setSelectedProjectId(it.id)}
                      />
                    ))}
                  </div>
                )}
              </section>

              <section aria-label={t("taskBoard.group.completed")}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setCompletedCollapsed((v) => !v)}
                    className="flex items-center gap-1.5 text-[13px] font-semibold uppercase tracking-wider text-ink-secondary hover:text-ink"
                  >
                    {completedCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                    <span>{t("taskBoard.group.completed")}</span>
                    <span className="rounded-full bg-raised px-2 py-0.5 text-[11px] font-semibold text-ink-secondary">
                      {completedItems.length}
                    </span>
                  </button>
                  {(archivableCompletedCount > 0 || counts.archived > 0) && (
                    <div className="flex flex-wrap items-center gap-3">
                      {archivableCompletedCount > 0 && (
                        <button
                          type="button"
                          data-testid="task-board-archive-completed"
                          disabled={archivingCompleted}
                          onClick={() => void handleArchiveCompleted()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-card px-2.5 py-1 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-raised hover:text-ink disabled:opacity-50"
                        >
                          <Archive size={13} />
                          <span>{t("taskBoard.action.archiveCompleted")}</span>
                        </button>
                      )}
                      {counts.archived > 0 && (
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-ink-secondary hover:text-ink">
                          <input
                            type="checkbox"
                            checked={showArchived}
                            onChange={(e) => setShowArchived(e.target.checked)}
                            className="rounded border-hairline"
                          />
                          {t("taskBoard.showArchived", { count: counts.archived })}
                        </label>
                      )}
                    </div>
                  )}
                </div>
                {!completedCollapsed && (
                  completedItems.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-hairline px-4 py-6 text-center text-[13px] text-ink-secondary">
                      {t("taskBoard.group.completedEmpty")}
                    </div>
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2">
                      {completedItems.map((item) => (
                        <TaskBoardCard
                          key={item.id}
                          item={item}
                          onOpenProject={(it) => setSelectedProjectId(it.id)}
                        />
                      ))}
                    </div>
                  )
                )}
              </section>
            </>
          )}
        </div>
      </div>

      <TaskBoardProjectSheet
        item={selectedProject}
        onClose={() => setSelectedProjectId(null)}
      />
    </main>
  );
}
