// Chief of Staff active interruption and intervention for delegated teammate assignments:
// - Strict authority boundary (Chief only, managed targets only, delegated assignments only — never user-started 1:1 chats).
// - Tracks Chief-initiated turn stops so the transcript shows a distinct Chief interrupt badge and never files a failure incident.
// - Lightweight per-turn and sliding-window rate guardrails prevent runaway interrupt loops.
import { CHIEF_STOPPED_TURN_NAME, isStoppedTurnName } from "../shared/client-cancel.ts";
import type { WireMessage as Message } from "../shared/wire.ts";
import type { HandoffView } from "./coordinator.ts";

export interface ChiefInterruptInfo {
  botId: string;
  botName: string;
  reason: string;
  intervened?: boolean;
}

export const CHIEF_INTERRUPT_MAX_PER_TURN = 3;
export const CHIEF_INTERRUPT_MAX_PER_TARGET = 3;
export const CHIEF_INTERRUPT_WINDOW_MS = 120_000;
export const CHIEF_INTERRUPT_ASSIGNMENT_DEBOUNCE_MS = 2_000;

/** Mirrors PersonStops for Chief-initiated interrupts on a specialist's thread, so runtime.error and turn.completed
 * settle cleanly as a Chief interrupt (no error bubble, no incident report, distinct badge). */
export class ChiefStops {
  readonly #byThread = new Map<string, string | undefined>();
  readonly #info = new Map<string, ChiefInterruptInfo>();

  stop(threadId: string, liveTurnId: string | undefined, info: ChiefInterruptInfo): void {
    this.#byThread.set(threadId, liveTurnId);
    this.#info.set(threadId, { ...info });
  }

  turnStarted(threadId: string, turnId: string | undefined): void {
    const stopped = this.#byThread.get(threadId);
    if (!this.#byThread.has(threadId)) return;
    if (stopped === undefined) {
      if (turnId !== undefined) this.#byThread.set(threadId, turnId);
    } else if (stopped !== turnId) {
      this.#forget(threadId);
    }
  }

  stopped(threadId: string, turnId: string | undefined): boolean {
    if (!this.#byThread.has(threadId)) return false;
    const stopped = this.#byThread.get(threadId);
    return stopped === undefined || turnId === undefined || stopped === turnId;
  }

  info(threadId: string, turnId?: string): ChiefInterruptInfo | undefined {
    return this.stopped(threadId, turnId) ? this.#info.get(threadId) : undefined;
  }

  turnEnded(threadId: string, turnId: string | undefined): void {
    if (!this.#byThread.has(threadId)) return;
    const stopped = this.#byThread.get(threadId);
    if (stopped === undefined || stopped === turnId) this.#forget(threadId);
  }

  #forget(threadId: string): void {
    this.#byThread.delete(threadId);
    this.#info.delete(threadId);
  }
}

/** Activity row for a turn interrupted by a Chief, deduplicated against any existing stopped row for the same turn. */
export function chiefStoppedTurnRow(
  messages: readonly Message[],
  turnId: string | undefined,
  info: ChiefInterruptInfo,
): Omit<Message, "id" | "at"> | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "user") break;
    if (message.kind === "activity" && isStoppedTurnName(message.tool?.name ?? "") && message.turnId === turnId) return null;
  }
  return {
    role: "bot",
    kind: "activity",
    tool: { name: CHIEF_STOPPED_TURN_NAME, ok: true },
    turnId,
    stoppedBy: { id: info.botId, name: info.botName },
    chiefInterrupt: { ...info },
  };
}

export interface InterruptGuardOptions {
  maxPerTurn?: number;
  maxPerTargetInWindow?: number;
  windowMs?: number;
  assignmentDebounceMs?: number;
  now?: () => number;
}

export type InterruptGuardDecision =
  | { ok: true }
  | { ok: false; status: 429; error: string };

/** Lightweight anti-loop guardrail: caps per-turn interrupts, per-target bursts, and rapid duplicate assignment aborts. */
export class ChiefInterruptGuard {
  readonly #maxPerTurn: number;
  readonly #maxPerTargetInWindow: number;
  readonly #windowMs: number;
  readonly #assignmentDebounceMs: number;
  readonly #now: () => number;
  readonly #byTarget = new Map<string, number[]>();
  readonly #byAssignment = new Map<string, number>();

