import { isOptimisticMessageId } from "./optimistic-send";
import type { AppState, Message } from "./store";

export const THREAD_TAIL_RESYNC_DEBOUNCE_MS = 80;

export interface MissingParentTarget {
  kind: "bot" | "group" | "fork";
  ownerId: string;
  parentId: string;
}

export interface ThreadTailPage {
  messages?: Message[];
  hasMore?: boolean;
  activeLeafId?: string | null;
}

export function tailSnapshot(state: AppState, threadId: string, messages: Message[]) {
  return { messages, fork: state.forkPanel?.threadId === threadId ? state.forkPanel.messages : undefined };
}

export interface ThreadTailResyncOptions {
  getState: () => AppState;
  fetchTail: (threadId: string, signal?: AbortSignal) => Promise<ThreadTailPage | null | undefined>;
  onHydrated: (target: { kind: "bot" | "group" | "fork"; id: string; threadId: string; page: ThreadTailPage; atStart: ReturnType<typeof tailSnapshot> }) => void;
  debounceMs?: number;
}

export interface ThreadTailResync {
  schedule(target: MissingParentTarget & { threadId: string }): void;
  invalidate(): void;
  revive(): void;
  dispose(): void;
}

export function latestDescendantLeaf(
  messages: readonly Message[],
  startId: string | null,
): string | null {
  let current = startId;
  const visited = new Set<string>();
  for (;;) {
    const children = messages.filter(
      (message) => (message.parentId ?? null) === current && !visited.has(message.id),
    );
    if (children.length === 0) break;
    const realChildren = children.filter((message) => !isOptimisticMessageId(message.id));
    const pool = realChildren.length > 0 ? realChildren : children;
    const next = pool.reduce((best, candidate) => (candidate.at >= best.at ? candidate : best));
    visited.add(next.id);
    current = next.id;
  }
  return current;
}

export function missingParentForLiveMessage(
  state: AppState,
  threadId: string,
  message: Message | undefined,
  loadedThreads: ReadonlySet<string>,
  loadingThreads: ReadonlySet<string>,
): MissingParentTarget | null {
  const parentId = typeof message?.parentId === "string" && message.parentId ? message.parentId : null;
  if (!parentId) return null;
  const bot = state.bots.find((candidate) => candidate.threadId === threadId);
  if (bot && !bot.awaitingThreadSnapshot && bot.switchingTo !== threadId) {
    const hasLoadedCache =
      bot.messages.length > 0 ||
      loadedThreads.has(threadId) ||
      (state.hydrated === true && state.selectedId === bot.id && !loadingThreads.has(threadId));
    if (hasLoadedCache && !bot.messages.some((candidate) => candidate.id === parentId)) {
      return { kind: "bot", ownerId: bot.id, parentId };
    }
  }
  const group = state.groups.find((candidate) => candidate.threadId === threadId);
  if (group) {
    const hasLoadedCache =
      group.messages.length > 0 ||
      loadedThreads.has(threadId) ||
      (state.hydrated === true && state.selectedId === group.id && !loadingThreads.has(threadId));
    if (hasLoadedCache && !group.messages.some((candidate) => candidate.id === parentId)) {
      return { kind: "group", ownerId: group.id, parentId };
    }
  }
  const panel = state.forkPanel;
  if (panel && panel.threadId === threadId && !panel.loading && !panel.loadFailed) {
    if (!panel.messages.some((candidate) => candidate.id === parentId)) {
      return { kind: "fork", ownerId: panel.ownerId, parentId };
    }
  }
  return null;
}

