import { intervalAllowsOccurrence, isSameLocalDay, latestIntervalOccurrence, MAX_DATE_MS } from "../routine-intervals.ts";
import { cloneSchedule, nextOccurrence, RoutineScheduleError, type RoutineIntervalSchedule, type RoutineSchedule } from "../routine-schedules.ts";
import type { Routine, RoutineRun } from "../routines.ts";

export type DueRule = (schedule: RoutineSchedule, after: number) => number | null;

export function nextDue(schedule: RoutineSchedule, after: number, rule?: DueRule): number | null {
  if (!rule || schedule.type === "once" || schedule.type === "limit_reset") return nextOccurrence(schedule, after);
  const at = rule(cloneSchedule(schedule), after);
  if (at !== null && (!Number.isSafeInteger(at) || at <= after || at > MAX_DATE_MS)) {
    throw new RoutineScheduleError("The next scheduled time must be after the current occurrence");
  }
  return at;
}

export function initialDue(schedule: RoutineSchedule, now: number, rule?: DueRule): number | null {
  return schedule.type === "once" || schedule.type === "limit_reset" ? schedule.at : nextDue(schedule, now, rule);
}

export function intervalPlan(schedule: RoutineSchedule, rule?: DueRule): true | undefined {
  return schedule.type === "interval" && rule ? true : undefined;
}

export function scheduledTime(routine: Routine, now: number, catchUpMs: number): number {
  const pending = routine.nextRunAt!;
  if (routine.schedule.type !== "interval" || routine.pinnedInterval || now - pending > catchUpMs) return pending;
  return Math.max(pending, latestIntervalOccurrence(routine.schedule, now) ?? pending);
}

export interface ScheduledOccurrence {
  scheduledFor: number;
  interval?: RoutineIntervalSchedule;
  pinned?: true;
}

export function captureOccurrence(routine: Routine, scheduledFor: number): ScheduledOccurrence {
  const schedule = cloneSchedule(routine.schedule);
  return schedule.type === "interval" ? { scheduledFor, interval: schedule, pinned: routine.pinnedInterval } : { scheduledFor };
}

export function intervalDispatch(run: RoutineRun, routine: Routine | undefined, now: number) {
  const schedule = run.occurrence ? run.occurrence.interval : routine?.schedule;
  if (schedule?.type !== "interval") return { scheduledFor: run.scheduledFor, ready: true, ended: false };
  const latest = latestIntervalOccurrence(schedule, now);
  const scheduledFor = run.occurrence?.pinned ? run.scheduledFor : Math.max(run.scheduledFor, latest ?? run.scheduledFor);
  const restricted = schedule.weekdays !== undefined || schedule.window !== undefined;
  const ready = intervalAllowsOccurrence(schedule, now) && (!restricted || (latest !== null && isSameLocalDay(latest, now)));
  return { scheduledFor, ready, ended: !ready && nextOccurrence(schedule, now) === null };
}
