import { approvalModeFor } from "../../shared/approval-mode.ts";
import type { InboxTask } from "../../shared/inbox.ts";
import type { WireBot, WireTask } from "../../shared/wire.ts";
import type { KeepWarmStatus } from "../cache-keepwarm.ts";
import type { ModelSelection } from "../contracts.ts";
import { toWireTask, type BotRecord, type TaskRecord } from "../store.ts";

interface ViewReads {
  threadsAwaitingTeammates(): ReadonlySet<string>;
  cacheKeepWarmStatus(threadId: string): KeepWarmStatus | undefined;
  isSilentProactiveThread(threadId: string): boolean;
  isSilentProactiveWaiting(threadId: string): boolean;
  ownTurn(threadId: string): boolean;
  inbox(threadId: string): InboxTask;
  askedBy(task: TaskRecord): Pick<WireTask, "askedBy">;
  threadBusy(botId: string, threadId: string): boolean;
  botMainThread(botId: string): string | undefined;
}

export function createWireViews({
  threadsAwaitingTeammates, cacheKeepWarmStatus, isSilentProactiveThread, isSilentProactiveWaiting,
  ownTurn, inbox, askedBy, threadBusy, botMainThread,
}: ViewReads) {
  const wireTask = (task: TaskRecord, botModel: ModelSelection, awaiting = threadsAwaitingTeammates()): WireTask => {
    // Snoozes heal on read against the server clock; the 0 sentinel ("until new activity") survives reads.
    const { snoozedUntil, ...base } = toWireTask(task, botModel);
    const silent = isSilentProactiveThread(task.threadId);
    const silentWait = silent || isSilentProactiveWaiting(task.threadId);
    const maskedBase = silent ? { ...base, busy: false, activity: "idle" as const } : base;
    const keepWarm = cacheKeepWarmStatus(task.threadId);
    const coordinated = { ...maskedBase, waitingForTeammates: !silentWait && awaiting.has(task.threadId) && !task.busy, ...(keepWarm ? { cacheKeepWarm: keepWarm } : {}), ...(ownTurn(task.threadId) ? { private: true as const } : {}), ...inbox(task.threadId), ...askedBy(task) };
    const asleep = snoozedUntil === 0 || (snoozedUntil !== undefined && snoozedUntil > Date.now());
    return asleep ? { ...coordinated, snoozedUntil } : coordinated;
  };

  /** Strips provider session ids (resumeCursors) here, not at call sites, so no broadcast or paired phone ever gets them. */
  const wireBot = (bot: BotRecord): WireBot => {
    const { resumeCursors: _resumeCursors, tasks, approvalGrant, lastProfileRequestId: _lastProfileRequestId, lastTeamSetupReceipt: _lastTeamSetupReceipt, packageBase: _packageBase, assignedSkills: _assignedSkills, mainThreadChoice: _mainThreadChoice, ...rest } = bot;
    // Clients see Ask while an elevated grant awaits the desktop's confirmation, never a grant that may still roll back.
    const visible = approvalGrant && !approvalGrant.threadOnly
      ? { ...rest, approvalMode: "ask" as const, autoApprove: false }
      : { ...rest, approvalMode: approvalModeFor(rest) };
    const silent = isSilentProactiveThread(bot.threadId);
    const silentWait = silent || isSilentProactiveWaiting(bot.threadId);
    const maskedVisible = silent ? { ...visible, busy: false, activity: "idle" as const } : visible;
    const awaiting = threadsAwaitingTeammates();
    return { ...maskedVisible, waitingForTeammates: !silentWait && awaiting.has(bot.threadId) && !threadBusy(bot.id, bot.threadId),
      mainThreadId: botMainThread(bot.id),
      avatarUrl: maskedVisible.avatarUrl ?? null, ...(tasks ? { tasks: tasks.map((task) => wireTask(task, bot.modelSelection, awaiting)) } : {}) };
  };

  const wireTrustedApprovalBot = (bot: BotRecord) => {
    const { resumeCursors: _resumeCursors, tasks, approvalGrant: _approvalGrant, lastProfileRequestId: _lastProfileRequestId, lastTeamSetupReceipt: _lastTeamSetupReceipt, packageBase: _packageBase, assignedSkills: _assignedSkills, mainThreadChoice: _mainThreadChoice, ...rest } = bot;
    const awaiting = threadsAwaitingTeammates();
    return { ...rest, approvalMode: approvalModeFor(rest), mainThreadId: botMainThread(bot.id), avatarUrl: rest.avatarUrl ?? null, ...(tasks ? { tasks: tasks.map((task) => wireTask(task, bot.modelSelection, awaiting)) } : {}) };
  };

  return { wireTask, wireBot, wireTrustedApprovalBot };
}