export function createThreadTailResync({
  getState,
  fetchTail,
  onHydrated,
  debounceMs = THREAD_TAIL_RESYNC_DEBOUNCE_MS,
}: ThreadTailResyncOptions): ThreadTailResync {
  let disposed = false;
  let epoch = 0;
  let nextToken = 0;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Map<string, { token: number; controller: AbortController }>();
  const pending = new Map<string, { kind: "bot" | "group" | "fork"; ownerId: string; parents: Set<string> }>();

  const ownerMessages = (
    state: AppState,
    kind: "bot" | "group" | "fork",
    ownerId: string,
    threadId: string,
  ): Message[] | null => {
    if (kind === "bot") {
      const bot = state.bots.find((candidate) => candidate.id === ownerId && candidate.threadId === threadId);
      if (!bot || bot.awaitingThreadSnapshot || bot.switchingTo === threadId) return null;
      return bot.messages;
    }
    if (kind === "group") {
      const group = state.groups.find((candidate) => candidate.id === ownerId && candidate.threadId === threadId);
      return group ? group.messages : null;
    }
    const panel = state.forkPanel;
    if (!panel || panel.ownerId !== ownerId || panel.threadId !== threadId || panel.loading || panel.loadFailed) return null;
    return panel.messages;
  };

  const stillMissingParent = (messages: readonly Message[], parents: ReadonlySet<string>): boolean => {
    for (const parentId of parents) {
      if (!messages.some((message) => message.id === parentId)) return true;
    }
    return false;
  };

  const scheduleTimer = (threadId: string) => {
    if (disposed || timers.has(threadId) || inFlight.has(threadId)) return;
    const timer = setTimeout(() => {
      timers.delete(threadId);
      run(threadId);
    }, debounceMs);
    timers.set(threadId, timer);
  };

  const run = (threadId: string) => {
    if (disposed || inFlight.has(threadId)) return;
    const entry = pending.get(threadId);
    if (!entry) return;
    pending.delete(threadId);
    const state = getState();
    const messages = ownerMessages(state, entry.kind, entry.ownerId, threadId);
    if (!messages || !stillMissingParent(messages, entry.parents)) return;
    const atStart = tailSnapshot(state, threadId, messages);
    const generation = state.transcriptGeneration[threadId] ?? 0;
    const forkLoadId = entry.kind === "fork" ? state.forkPanel?.loadId : undefined;
    const startedEpoch = epoch;
    const token = ++nextToken;
    const controller = new AbortController();
    inFlight.set(threadId, { token, controller });
    void fetchTail(threadId, controller.signal)
      .then((page) => {
        if (disposed || startedEpoch !== epoch || inFlight.get(threadId)?.token !== token) return;
        if (!page || !Array.isArray(page.messages)) return;
        const latest = getState();
        if ((latest.transcriptGeneration[threadId] ?? 0) !== generation) return;
        if (entry.kind === "fork" && latest.forkPanel?.loadId !== forkLoadId) return;
        if (!ownerMessages(latest, entry.kind, entry.ownerId, threadId)) return;
        onHydrated({ kind: entry.kind, id: entry.ownerId, threadId, page, atStart });
      })
      .catch(() => {})
      .finally(() => {
        if (inFlight.get(threadId)?.token !== token) return;
        inFlight.delete(threadId);
        if (disposed || startedEpoch !== epoch) return;
        const next = pending.get(threadId);
        if (!next) return;
        const latestMessages = ownerMessages(getState(), next.kind, next.ownerId, threadId);
        if (latestMessages && stillMissingParent(latestMessages, next.parents)) {
          scheduleTimer(threadId);
        } else {
          pending.delete(threadId);
        }
      });
  };

  const abortAllInFlight = () => {
    for (const active of inFlight.values()) active.controller.abort();
    inFlight.clear();
  };

  return {
    schedule({ kind, ownerId, threadId, parentId }) {
      if (disposed) return;
      const existing = pending.get(threadId);
      if (existing && existing.kind === kind && existing.ownerId === ownerId) {
        existing.parents.add(parentId);
      } else {
        pending.set(threadId, { kind, ownerId, parents: new Set([parentId]) });
      }
      scheduleTimer(threadId);
    },
    invalidate() {
      epoch += 1;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      pending.clear();
      abortAllInFlight();
    },
    revive() {
      disposed = false;
    },
    dispose() {
      disposed = true;
      epoch += 1;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      pending.clear();
      abortAllInFlight();
    },
  };
}
