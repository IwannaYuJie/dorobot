// Nothing a bot does on its own holds a routine's schedule up without end: a started run stops after a limit of work, a
// scheduled run queued behind its busy bot is given up after an hour, and stopping a turn never keeps the scheduler
// from its other routines. Each ends with its reason on the run's row. The work and the busy wait are added up one
// scheduler pass at a time, each step capped, so the hours a computer slept, or a clock that jumped, are in neither.
import { ROUTINE_GOAL_RUN_LIMIT_MINUTES, ROUTINE_RUN_LIMIT_MINUTES } from "../shared/routines.ts";
import { DUE_CLOCK_MS } from "./due-timer.ts";
import { codedLine, fittedLine, type RoutineLine } from "./routine-lines.ts";
import { ROUTINE_BUSY_WAIT_MS } from "./routine-recovery.ts";
import { activeMs } from "./routine-waits.ts";
import type { RoutineManagerOptions, RoutineRun } from "./routines.ts";

/** How often the scheduler passes while a run works, to count that work. */
export const COUNT_STEP_MS = DUE_CLOCK_MS;
/** The most one pass adds to a count: a longer gap is the computer asleep or the clock moved, not work. */
export const COUNT_STEP_CAP_MS = 2 * COUNT_STEP_MS;
/** How long the scheduler waits for a turn to stop before it goes on to its other work. */
export const SCHEDULER_STOP_WAIT_MS = 10_000;
/** After a stop that did not finish in that time, its routine starts no new run until the stop is confirmed, or this long has passed. */
export const STOP_CONFIRM_WAIT_MS = 5 * 60_000;
/** While it waits, the stop is sent again this often. */
export const STOP_RETRY_MS = 60_000;

type Counted = "workedMs" | "busyMs";

/** Adds up a run's `workedMs` (time in status running since its current start) and `busyMs` (time a scheduled run has
 * been seen queued behind its busy bot), pass by pass. When each was last counted is kept in memory only, so the time a
 * process was down is in neither. */
export class RunClock {
  private readonly counted = new WeakMap<RoutineRun, Partial<Record<Counted, number>>>();

  /** Adds the time since `field` was last counted, at most COUNT_STEP_CAP_MS; the first sight of a run adds nothing. The total. */
  count(run: RoutineRun, field: Counted, now: number): number {
    const at = this.counted.get(run) ?? {}, since = at[field];
    this.counted.set(run, { ...at, [field]: now });
    run[field] = (run[field] ?? 0) + (since === undefined ? 0 : Math.min(COUNT_STEP_CAP_MS, Math.max(0, now - since)));
    return run[field];
  }

  /** Counting starts from `now`: nothing before it is added. */
  from(run: RoutineRun, field: Counted, now: number): void { this.counted.set(run, { ...this.counted.get(run), [field]: now }); }

  /** Counting stops. `forget` drops the total too. */
  stop(run: RoutineRun, field: Counted, forget = false): void {
    const { [field]: _stopped, ...rest } = this.counted.get(run) ?? {};
    this.counted.set(run, rest);
    if (forget) delete run[field];
  }

  /** The run goes to work, at its start or after a wait. */
  work(run: RoutineRun, now: number): void {
    this.from(run, "workedMs", now);
    Object.assign(run, { status: "running", attention: undefined } satisfies Partial<RoutineRun>);
  }

  /** The run begins to wait: its work so far is counted, and the wait is not. */
  rest(run: RoutineRun, now: number): void {
    if (run.status === "running") this.count(run, "workedMs", now);
    this.stop(run, "workedMs");
  }
}

type Started = Pick<RoutineRun, "status" | "startedAt" | "timeoutMinutes" | "waitedMs" | "workedMs" | "asked" | "target" | "triggerSource" | "wrapUpChecked">;
const defaultLimitMs = (run: Pick<RoutineRun, "target">) => (run.target === "room-goal" ? ROUTINE_GOAL_RUN_LIMIT_MINUTES : ROUTINE_RUN_LIMIT_MINUTES) * 60_000;
const started = (run: Started) => run.startedAt != null && (run.status === "running" || run.status === "waiting");

