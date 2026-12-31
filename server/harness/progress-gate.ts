// Coalesces turn.progress for the bus. An engine can report a tool call's input dozens of times a second; the chat's
// status line needs a frame only when what it shows changes, and never more than a few a second.
import { executionKey } from "../turns/revision-proxy.ts";
import { progressKey } from "../../shared/turn-progress.ts";
import type { RuntimeEvent } from "../contracts.ts";

export type ProgressEvent = Extract<RuntimeEvent, { type: "turn.progress" }>;

/** The least time between two frames for one execution. */
export const PROGRESS_FRAME_MS = 400;

interface ThreadGate {
  shown: string;
  sentAt: number;
  pending: ProgressEvent | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ProgressGate {
  private readonly executions = new Map<string, ThreadGate>();
  private readonly send: (event: ProgressEvent) => void;
  private readonly now: () => number;
  private readonly frameMs: number;

  // No parameter properties: Node's type-stripping cannot transform them.
  constructor(send: (event: ProgressEvent) => void, options: { now?: () => number; frameMs?: number } = {}) {
    this.send = send;
    this.now = options.now ?? Date.now;
    this.frameMs = options.frameMs ?? PROGRESS_FRAME_MS;
  }

  /** A report that reads like the last one sent is dropped; a new one goes now, or when the execution's frame window ends. */
  offer(event: ProgressEvent): void {
    const key = executionKey(event);
    let gate = this.executions.get(key);
    if (!gate) {
      gate = { shown: "", sentAt: -Infinity, pending: null, timer: null };
      this.executions.set(key, gate);
    }
    if (progressKey(event) === gate.shown) {
      gate.pending = null;
      return;
    }
    const wait = gate.sentAt + this.frameMs - this.now();
    if (wait <= 0) {
      this.release(gate);
      this.emit(gate, event);
      return;
    }
    gate.pending = event;
    if (gate.timer) return;
    const held = gate;
    held.timer = setTimeout(() => {
      held.timer = null;
      const next = held.pending;
      held.pending = null;
      if (next) this.emit(held, next);
    }, wait);
    held.timer.unref?.();
  }

  /** Anything else the execution reports is newer than a waiting report, which is dropped; the turn's end forgets the execution. */
  supersede(key: string, ended: boolean): void {
    const gate = this.executions.get(key);
    if (!gate) return;
    this.release(gate);
    gate.shown = "";
    if (ended) this.executions.delete(key);
  }

  private release(gate: ThreadGate): void {
    if (gate.timer) clearTimeout(gate.timer);
    gate.timer = null;
    gate.pending = null;
  }

  private emit(gate: ThreadGate, event: ProgressEvent): void {
    gate.shown = progressKey(event);
    gate.sentAt = this.now();
    this.send(event);
  }
}
