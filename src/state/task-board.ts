import { useEffect, useSyncExternalStore } from "react";
import type { TaskBoardItem, TaskBoardProgressStep, TaskBoardProjectAttachment, TaskBoardProjectIteration, TaskBoardResponse } from "../../shared/task-board";
import { api } from "./store";

type TaskBoardSnapshot = {
  items: readonly TaskBoardItem[];
  counts: TaskBoardResponse["counts"];
  updatedAt: number;
  loaded: boolean;
  loading: boolean;
  revision: number;
  error: string | null;
  retryAt: number | null;
};

let snapshot: TaskBoardSnapshot = {
  items: [],
  counts: { active: 0, needsInput: 0, completed: 0, archived: 0 },
  updatedAt: 0,
  loaded: false,
  loading: false,
  revision: 0,
  error: null,
  retryAt: null,
};

const listeners = new Set<() => void>();
let inflightLoad: Promise<void> | null = null;
let queuedLoad: Promise<void> | null = null;
let reloadQueued = false;
let frameDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastFrameVersion: string | null = null;
let failureStreak = 0;

const TASK_BOARD_FRAME_DEBOUNCE_MS = 300;

function notify() {
  for (const listener of listeners) listener();
}

function sameCounts(a: TaskBoardResponse["counts"], b: TaskBoardResponse["counts"]): boolean {
  return (
    a.active === b.active
    && a.needsInput === b.needsInput
    && a.completed === b.completed
    && a.archived === b.archived
  );
}

function sameProgressStep(a: TaskBoardProgressStep | null | undefined, b: TaskBoardProgressStep | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.completed === b.completed && a.total === b.total;
}

function sameAssignees(a: TaskBoardItem["assignees"], b: TaskBoardItem["assignees"]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      (x.assignmentId ?? null) !== (y.assignmentId ?? null)
      || (x.parentAssignmentId ?? null) !== (y.parentAssignmentId ?? null)
      || (x.role ?? null) !== (y.role ?? null)
      || (x.depth ?? null) !== (y.depth ?? null)
      || x.botId !== y.botId
      || x.botName !== y.botName
      || x.threadId !== y.threadId
      || x.state !== y.state
      || x.lastActivityAt !== y.lastActivityAt
      || x.summary !== y.summary
    ) {
      return false;
    }
  }
  return true;
}

