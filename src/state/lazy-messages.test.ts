import { describe, expect, it } from "vitest";
import { mergeHydratedConversationMessages, resolveHydratedSelectedId } from "./lazy-messages";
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
});
