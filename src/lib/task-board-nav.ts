import type { Dispatch } from "react";
import type { TaskBoardAssigneeChip, TaskBoardItem } from "../../shared/task-board";
import type { Action, Bot } from "@/state/store";
import { resolveSingleWindowThreadId } from "@/state/thread-navigation";
import { leadComposerDraft } from "./drafts";

export function jumpToTaskMainline(dispatch: Dispatch<Action>, item: TaskBoardItem): void {
  if (item.groupId && item.originThreadId) {
    dispatch({ type: "select", id: item.groupId });
    dispatch({ type: "switchGroupTask", groupId: item.groupId, threadId: item.originThreadId });
    dispatch({ type: "showChat" });
    return;
  }
  if (item.publisherBotId && item.originThreadId) {
    dispatch({ type: "switchTask", botId: item.publisherBotId, threadId: item.originThreadId });
    return;
  }
  if (item.publisherBotId) {
    dispatch({ type: "select", id: item.publisherBotId });
    dispatch({ type: "showChat" });
    return;
  }
  if (item.groupId) {
    dispatch({ type: "select", id: item.groupId });
    dispatch({ type: "showChat" });
  }
}

export function jumpToAssigneeThread(dispatch: Dispatch<Action>, chip: TaskBoardAssigneeChip): void {
  if (chip.groupId) {
    dispatch({ type: "select", id: chip.groupId });
    dispatch({ type: "switchGroupTask", groupId: chip.groupId, threadId: chip.threadId });
    dispatch({ type: "showChat" });
    return;
  }
  dispatch({ type: "switchTask", botId: chip.botId, threadId: chip.threadId });
}

export function jumpToProjectLeadThread(dispatch: Dispatch<Action>, item: TaskBoardItem): boolean {
  if (item.leadBotId && item.leadThreadId) {
    dispatch({ type: "switchTask", botId: item.leadBotId, threadId: item.leadThreadId });
    return true;
  }
  return false;
}

export function jumpToProjectMainWindow(
  dispatch: Dispatch<Action>,
  item: TaskBoardItem,
  bots: readonly Bot[],
  prefill?: string,
): boolean {
  const chiefBot =
    (item.chiefBotId ? bots.find((b) => b.id === item.chiefBotId) : undefined)
    ?? bots.find((b) => b.singleWindowMode === true)
    ?? bots.find((b) => b.chiefOfStaff === true)
    ?? (item.publisherBotId ? bots.find((b) => b.id === item.publisherBotId) : undefined);
  const botId = chiefBot?.id ?? item.chiefBotId ?? item.publisherBotId ?? null;
  if (!botId) return false;
  const threadId =
    item.chiefMainThreadId
    ?? (chiefBot ? resolveSingleWindowThreadId(chiefBot) : item.originThreadId)
    ?? null;
  if (threadId) {
    if (prefill) {
      leadComposerDraft(`bot:${botId}:${threadId}`, prefill);
    }
    dispatch({ type: "switchTask", botId, threadId });
  } else {
    dispatch({ type: "select", id: botId });
    dispatch({ type: "showChat" });
  }
  if (typeof requestAnimationFrame === "function" && typeof document !== "undefined") {
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('[data-look="composer"] textarea')?.focus();
    });
  }
  return true;
}