function sameIterations(
  a: readonly TaskBoardProjectIteration[] | undefined,
  b: readonly TaskBoardProjectIteration[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    const x = la[i]!;
    const y = lb[i]!;
    if (
      x.round !== y.round
      || x.requestedAt !== y.requestedAt
      || x.userPrompt !== y.userPrompt
      || (x.summary ?? "") !== (y.summary ?? "")
      || (x.completedAt ?? null) !== (y.completedAt ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function sameAttachments(
  a: readonly TaskBoardProjectAttachment[] | undefined,
  b: readonly TaskBoardProjectAttachment[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    const x = la[i]!;
    const y = lb[i]!;
    if (x.name !== y.name || (x.url ?? "") !== (y.url ?? "") || (x.path ?? "") !== (y.path ?? "")) {
      return false;
    }
  }
  return true;
}

function sameItem(x: TaskBoardItem, y: TaskBoardItem): boolean {
  return (
    x.id === y.id
    && x.kind === y.kind
    && x.status === y.status
    && x.phase === y.phase
    && x.title === y.title
    && x.customTitle === y.customTitle
    && (x.taskBrief ?? "") === (y.taskBrief ?? "")
    && (x.progressText ?? "") === (y.progressText ?? "")
    && sameProgressStep(x.progressStep, y.progressStep)
    && x.summary === y.summary
    && x.manualNote === y.manualNote
    && x.publisherBotId === y.publisherBotId
    && x.publisherBotName === y.publisherBotName
    && x.originThreadId === y.originThreadId
    && x.groupId === y.groupId
    && (x.groupName ?? null) === (y.groupName ?? null)
    && x.pinned === y.pinned
    && x.archivedAt === y.archivedAt
    && x.updatedAt === y.updatedAt
    && x.lastActivityAt === y.lastActivityAt
    && x.completedAt === y.completedAt
    && x.assignmentCount === y.assignmentCount
    && (x.projectSlug ?? null) === (y.projectSlug ?? null)
    && (x.versionTag ?? null) === (y.versionTag ?? null)
    && (x.chiefBotId ?? null) === (y.chiefBotId ?? null)
    && (x.chiefMainThreadId ?? null) === (y.chiefMainThreadId ?? null)
    && (x.leadBotId ?? null) === (y.leadBotId ?? null)
    && (x.leadBotName ?? null) === (y.leadBotName ?? null)
    && (x.leadThreadId ?? null) === (y.leadThreadId ?? null)
    && (x.verbatimRequest ?? "") === (y.verbatimRequest ?? "")
    && (x.specPath ?? null) === (y.specPath ?? null)
    && (x.specExcerpt ?? "") === (y.specExcerpt ?? "")
    && (x.verificationSummary ?? "") === (y.verificationSummary ?? "")
    && sameAttachments(x.verbatimAttachments, y.verbatimAttachments)
    && sameIterations(x.iterations, y.iterations)
    && sameAssignees(x.assignees, y.assignees)
  );
}

function sameItems(a: readonly TaskBoardItem[], b: readonly TaskBoardItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameItem(a[i]!, b[i]!)) return false;
  }
  return true;
}

function recomputeCounts(items: readonly TaskBoardItem[]): TaskBoardResponse["counts"] {
  let active = 0;
  let needsInput = 0;
  let completed = 0;
  let archived = 0;
  for (const item of items) {
    if (item.status === "active") active += 1;
    else if (item.status === "needs_input") needsInput += 1;
    else if (item.status === "completed") completed += 1;
    else if (item.status === "archived") archived += 1;
  }
  return { active, needsInput, completed, archived };
}

export function resetTaskBoardCache(): void {
  if (frameDebounceTimer) {
    clearTimeout(frameDebounceTimer);
    frameDebounceTimer = null;
  }
  lastFrameVersion = null;
  failureStreak = 0;
  reloadQueued = false;
  queuedLoad = null;
}

export async function loadTaskBoard(force = false): Promise<void> {
  if (inflightLoad) {
    if (force) {
      reloadQueued = true;
      if (!queuedLoad) {
        queuedLoad = inflightLoad.then(() => loadTaskBoard(false));
      }
      return queuedLoad;
    }
    return inflightLoad;
  }
  const initialLoad = !snapshot.loaded;
  if (initialLoad) {
    snapshot = { ...snapshot, loading: true, error: null, revision: snapshot.revision + 1 };
    notify();
  }

  inflightLoad = api<{ ok?: boolean } & TaskBoardResponse>("/api/task-board")
    .then((res) => {
      const nextItems = res.items ?? [];
      const nextCounts = res.counts ?? { active: 0, needsInput: 0, completed: 0, archived: 0 };
      failureStreak = 0;
      const unchanged =
        snapshot.loaded
        && !snapshot.loading
        && !snapshot.error
        && sameCounts(snapshot.counts, nextCounts)
        && sameItems(snapshot.items, nextItems);
      if (unchanged) {
        snapshot = {
          ...snapshot,
          updatedAt: res.updatedAt ?? snapshot.updatedAt,
        };
        return;
      }
      snapshot = {
        items: nextItems,
        counts: nextCounts,
        updatedAt: res.updatedAt ?? Date.now(),
        loaded: true,
        loading: false,
        revision: snapshot.revision + 1,
        error: null,
        retryAt: null,
      };
      notify();
    })
    .catch((err) => {
      failureStreak += 1;
      const delayMs = Math.min(30_000, 1_000 * (2 ** Math.min(failureStreak - 1, 5)));
      snapshot = {
        ...snapshot,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        retryAt: Date.now() + delayMs,
        revision: snapshot.revision + 1,
      };
      notify();
    })
    .finally(() => {
      inflightLoad = null;
      if (reloadQueued) {
        reloadQueued = false;
        if (!queuedLoad) {
          void loadTaskBoard(false);
        }
      }
      queuedLoad = null;
    });
  return inflightLoad;
}

export function handleTaskBoardFrame(frame: { kind?: string; version?: string }): void {
  if (frame.kind !== "task_board.updated") return;
  if (frame.version && frame.version === lastFrameVersion && snapshot.loaded) return;
  lastFrameVersion = frame.version ?? null;
  if (frameDebounceTimer) clearTimeout(frameDebounceTimer);
  frameDebounceTimer = setTimeout(() => {
    frameDebounceTimer = null;
    void loadTaskBoard(true);
  }, TASK_BOARD_FRAME_DEBOUNCE_MS);
  if (typeof frameDebounceTimer === "object" && "unref" in frameDebounceTimer && typeof frameDebounceTimer.unref === "function") {
    frameDebounceTimer.unref();
  }
}

export async function createManualTaskApi(payload: {
  title: string;
  manualNote?: string;
  publisherBotId?: string | null;
  originThreadId?: string | null;
  groupId?: string | null;
  pinned?: boolean;
}): Promise<void> {
  await api("/api/task-board", {
    method: "POST",
    body: JSON.stringify({ kind: "manual", ...payload }),
  });
  lastFrameVersion = null;
  await loadTaskBoard(true);
}

export async function fetchTaskBoardItemApi(id: string): Promise<TaskBoardItem | null> {
  if (!id) return null;
  const res = await api<{ ok?: boolean; item?: TaskBoardItem } | TaskBoardItem>(
    `/api/task-board/${encodeURIComponent(id)}`,
  );
  const item = res && typeof res === "object" && "item" in res ? res.item : (res as TaskBoardItem | undefined);
  if (!item || typeof item !== "object" || !item.id) return null;
  let changed = false;
  const nextItems = snapshot.items.map((existing) => {
    if (existing.id !== item.id) return existing;
    if (!sameItem(existing, item)) changed = true;
    return item;
  });
  if (changed) {
    snapshot = {
      ...snapshot,
      items: nextItems,
      counts: recomputeCounts(nextItems),
      updatedAt: Date.now(),
      revision: snapshot.revision + 1,
    };
    notify();
  }
  return item;
}

type StoredPatchItem = {
  id: string;
  title?: string;
  customTitle?: string | null;
  taskBrief?: string;
  progressText?: string;
  progressStep?: TaskBoardProgressStep | null;
  summary?: string;
  manualNote?: string;
  versionTag?: string | null;
  specPath?: string | null;
  verificationSummary?: string;
  pinned?: boolean;
  archivedAt?: number | null;
  completedAt?: number | null;
  updatedAt?: number;
};

export async function patchTaskBoardItemApi(
  id: string,
  patch: {
    customTitle?: string | null;
    manualNote?: string;
    versionTag?: string | null;
    specPath?: string | null;
    verificationSummary?: string;
    pinned?: boolean;
    archived?: boolean;
    completed?: boolean;
  },
): Promise<void> {
  const res = await api<{ ok?: boolean; item?: StoredPatchItem }>(`/api/task-board/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  lastFrameVersion = null;
  if (res?.item) {
    const updatedRow = res.item;
    let matched = false;
    const nextItems = snapshot.items.map((existing) => {
      if (existing.id !== id) return existing;
      matched = true;
      const archivedAt = updatedRow.archivedAt !== undefined ? updatedRow.archivedAt : existing.archivedAt;
      const completedAt = updatedRow.completedAt !== undefined ? updatedRow.completedAt : existing.completedAt;
      let status = existing.status;
      if (archivedAt) {
        status = "archived";
      } else if (existing.kind === "manual") {
        status = completedAt ? "completed" : "active";
      } else if (existing.status === "archived") {
        status = existing.phase === "needs_input" || existing.phase === "failed"
          ? "needs_input"
          : existing.phase === "completed"
            ? "completed"
            : "active";
      }
      const manualNote = updatedRow.manualNote !== undefined ? updatedRow.manualNote : existing.manualNote;
      return {
        ...existing,
        title: updatedRow.title !== undefined ? updatedRow.title : existing.title,
        customTitle: updatedRow.customTitle !== undefined ? updatedRow.customTitle : existing.customTitle,
        taskBrief: updatedRow.taskBrief !== undefined ? updatedRow.taskBrief : existing.taskBrief,
        progressText: updatedRow.progressText !== undefined ? updatedRow.progressText : existing.progressText,
        progressStep: updatedRow.progressStep !== undefined ? updatedRow.progressStep : existing.progressStep,
        summary: updatedRow.summary !== undefined ? updatedRow.summary : existing.summary,
        manualNote,
        versionTag: updatedRow.versionTag !== undefined ? updatedRow.versionTag : existing.versionTag,
        specPath: updatedRow.specPath !== undefined ? updatedRow.specPath : existing.specPath,
        verificationSummary: updatedRow.verificationSummary !== undefined ? updatedRow.verificationSummary : existing.verificationSummary,
        pinned: updatedRow.pinned !== undefined ? updatedRow.pinned : existing.pinned,
        archivedAt,
        completedAt,
        status,
        ...(existing.kind === "manual" ? { phase: status === "completed" ? ("completed" as const) : ("manual" as const) } : {}),
        updatedAt: updatedRow.updatedAt ?? Date.now(),
      };
    });
    if (matched) {
      snapshot = {
        ...snapshot,
        items: nextItems,
        counts: recomputeCounts(nextItems),
        updatedAt: Date.now(),
        revision: snapshot.revision + 1,
      };
      notify();
      return;
    }
  }
  await loadTaskBoard(true);
}

export async function deleteTaskBoardItemApi(id: string): Promise<void> {
  await api(`/api/task-board/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  lastFrameVersion = null;
  const nextItems = snapshot.items.filter((it) => it.id !== id);
  if (nextItems.length !== snapshot.items.length) {
    snapshot = {
      ...snapshot,
      items: nextItems,
      counts: recomputeCounts(nextItems),
      updatedAt: Date.now(),
      revision: snapshot.revision + 1,
    };
    notify();
    return;
  }
  await loadTaskBoard(true);
}

export async function archiveCompletedTaskBoardItemsApi(): Promise<{
  archivedCount: number;
  archivedIds: string[];
}> {
  const res = await api<{
    ok?: boolean;
    archivedCount?: number;
    archivedIds?: string[];
    items?: TaskBoardItem[];
    counts?: TaskBoardResponse["counts"];
    updatedAt?: number;
  }>("/api/task-board/archive-completed", {
    method: "POST",
  });
  lastFrameVersion = null;
  if (Array.isArray(res?.items) && res?.counts) {
    snapshot = {
      ...snapshot,
      items: res.items,
      counts: res.counts,
      updatedAt: res.updatedAt ?? Date.now(),
      loaded: true,
      loading: false,
      error: null,
      retryAt: null,
      revision: snapshot.revision + 1,
    };
    notify();
  } else {
    await loadTaskBoard(true);
  }
  return {
    archivedCount: res?.archivedCount ?? 0,
    archivedIds: Array.isArray(res?.archivedIds) ? res.archivedIds : [],
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTaskBoard(): TaskBoardSnapshot {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  useEffect(() => {
    if (!snap.loaded && !snap.loading && (!snap.retryAt || Date.now() >= snap.retryAt)) {
      void loadTaskBoard();
    }
  }, [snap.loaded, snap.loading, snap.retryAt]);
  return snap;
}

export function useTaskBoardBadgeCount(): number {
  const count = useSyncExternalStore(
    subscribe,
    () => snapshot.counts.active + snapshot.counts.needsInput,
    () => 0,
  );
  useEffect(() => {
    if (!snapshot.loaded && !snapshot.loading && (!snapshot.retryAt || Date.now() >= snapshot.retryAt)) {
      void loadTaskBoard();
    }
  }, []);
  return count;
}
