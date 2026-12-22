import { describe, expect, it } from "vitest";
import { jumpToAssigneeThread, jumpToTaskMainline } from "./task-board-nav";
import type { TaskBoardAssigneeChip, TaskBoardItem } from "../../shared/task-board";
import type { Action } from "@/state/store";

describe("src/lib/task-board-nav", () => {
  it("dispatches showChat after switching group thread on mainline and assignee jumps", () => {
    const actions: Action[] = [];
    const dispatch = (a: Action) => actions.push(a);

    const groupItem = {
      id: "th-room",
      kind: "thread",
      status: "active",
      phase: "running",
      title: "Room Job",
      customTitle: null,
      taskBrief: "",
      progressText: "",
      progressStep: null,
      summary: "",
      manualNote: "",
      publisherBotId: "bot-1",
      publisherBotName: "Chief",
      originThreadId: "th-room",
      groupId: "room-1",
      groupName: "Team Room",
      pinned: false,
      archivedAt: null,
      completedAt: null,
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 2,
      assignees: [],
      assignmentCount: 0,
    } satisfies TaskBoardItem;

    jumpToTaskMainline(dispatch, groupItem);
    expect(actions).toEqual([
      { type: "select", id: "room-1" },
      { type: "switchGroupTask", groupId: "room-1", threadId: "th-room" },
      { type: "showChat" },
    ]);

    actions.length = 0;
    const groupChip: TaskBoardAssigneeChip = {
      botId: "bot-2",
      botName: "Ops",
      threadId: "th-sub",
      groupId: "room-1",
      state: "running",
      lastActivityAt: 3,
    };
    jumpToAssigneeThread(dispatch, groupChip);
    expect(actions).toEqual([
      { type: "select", id: "room-1" },
      { type: "switchGroupTask", groupId: "room-1", threadId: "th-sub" },
      { type: "showChat" },
    ]);
  });
});
