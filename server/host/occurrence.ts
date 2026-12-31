import { runsOnce } from "../../shared/limit-reset.ts";
import { noStartSpacing } from "../routine-no-start.ts";
import { blockingRun } from "../routine-skips.ts";
import { BLOCK_OPEN, MAX_EVENT_CHARS } from "../app-events.ts";
import { recordsText } from "../records-block.ts";
import { EVENT_RETRY_WINDOW_MS, type EventRunReceipt } from "../routine-event-receipts.ts";
import type { Routine, RoutineRun, RoutineRunOn } from "../routines.ts";
import type { TriggerSource } from "../../shared/plugin-api/source.ts";

export function occurrenceId(routineId: string, scheduledFor: number, sourceId?: string): string {
  return JSON.stringify(sourceId === undefined ? [routineId, scheduledFor] : [routineId, scheduledFor, sourceId]);
}

export function alreadyScheduled(routine: Routine, scheduledFor: number, runs: readonly RoutineRun[]): boolean {
  if (routine.lastOccurrenceId === occurrenceId(routine.id, scheduledFor) || routine.lastSkippedAt === scheduledFor) return true;
  return runs.some(run => run.routineId === routine.id && !run.manual && !run.checkKey &&
    (run.triggerSource ?? "schedule") === "schedule" &&
    (run.scheduledFor === scheduledFor || run.occurrence?.scheduledFor === scheduledFor));
}

export function skipCause(routine: Routine, runs: readonly RoutineRun[], now: number) {
  if (runsOnce(routine.schedule)) return;
  const blocker = blockingRun(runs, routine.id);
  if (blocker) {
    const queued = runs.some(run => run.routineId === routine.id && run.status === "queued" &&
      (run.triggerSource ?? (run.manual ? "manual" : "schedule")) === "schedule");
    if (routine.overlap !== "queue" || queued) return { behind: blocker.run.id, why: blocker.why, waitingSince: blocker.waitingSince };
  }
  const spaced = noStartSpacing(routine, runs);
  if (spaced && spaced.until > now) return { behind: `no-start:${spaced.last.id}`, why: "routines.server.part.computerNoStart" as const };
}

export function eventReceipt(receipts: readonly EventRunReceipt[], runs: readonly RoutineRun[], webhookId: string, deliveryId: string, now: number) {
  const receipt = receipts.find(row => row.webhookId === webhookId && row.deliveryId === deliveryId && row.acceptedAt >= now - EVENT_RETRY_WINDOW_MS);
  if (receipt) return { id: receipt.runId };
  const active = runs.find(run => run.webhookId === webhookId && run.deliveryId === deliveryId &&
    ["queued", "running", "waiting"].includes(run.status));
  return active ? { id: active.id } : null;
}

export interface TriggerInput {
  webhookId: string;
  webhookName: string;
  prompt: string;
  botId: string;
  runOn: RoutineRunOn;
  deliveryId: string;
  receivedAt: number;
  eventSource?: "app" | "wait";
  sameConversation?: boolean;
  resultsThreadId?: string;
}

export function reservedWait(runs: readonly RoutineRun[], input: TriggerInput, reservedId: string) {
  if (input.eventSource !== "wait") throw new Error("Only internal waits reserve a run");
  const existing = runs.find(run => run.id === reservedId);
  if (!existing) return null;
  if (existing.eventSource !== "wait" || existing.deliveryId !== input.deliveryId || existing.botId !== input.botId ||
      existing.webhookId !== input.webhookId || existing.resultsThreadId !== input.resultsThreadId ||
      existing.prompt !== input.prompt) throw new Error("等待收据与原任务不一致");
  return { id: reservedId };
}

export function eventContent(prompt: string, triggerId: string, eventId: string, source?: TriggerSource): string {
  if (!source) return prompt;
  const block = prompt.slice(Math.max(0, prompt.lastIndexOf(BLOCK_OPEN)));
  const context = source.describe({ triggerId, eventId, block });
  return context ? prompt + "\n\n" + recordsText("app event", context, MAX_EVENT_CHARS) : prompt;
}
