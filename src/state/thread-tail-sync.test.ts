import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadTailResync, missingParentForLiveMessage, type ThreadTailPage } from "./thread-tail-sync";
import { initialState, type AppState, type Bot, type Message } from "./store";

const msg = (id: string, parentId: string | null, at: number): Message => ({
  id,
  role: "bot",
  kind: "text",
  text: id,
  at,
  parentId,
});

const makeBot = (messages: Message[]): Bot => ({
  id: "chief",
  threadId: "t-chief",
  name: "Chief",
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "codex", model: "default" },
  messages,
  activeLeafId: messages[0]?.id ?? null,
  tasks: [{ threadId: "t-chief", title: "Main", createdAt: 100 }],
});

describe("thread-tail-sync", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases in-flight occupancy on invalidate so reconnect can immediately resync the same thread without stale cleanup clobbering the new request", async () => {
    vi.useFakeTimers();
    const m0 = msg("m0", null, 100);
    const m1 = msg("m1", "m0", 200);
    const m2 = msg("m2", "m1", 300);
    let state: AppState = {
      ...initialState,
      hydrated: true,
      selectedId: "chief",
      bots: [makeBot([m0, m2])],
    };

    const requests: Array<{
      threadId: string;
      signal?: AbortSignal;
      resolve: (page: ThreadTailPage) => void;
    }> = [];
    const hydrated: Array<{ kind: string; id: string; threadId: string; page: ThreadTailPage }> = [];

    const resync = createThreadTailResync({
      getState: () => state,
      fetchTail: (threadId, signal) =>
        new Promise<ThreadTailPage>((resolve) => {
          requests.push({ threadId, signal, resolve });
        }),
      onHydrated: (target) => {
        hydrated.push(target);
      },
      debounceMs: 50,
    });

    resync.schedule({ kind: "bot", ownerId: "chief", threadId: "t-chief", parentId: "m1" });
    await vi.advanceTimersByTimeAsync(50);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal?.aborted).toBe(false);

    resync.invalidate();
    expect(requests[0]!.signal?.aborted).toBe(true);

    resync.schedule({ kind: "bot", ownerId: "chief", threadId: "t-chief", parentId: "m1" });
    await vi.advanceTimersByTimeAsync(50);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.signal?.aborted).toBe(false);

    // Late resolution of the invalidated first request must neither merge nor clear request #2's in-flight slot.
    requests[0]!.resolve({ messages: [m0, m1, m2], hasMore: false, activeLeafId: "m2" });
    await Promise.resolve();
    await Promise.resolve();
    expect(hydrated).toHaveLength(0);

    resync.schedule({ kind: "bot", ownerId: "chief", threadId: "t-chief", parentId: "m1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);

    requests[1]!.resolve({ messages: [m0, m1, m2], hasMore: false, activeLeafId: "m2" });
    await Promise.resolve();
    await Promise.resolve();
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]).toMatchObject({ kind: "bot", id: "chief", threadId: "t-chief" });
    resync.dispose();
  });

  it("detects missing parents in an open fork panel and ignores stale completions if the fork reloads", async () => {
    vi.useFakeTimers();
    const m0 = msg("m0", null, 100);
    const m1 = msg("m1", "m0", 200);
    const m2 = msg("m2", "m1", 300);
    let state: AppState = {
      ...initialState,
      hydrated: true,
      selectedId: "chief",
      bots: [makeBot([m0])],
      forkPanel: {
        kind: "bot",
        ownerId: "chief",
        threadId: "t-fork",
        messages: [m0],
        activeLeafId: "m0",
        hasMore: false,
        loading: true,
        loadId: "load-1",
        loadFailed: false,
      },
    };

    expect(missingParentForLiveMessage(state, "t-fork", m2, new Set(), new Set())).toBeNull();

    state = {
      ...state,
      forkPanel: { ...state.forkPanel!, loading: false, messages: [m0, m2] },
    };
    const target = missingParentForLiveMessage(state, "t-fork", m2, new Set(), new Set());
    expect(target).toEqual({ kind: "fork", ownerId: "chief", parentId: "m1" });

    let resolveFetch!: (page: ThreadTailPage) => void;
    const hydrated: Array<{ kind: string; id: string; threadId: string; page: ThreadTailPage }> = [];
    const resync = createThreadTailResync({
      getState: () => state,
      fetchTail: () => new Promise<ThreadTailPage>((resolve) => { resolveFetch = resolve; }),
      onHydrated: (item) => hydrated.push(item),
      debounceMs: 50,
    });

    resync.schedule({ ...target!, threadId: "t-fork" });
    await vi.advanceTimersByTimeAsync(50);

    // Reloading the fork panel changes loadId, so the older tail response is ignored.
    state = { ...state, forkPanel: { ...state.forkPanel!, loadId: "load-2" } };
    resolveFetch({ messages: [m0, m1, m2], hasMore: false, activeLeafId: "m2" });
    await Promise.resolve();
    await Promise.resolve();
    expect(hydrated).toHaveLength(0);

    resync.schedule({ ...target!, threadId: "t-fork" });
    await vi.advanceTimersByTimeAsync(50);
    resolveFetch({ messages: [m0, m1, m2], hasMore: false, activeLeafId: "m2" });
    await Promise.resolve();
    await Promise.resolve();
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]).toMatchObject({ kind: "fork", id: "chief", threadId: "t-fork" });
    resync.dispose();
  });
});