const WRAP_UP_MS = 5 * 60_000;
const wrapUpEligible = (run: Started) => run.target === "bot" && run.triggerSource !== "webhook" && run.triggerSource !== "api" &&
  (run.timeoutMinutes ?? ROUTINE_RUN_LIMIT_MINUTES) > 10;
const mayRemind = (run: Started) => wrapUpEligible(run) && run.status === "running" && !run.asked && !run.wrapUpChecked;
const remainingMs = (run: Started, now: number) => run.timeoutMinutes == null
  ? defaultLimitMs(run) - (run.workedMs ?? 0)
  : run.timeoutMinutes * 60_000 - activeMs(run, now);

export function wrapUpDue(run: Started, now: number): boolean {
  if (!started(run) || !mayRemind(run)) return false;
  const remaining = remainingMs(run, now);
  return remaining > 0 && remaining <= WRAP_UP_MS;
}

const finishWork = "Restore anything you changed temporarily (such as audio settings or processes you started) and submit your results before the deadline.";
export const WRAP_UP_NOTE = "At most five minutes of work remain. Wrap up now. " + finishWork;

export function wrapUpPrompt(run: Started | null, canSteer: boolean): string {
  if (!run || canSteer || !wrapUpEligible(run)) return "";
  return ` This run has a ${run.timeoutMinutes ?? ROUTINE_RUN_LIMIT_MINUTES}-minute work limit. Start wrapping up about five minutes before it ends. ${finishWork}`;
}

/** Wake at the next work-counting step, wrap-up reminder or hard limit, whichever comes first. */
export function runLimitAt(run: Started, now: number): number | null {
  if (!started(run) || (run.timeoutMinutes == null ? run.status !== "running" : run.asked)) return null;
  const remaining = remainingMs(run, now);
  const next = mayRemind(run) ? remaining - WRAP_UP_MS : remaining;
  return now + Math.max(0, run.timeoutMinutes == null ? Math.min(COUNT_STEP_MS, next) : next);
}

/** Counts this pass's work for a running run, and says why a started run must stop now; null while it is within its
 * limit. A routine's own limit counts as it always has (`activeMs`: the time since the run started, less its open
 * approvals and questions). The default one counts work only, so it never ends a run that waits. */
export function runOverLimit(run: RoutineRun, clock: RunClock, now: number): RoutineLine | null {
  if (!started(run)) return null;
  const worked = run.status === "running" ? clock.count(run, "workedMs", now) : run.workedMs ?? 0;
  if (run.timeoutMinutes != null) return activeMs(run, now) >= run.timeoutMinutes * 60_000 ? fittedLine("error", `Stopped after reaching the ${run.timeoutMinutes}-minute run limit`, undefined) : null;
  return run.status === "running" && worked >= defaultLimitMs(run) ? codedLine("error", "routines.server.overLimit", { hours: defaultLimitMs(run) / 3_600_000 }) : null;
}

/** A queued run that cannot start because its bot is busy. While `counts` (a scheduled occurrence, not one of checked
 * items, not behind its own routine's earlier run), the passes that see it so add up in `busyMs`, and the line is why it
 * is given up once that reaches ROUTINE_BUSY_WAIT_MS: its routine's next occurrence does the work. Any other run waits
 * as long as it takes (nothing comes after an event's or a person's run), and `busyMs` is dropped. `changed`: worth saving. */
export function busyWait(run: RoutineRun, clock: RunClock, counts: boolean, now: number): { changed: boolean; missed: RoutineLine | null } {
  const before = run.busyMs;
  if (!counts) {
    clock.stop(run, "busyMs", true);
    return { changed: before !== undefined, missed: null };
  }
  const total = clock.count(run, "busyMs", now);
  const changed = before === undefined || Math.floor(before / 60_000) !== Math.floor(total / 60_000);
  return { changed, missed: total >= ROUTINE_BUSY_WAIT_MS ? codedLine("error", "routines.server.busyTooLong", { minutes: ROUTINE_BUSY_WAIT_MS / 60_000 }) : null };
}

