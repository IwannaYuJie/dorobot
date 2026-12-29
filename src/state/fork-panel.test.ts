import { expect, it, vi } from "vitest";
import { addForkOptimistic, hydrateForkPanelTail, reduceForkPanel, removeForkOptimistic, type ForkPanelState } from "./fork-panel";
import { tailSnapshot } from "./thread-tail-sync";
import { loadOlderPage } from "./message-history";
import { initialState, reducer, visibleMessages, type Action, type AppState, type Message } from "./store";

const source: Message = { id: "source", role: "user", kind: "text", text: "Start", at: 1, parentId: null };
const panel = (): ForkPanelState => ({
  kind: "bot", ownerId: "bot", threadId: "fork", messages: [source], activeLeafId: source.id,
  hasMore: false, loading: false, loadId: "load-1", loadFailed: false,
});
const state = (forkPanel = panel()): AppState => ({
  forkPanel, bots: [{ id: "bot", threadId: "main" }], groups: [],
}) as unknown as AppState;

it("reconciles a send in the fork panel and keeps an off-leaf insertion off the visible path", () => {
  const sent = addForkOptimistic(state(), { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  expect(sent.forkPanel?.messages.at(-1)?.id).toBe("optimistic-send-1");
  const confirmed: Message = { id: "confirmed", role: "user", kind: "text", text: "Continue", at: 2, parentId: source.id, sendId: "send-1" };
  const arrived = reduceForkPanel(sent, { type: "forkPanelMessage", threadId: "fork", message: confirmed });
  expect(arrived.forkPanel?.messages.map((message) => message.id)).toEqual(["source", "confirmed"]);
  expect(arrived.forkPanel?.activeLeafId).toBe("confirmed");
  const offLeaf: Message = { id: "artifact", role: "bot", kind: "text", text: "Late", at: 3, parentId: source.id };
  const late = reduceForkPanel(arrived, { type: "forkPanelMessage", threadId: "fork", message: offLeaf });
  expect(late.forkPanel?.activeLeafId).toBe("confirmed");
});

it("restores the fork leaf after a failed optimistic send", () => {
  const sent = addForkOptimistic(state(), { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  const removed = removeForkOptimistic(sent, { type: "optimisticMessageRemoved", threadId: "fork", sendId: "send-1" });
  expect(removed.forkPanel?.messages).toEqual([source]);
  expect(removed.forkPanel?.activeLeafId).toBe(source.id);
});

it("removes a failed bot fork send before buffering background thread events", () => {
  const start = {
    ...initialState,
    bots: [{ id: "bot", threadId: "main", messages: [], tasks: [{ threadId: "fork" }] }],
    forkPanel: panel(),
  } as unknown as AppState;
  const sent = addForkOptimistic(start, { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  const removed = reducer(sent, { type: "optimisticMessageRemoved", threadId: "fork", sendId: "send-1" });
  expect(removed.forkPanel?.messages).toEqual([source]);
  expect(removed.forkPanel?.activeLeafId).toBe(source.id);
});

it("ignores a stale load failure after retrying the same fork", () => {
  const retry = reduceForkPanel(state(), { type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "fork", loadId: "load-2" });
  expect(reduceForkPanel(retry, { type: "forkPanelLoadFailed", threadId: "fork", loadId: "load-1" })).toBe(retry);
  const failed = reduceForkPanel(retry, { type: "forkPanelLoadFailed", threadId: "fork", loadId: "load-2" });
  expect(failed.forkPanel).toMatchObject({ loading: false, loadFailed: true });
});

it("prefers a live patch over an older fetched copy while loading", () => {
  const loading = reduceForkPanel(state(), { type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "fork", loadId: "load-2" });
  const live: Message = { ...source, text: "Updated" };
  const updated = reduceForkPanel(loading, { type: "forkPanelMessage", threadId: "fork", message: live, patch: true });
  const loaded = reduceForkPanel(updated, { type: "forkPanelLoaded", threadId: "fork", loadId: "load-2", messages: [source], activeLeafId: source.id });
  expect(loaded.forkPanel).toMatchObject({ loading: false, activeLeafId: source.id });
  expect(loaded.forkPanel?.messages[0]?.text).toBe("Updated");
});

it("hydrates a fork panel tail resync while preserving live patches and advancing activeLeafId", () => {
  const missing: Message = { id: "m1", role: "bot", kind: "text", text: "Missing middle", at: 2, parentId: source.id };
  const livePatched: Message = { id: "m2", role: "bot", kind: "text", text: "Patched live", at: 3, parentId: missing.id };
  const staleM2: Message = { ...livePatched, text: "Stale copy" };
  const start = state({ ...panel(), messages: [source, staleM2] });
  const atStart = tailSnapshot(start, "fork", start.forkPanel!.messages);
  const updated = reduceForkPanel(start, { type: "forkPanelMessage", threadId: "fork", patch: true, message: livePatched });
  const synced = hydrateForkPanelTail(updated, {
    id: "bot",
    threadId: "fork",
    atStart,
    messages: [source, missing, staleM2],
    activeLeafId: livePatched.id,
  });
  expect(synced.forkPanel?.messages.map((m) => m.id)).toEqual([source.id, missing.id, livePatched.id]);
  expect(synced.forkPanel?.messages[2]?.text).toBe("Patched live");
  expect(synced.forkPanel?.activeLeafId).toBe(livePatched.id);
});

it.each(["bot", "group"] as const)("pages back across a large gap in an independent %s fork", async (kind) => {
  const chain: Message[] = Array.from({ length: 303 }, (_, i) => ({
    ...source, id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i,
  }));
  const start = { ...initialState, forkPanel: { ...panel(), kind, messages: [chain[0]!, ...chain.slice(222)] } };
  let current = reducer(start, {
    type: "conversationMessagesHydrated", kind: "fork", id: "bot", threadId: "fork",
    messages: chain.slice(223), activeLeafId: "m302", hasMore: true,
  });
  expect(current.forkPanel?.hasMore).toBe(true);
  const fetchPage = vi.fn()
    .mockResolvedValueOnce(Response.json({ messages: chain.slice(23, 223), hasMore: true }))
    .mockResolvedValueOnce(Response.json({ messages: chain.slice(0, 23), hasMore: false }));
  vi.stubGlobal("fetch", fetchPage);
  const inFlight = new Set<string>();
  try {
    for (const before of ["m223", "m23"]) {
      const load = { type: "loadOlderMessages", threadId: "fork" } as const;
      current = reducer(current, load);
      const page = await new Promise<Action>((resolve, reject) => loadOlderPage(load, current, inFlight, resolve, reject));
      expect(fetchPage.mock.calls.at(-1)?.[0]).toBe(`/api/threads/fork/messages?limit=200&before=${before}`);
      current = reducer(current, page);
      expect(current.forkPanel?.hasMore).toBe(before === "m223");
      expect(current.loadingOlder.fork).toBeUndefined();
    }
    expect(visibleMessages(current.forkPanel!)).toEqual(chain);
    expect(current.forkPanel?.messages).toHaveLength(chain.length);
  } finally {
    vi.unstubAllGlobals();
  }
});
