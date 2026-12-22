import { describe, it, expect } from "vitest";
import { reduceMessageUpdated, reduceMessageDeleted } from "./message-mutations-client";
import { visibleMessages, type AppState, type Message } from "./store";

function createMockState(): AppState {
  const m1: Message = { id: "m1", role: "user", kind: "text", text: "Hello", at: 1000, parentId: null };
  const m2: Message = { id: "m2", role: "bot", kind: "text", text: "Hi there", at: 2000, parentId: "m1" };
  const m3: Message = { id: "m3", role: "user", kind: "text", text: "Follow up", at: 3000, parentId: "m2" };

  return {
    bots: [
      {
        id: "bot-1",
        threadId: "t-1",
        messages: [m1, m2, m3],
        activeLeafId: "m3",
        pinnedMessageId: "m2",
      } as any,
    ],
    groups: [
      {
        id: "g-1",
        threadId: "t-g",
        messages: [m1, m2],
        pinnedMessageId: "m1",
      } as any,
    ],
    forkPanel: {
      kind: "bot",
      ownerId: "bot-1",
      threadId: "t-1",
      messages: [m1, m2, m3],
      activeLeafId: "m3",
      loading: false,
      loadId: "1",
      loadFailed: false,
    },
  } as any;
}

describe("message-mutations-client", () => {
  it("reduceMessageUpdated updates message in bot, group, and forkPanel without mutating thread order", () => {
    const state = createMockState();
    const updatedM2: Message = {
      ...state.bots[0].messages[1],
      text: "Edited reply text",
      editedAt: 2500,
    };

    const next = reduceMessageUpdated(state, "t-1", updatedM2);

    // Bot messages updated
    expect(next.bots[0].messages[1].text).toBe("Edited reply text");
    expect(next.bots[0].messages[1].editedAt).toBe(2500);

    // ForkPanel messages updated
    expect(next.forkPanel?.messages[1].text).toBe("Edited reply text");

    // Group untouched
    expect(next.groups[0].messages[1].text).toBe("Hi there");
  });

  it("reduceMessageDeleted removes message, relinks children, updates leaf and clears pinned message", () => {
    const state = createMockState();
    const relinkedChildren = [{ id: "m3", parentId: "m1" }];

    const next = reduceMessageDeleted(
      state,
      "t-1",
      "m2",
      relinkedChildren,
      "m3",
      null, // pinnedMessageId cleared
    );

    // Bot messages filtered and child relinked
    expect(next.bots[0].messages.map((m) => m.id)).toEqual(["m1", "m3"]);
    expect(next.bots[0].messages[1].parentId).toBe("m1");
    expect(next.bots[0].pinnedMessageId).toBeUndefined();

    // ForkPanel updated
    expect(next.forkPanel?.messages.map((m) => m.id)).toEqual(["m1", "m3"]);
    expect(next.forkPanel?.messages[1].parentId).toBe("m1");
  });
  it("reduceMessageDeleted removes associated deletedDigestIds (M5)", () => {
    const state = createMockState();
    const digestMsg: Message = { id: "d1", role: "bot", kind: "digest", text: "Summary", at: 2001, parentId: "m2" };
    state.bots[0].messages.splice(2, 0, digestMsg);

    const next = reduceMessageDeleted(
      state,
      "t-1",
      "m2",
      [{ id: "m3", parentId: "m1" }],
      "m3",
      undefined,
      ["d1"],
    );

    expect(next.bots[0].messages.map((m) => m.id)).toEqual(["m1", "m3"]);
  });
  it("M3 visibleMessages: PATCH on U1 invalidating C1 relinks U2 -> B1 without breaking transcript chain", () => {
    const u1: Message = { id: "U1", role: "user", kind: "text", text: "Question 1", at: 1000, parentId: null };
    const b1: Message = { id: "B1", role: "bot", kind: "text", text: "Answer 1", at: 2000, parentId: "U1" };
    const c1: Message = { id: "C1", role: "bot", kind: "compaction", text: "Summary", at: 3000, parentId: "B1", compaction: { fresh: false } as any };
    const u2: Message = { id: "U2", role: "user", kind: "text", text: "Question 2", at: 4000, parentId: "C1" };
    const b2: Message = { id: "B2", role: "bot", kind: "text", text: "Answer 2", at: 5000, parentId: "U2" };

    const state: AppState = {
      bots: [
        {
          id: "bot-1",
          threadId: "t-compaction",
          messages: [u1, b1, c1, u2, b2],
          activeLeafId: "B2",
        } as any,
      ],
      groups: [],
    } as any;

    expect(visibleMessages(state.bots[0]!).map((m) => m.id)).toEqual(["U1", "B1", "C1", "U2", "B2"]);

    const updatedU1 = { ...u1, text: "Question 1 edited", editedAt: 1500 };
    const s1 = reduceMessageUpdated(state, "t-compaction", updatedU1);

    const s2 = reduceMessageDeleted(
      s1,
      "t-compaction",
      "C1",
      [{ id: "U2", parentId: "B1" }],
      "B2",
    );

    expect(s2.bots[0]!.messages.map((m) => m.id)).toEqual(["U1", "B1", "U2", "B2"]);
    expect(s2.bots[0]!.messages.find((m) => m.id === "U2")?.parentId).toBe("B1");

    const visible = visibleMessages(s2.bots[0]!);
    expect(visible.map((m) => m.id)).toEqual(["U1", "B1", "U2", "B2"]);
    expect(visible.find((m) => m.id === "U1")?.text).toBe("Question 1 edited");
  });
});