  constructor(options: InterruptGuardOptions = {}) {
    this.#maxPerTurn = options.maxPerTurn ?? CHIEF_INTERRUPT_MAX_PER_TURN;
    this.#maxPerTargetInWindow = options.maxPerTargetInWindow ?? CHIEF_INTERRUPT_MAX_PER_TARGET;
    this.#windowMs = options.windowMs ?? CHIEF_INTERRUPT_WINDOW_MS;
    this.#assignmentDebounceMs = options.assignmentDebounceMs ?? CHIEF_INTERRUPT_ASSIGNMENT_DEBOUNCE_MS;
    this.#now = options.now ?? Date.now;
  }

  check(params: { chiefId: string; targetBotId: string; targetBotName: string; assignmentId: string; turnCount: number }): InterruptGuardDecision {
    const now = this.#now();
    if (params.turnCount >= this.#maxPerTurn) {
      return {
        ok: false,
        status: 429,
        error: `Interrupt limit reached (${this.#maxPerTurn} per turn). Stop interrupting and summarize the current state for the user instead.`,
      };
    }
    const lastAssignmentAt = this.#byAssignment.get(params.assignmentId);
    if (lastAssignmentAt !== undefined && now - lastAssignmentAt < this.#assignmentDebounceMs) {
      return {
        ok: false,
        status: 429,
        error: `Assignment ${params.assignmentId} was just interrupted moments ago; wait briefly instead of interrupting repeatedly.`,
      };
    }
    const key = `${params.chiefId}:${params.targetBotId}`;
    const recent = (this.#byTarget.get(key) ?? []).filter((ts) => now - ts < this.#windowMs);
    if (recent.length > 0) this.#byTarget.set(key, recent);
    else this.#byTarget.delete(key);
    if (recent.length >= this.#maxPerTargetInWindow) {
      return {
        ok: false,
        status: 429,
        error: `Too many interrupts against @${params.targetBotName} (${this.#maxPerTargetInWindow} within ${Math.round(this.#windowMs / 1000)}s). Avoid interrupt loops and explain the blocker to the user.`,
      };
    }
    return { ok: true };
  }

  record(params: { chiefId: string; targetBotId: string; assignmentId: string }): void {
    const now = this.#now();
    const key = `${params.chiefId}:${params.targetBotId}`;
    const recent = (this.#byTarget.get(key) ?? []).filter((ts) => now - ts < this.#windowMs);
    recent.push(now);
    this.#byTarget.set(key, recent);
    this.#byAssignment.set(params.assignmentId, now);
    // Bound map growth in long-running processes.
    if (this.#byAssignment.size > 256) {
      for (const [id, ts] of this.#byAssignment) {
        if (now - ts >= this.#assignmentDebounceMs) this.#byAssignment.delete(id);
      }
    }
  }
}

export const DIRECT_CHAT_REFUSAL =
  "Cannot interrupt a direct conversation started by the user — interrupt_bot only applies to delegated or coordinated teammate assignments.";

const LIVE_STATUSES: ReadonlySet<HandoffView["status"]> = new Set(["running", "resume", "waiting", "queued"]);

export function isLiveDelegatedNode(node: HandoffView | undefined): node is HandoffView {
  return Boolean(node && node.parentId && LIVE_STATUSES.has(node.status));
}

export function pickDelegatedNodeForBot(nodes: readonly HandoffView[]): { kind: "one"; node: HandoffView } | { kind: "none" } | { kind: "ambiguous"; nodes: HandoffView[] } {
  const live = nodes.filter(isLiveDelegatedNode);
  if (live.length === 0) return { kind: "none" };
  if (live.length === 1) return { kind: "one", node: live[0]! };
  const running = live.filter((n) => n.status === "running" || n.status === "resume");
  if (running.length === 1) return { kind: "one", node: running[0]! };
  return { kind: "ambiguous", nodes: live };
}
