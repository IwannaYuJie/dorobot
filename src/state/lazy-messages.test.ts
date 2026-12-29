import { describe, expect, it } from "vitest";
import { mergeConversationTail, mergeHydratedConversationMessages, resolveHydratedSelectedId } from "./lazy-messages";
import type { Message } from "./store";

const msg = (id: string, text = id): Message => ({ id, kind: "text", role: "bot", text, at: 1 });

describe("lazy-messages", () => {
  it("resolves selected id with precedence current > resume > first bot", () => {
    const bots = [{ id: "b1" }, { id: "b2" }, { id: "b3", hidden: true }];
    const groups = [{ id: "g1" }];
    expect(resolveHydratedSelectedId("b2", "b1", bots, groups)).toBe("b2");
    expect(resolveHydratedSelectedId("", "g1", bots, groups)).toBe("g1");
    expect(resolveHydratedSelectedId("", "b3", bots, groups)).toBe("b1");
    expect(resolveHydratedSelectedId("missing", "missing", bots, groups)).toBe("b1");
  });

  it("merges fetched page with live SSE messages arrived during request without duplicates", () => {
    const fetched = [msg("m1"), msg("m2"), msg("m3")];
    const existing = [msg("m3"), msg("m4-live")];
    const merged = mergeHydratedConversationMessages(existing, fetched);
    expect(merged.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4-live"]);
  });

  it("returns fetched directly when existing is empty and preserves existing when fetched is empty", () => {
    expect(mergeHydratedConversationMessages([], [msg("a")]).map((m) => m.id)).toEqual(["a"]);
    expect(mergeHydratedConversationMessages([msg("live")], []).map((m) => m.id)).toEqual(["live"]);
  });

  it("preserves scrolled-up earlier history and newer live messages across overlapping hydrate pages", () => {
    const existing = [msg("m0-old"), msg("m1"), msg("m2"), msg("m3"), msg("m4-live")];
    const fetched = [msg("m2"), msg("m3")];
    expect(mergeHydratedConversationMessages(existing, fetched).map((m) => m.id)).toEqual([
      "m0-old",
      "m1",
      "m2",
      "m3",
      "m4-live",
    ]);
  });

  it("replaces disjoint snapshot only when replaceOnDisjoint is requested while still keeping non-empty existing when fetched is empty", () => {
    expect(
      mergeHydratedConversationMessages([msg("old")], [msg("snapshot")], { replaceOnDisjoint: true }).map((m) => m.id),
    ).toEqual(["snapshot"]);
    expect(
      mergeHydratedConversationMessages([msg("kept")], [], { replaceOnDisjoint: true }).map((m) => m.id),
    ).toEqual(["kept"]);
  });

  it("keeps only the matching rows updated while the request was in flight", () => {
    const m0 = msg("m0", "start");
    const m1 = msg("m1", "missing-middle");
    const m2Old: Message = {
      id: "m2",
      kind: "options",
      role: "bot",
      at: 2,
      card: { title: "Pick", subtitle: "", options: ["A", "B"] },
    };
    const m2Answered: Message = {
      ...m2Old,
      card: { ...m2Old.card!, answered: "A" },
    };
    const merged = mergeHydratedConversationMessages([m0, m2Answered], [msg("m0", "fresh"), m1, m2Old], {
      atStart: [m0, m2Old],
    });
    expect(merged[0]?.text).toBe("fresh");
    expect(merged.map((m) => m.id)).toEqual(["m0", "m1", "m2"]);
    expect(merged[2]?.card?.answered).toBe("A");
  });

  it("keeps complete history across a connected tail page including a sibling branch", () => {
    const rows = [msg("m0"), { ...msg("m1"), parentId: "m0" }, { ...msg("other"), parentId: "m0" },
      { ...msg("m2"), parentId: "m1" }];
    const held = { messages: rows, hasMore: false };
    expect(mergeConversationTail(held, { messages: rows.slice(3), hasMore: true })).toEqual(held);
  });

  it("keeps paging when even the first cached message has a missing parent", () => {
    const m82 = { ...msg("m82"), parentId: "m81" };
    const m83 = { ...msg("m83"), parentId: "m82" };
    const tail = mergeConversationTail({ messages: [m82, m83], hasMore: false }, { messages: [m83], hasMore: true });
    expect(tail).toEqual({ messages: [m82, m83], hasMore: true });
  });

  it("does not append a disjoint old prefix after the page or drop newer live rows", () => {
    const atStart = [msg("m0"), { ...msg("m82"), parentId: "m81" }];
    const page = { messages: [{ ...msg("m83"), parentId: "m82" }], hasMore: true };
    const live = { ...msg("m84"), parentId: "m83" };
    const tail = mergeConversationTail({ messages: [...atStart, live], hasMore: false }, page, atStart);
    expect(tail).toEqual({ messages: [...page.messages, live], hasMore: true });
  });

  it("drops a disconnected earlier prefix when a tail page does not link back to it", () => {
    const m0: Message = { ...msg("m0"), parentId: null };
    const m3: Message = { ...msg("m3"), parentId: "m2" };
    const m4: Message = { ...msg("m4"), parentId: "m3" };
    expect(mergeHydratedConversationMessages([m0, m4], [m3, m4]).map((m) => m.id)).toEqual(["m3", "m4"]);

    const m1: Message = { ...msg("m1"), parentId: "m0" };
    const m2: Message = { ...msg("m2"), parentId: "m1" };
    expect(mergeHydratedConversationMessages([m0, m1, m2, m4], [m3, m4]).map((m) => m.id)).toEqual([
      "m0",
      "m1",
      "m2",
      "m3",
      "m4",
    ]);
  });
});