export type StopState = "pending" | "confirmed" | "unconfirmed";

/** Stops of a turn that did not finish in SCHEDULER_STOP_WAIT_MS, by run: the old turn may still be running, so
 * its routine starts nothing new until the stop is confirmed (the stop returns, or the turn's end arrives) or
 * STOP_CONFIRM_WAIT_MS passes. `changed` hears each state, to mark the run's row. */
export class SlowStops {
  /** How often a stop did not finish in time, since this process started. */
  count = 0;
  private readonly open = new Map<string, { since: number; triedAt: number }>();
  private readonly now: () => number;
  private readonly changed: (runId: string, state: StopState) => void;

  constructor(now: () => number, changed: (runId: string, state: StopState) => void) {
    this.now = now;
    this.changed = changed;
  }

  timedOut(runId: string): void {
    this.count += 1;
    console.warn(`routines: stopping a turn did not finish in ${SCHEDULER_STOP_WAIT_MS / 1000} s; the scheduler went on without it`);
    if (this.open.has(runId)) return;
    this.open.set(runId, { since: this.now(), triedAt: this.now() });
    this.changed(runId, "pending");
  }

  confirmed(runId: string): void {
    if (this.open.delete(runId)) this.changed(runId, "confirmed");
  }

  holds(runId: string | undefined): boolean {
    return runId !== undefined && this.open.has(runId);
  }

  /** Gives up on stops outstanding for STOP_CONFIRM_WAIT_MS; the runs whose stop is due to be sent again. */
  sweep(): string[] {
    const now = this.now(), again: string[] = [];
    for (const [runId, stop] of this.open) {
      if (now - stop.since >= STOP_CONFIRM_WAIT_MS) {
        this.open.delete(runId);
        this.changed(runId, "unconfirmed");
      } else if (now - stop.triedAt >= STOP_RETRY_MS) {
        stop.triedAt = now;
        again.push(runId);
      }
    }
    return again;
  }
}

/** Marks a finished run's row while its stop is outstanding, and says so for good when it was never confirmed; a stop
 * confirmed in time leaves no mark. False when the row is as it was. */
export function markStop(run: RoutineRun, state: StopState): boolean {
  if (["queued", "running", "waiting"].includes(run.status)) return false;
  if (state === "confirmed") {
    if (run.attentionCode !== "routines.server.stopPending") return false;
    Object.assign(run, { attention: undefined, attentionCode: undefined, attentionParams: undefined } satisfies Partial<RoutineRun>);
    return true;
  }
  const line = state === "pending" ? codedLine("attention", "routines.server.stopPending", { minutes: STOP_CONFIRM_WAIT_MS / 60_000 }) : codedLine("attention", "routines.server.stopUnconfirmed");
  Object.assign(run, line.codes, { attention: line.text } satisfies Partial<RoutineRun>);
  return true;
}

async function within(work: Promise<void>, slow: SlowStops, runId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), SCHEDULER_STOP_WAIT_MS); timer.unref?.(); });
  try {
    if (await Promise.race([work, late]) !== "late") return slow.confirmed(runId);
    slow.timedOut(runId);
    work.then(() => slow.confirmed(runId), () => {});
  } finally {
    clearTimeout(timer);
  }
}

/** A live view of the same options in which each stop of a turn or goal is given SCHEDULER_STOP_WAIT_MS: an engine that
 * never answers its interrupt is noted in `slow` and left behind, while the stop itself keeps going. */
export function withBoundedStops(options: RoutineManagerOptions, slow: SlowStops): RoutineManagerOptions {
  return Object.create(options, {
    interruptTurn: { get: (): RoutineManagerOptions["interruptTurn"] => options.interruptTurn && ((botId, threadId, runId, reason) =>
      within(options.interruptTurn!(botId, threadId, runId, reason), slow, runId)) },
    interruptGoal: { get: (): RoutineManagerOptions["interruptGoal"] => options.interruptGoal && ((groupId, threadId, outcome, runId) =>
      within(options.interruptGoal!(groupId, threadId, outcome, runId), slow, runId)) },
  }) as RoutineManagerOptions;
}
