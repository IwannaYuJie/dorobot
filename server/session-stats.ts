import { constants, mkdirSync } from "node:fs";
import { open, readFile, stat as statFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  SessionContextBreakdown,
  SessionStatsScopeReason,
  SessionStatsSnapshot,
  SessionTimingStats,
  SessionTokenStats,
  SessionTokenTotals,
} from "../shared/session-stats.ts";
import { writeFileAtomic } from "./atomic.ts";
import { contextWindowFor } from "./context-budget.ts";
import type { ModelCatalog, RuntimeEvent } from "./contracts.ts";
import { isRuntimeEvent } from "./thread-events.ts";

const BROADCAST_INTERVAL_MS = 400;
const MAX_CACHED_THREADS = 128;
const READ_CHUNK = 64 * 1024;
const MAX_SEEN_EVENTS = 4_000;
const MAX_STARTED_TURNS = 2_000;
const MAX_STORED_USAGES = 500;
const MAX_PENDING_EVENTS = 500;
const MAX_MESSAGE_TOKEN_CACHE = 4_000;
const CHECKPOINT_MIN_BYTES = 64 * 1024;
export const RECENT_CACHE_WINDOW_TURNS = 20;
const RECENT_TURNS_BUFFER = RECENT_CACHE_WINDOW_TURNS + 1;

const messageTokenCache = new Map<string, number>();

function estimateMessageTokensCached(message: { id?: string; at: number; text: string }): number {
  const key = `${message.id ?? ""}:${message.at}:${message.text.length}:${message.text.slice(0, 24)}:${message.text.slice(-24)}`;
  const cached = messageTokenCache.get(key);
  if (cached !== undefined) return cached;
  const est = estimateTextTokens(message.text);
  if (messageTokenCache.size >= MAX_MESSAGE_TOKEN_CACHE) {
    const oldest = messageTokenCache.keys().next().value;
    if (oldest !== undefined) messageTokenCache.delete(oldest);
  }
  messageTokenCache.set(key, est);
  return est;
}

function textTokenWeight(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu);
  return (cjk?.length ?? 0) * 0.7 + (text.length - (cjk?.join("").length ?? 0)) / 3.8;
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(textTokenWeight(text));
}

export interface SessionStatsTarget {
  botId: string | null;
  groupId: string | null;
  model?: string;
  instanceId?: string;
  provider?: string;
  catalog?: ModelCatalog;
  busy?: boolean;
  freshStartAt?: number;
  rewound?: boolean;
  prompt?: {
    soul?: string;
    memory?: string;
    files?: boolean;
    coordination?: boolean;
    browser?: boolean;
    desktop?: boolean;
    dataOrEmail?: boolean;
    customMcpCount?: number;
  };
  messages?: () => readonly { id?: string; at: number; text: string; pendingInput: boolean }[];
}

type Interval = [start: number, end: number];

function union(intervals: readonly Interval[], start: number, end: number): number {
  let right = start;
  let duration = 0;
  for (const [from, to] of intervals) {
    const left = Math.max(right, from);
    const stop = Math.min(end, to);
    if (stop <= left) continue;
    duration += stop - left;
    right = stop;
  }
  return duration;
}

type Step = { start: number; first?: number; outputAt?: number; streamed?: boolean; streamedWeight?: number; end?: number };
type Turn = {
  id: string | null;
  engine: string;
  provider: string;
  start: number;
  last: number;
  live: boolean;
  steps: Step[];
  tools: Map<string, number>;
  toolWindows: Interval[];
  approvals: Map<string, number>;
  approvalWindows: Interval[];
  toolsEndedAt?: number;
  outputWeight: number;
};

type Timing = Pick<SessionTimingStats, "steps" | "modelDurationMs" | "toolDurationMs" | "generationDurationMs" | "ttftSamples"> &
  { ttftTotal: number; lastTtftMs: number | null; lastFirst: number; streamedSteps: number; streamedWeight: number };

function emptyTiming(): Timing {
  return { steps: 0, modelDurationMs: 0, toolDurationMs: 0, generationDurationMs: 0, ttftSamples: 0, ttftTotal: 0, lastTtftMs: null, lastFirst: -Infinity, streamedSteps: 0, streamedWeight: 0 };
}

function addTiming(total: Timing, more: Timing): void {
  total.steps += more.steps;
  total.modelDurationMs += more.modelDurationMs;
  total.toolDurationMs += more.toolDurationMs;
  total.generationDurationMs += more.generationDurationMs;
  total.ttftSamples += more.ttftSamples;
  total.ttftTotal += more.ttftTotal;
  total.streamedSteps += more.streamedSteps;
  total.streamedWeight += more.streamedWeight;
  if (more.lastFirst >= total.lastFirst) {
    total.lastFirst = more.lastFirst;
    total.lastTtftMs = more.lastTtftMs;
  }
}

function closeImplicitTools(turn: Turn, at: number, olderThanMs = 0, capDurationMs?: number): void {
  if (!turn.tools.size) return;
  let closedLatest: number | undefined;
  for (const [id, start] of Array.from(turn.tools.entries())) {
    if (at - start < olderThanMs) continue;
    const ended = capDurationMs !== undefined ? Math.min(at, start + capDurationMs) : at;
    turn.toolWindows.push([start, Math.max(start, ended)]);
    turn.tools.delete(id);
    closedLatest = closedLatest === undefined ? ended : Math.max(closedLatest, ended);
  }
  if (!turn.tools.size && closedLatest !== undefined) {
    turn.toolsEndedAt = Math.max(turn.toolsEndedAt ?? closedLatest, closedLatest);
  }
}

function turnTiming(turn: Turn, end: number, running: boolean): Timing {
  const byStart = (a: Interval, b: Interval) => a[0] - b[0];
  const tools = turn.toolWindows.concat(Array.from(turn.tools.values(), (from): Interval => [from, end])).sort(byStart);
  const approvals = turn.approvalWindows.concat(Array.from(turn.approvals.values(), (from): Interval => [from, end])).sort(byStart);
  const blocked = tools.concat(approvals).sort(byStart);
  const result = emptyTiming();
  result.steps = turn.steps.length;
  result.toolDurationMs = union(tools, turn.start, end);
  result.modelDurationMs = Math.max(0, end - turn.start - union(blocked, turn.start, end));
  for (const step of turn.steps) {
    if (step.first === undefined) continue;
    const ttft = Math.max(0, step.first - step.start - union(approvals, step.start, step.first));
    result.ttftSamples += 1;
    result.ttftTotal += ttft;
    result.lastTtftMs = ttft;
    result.lastFirst = step.first;
    if (step.streamed) {
      result.streamedSteps += 1;
      result.streamedWeight += step.streamedWeight ?? 0;
    }
    if (step.outputAt === undefined) continue;
    const until = Math.min(end, step.end ?? end);
    const outputEnd = step.end !== undefined || (running && step.streamed) || (step.streamed && step.outputAt === step.first)
      ? until : Math.min(until, step.outputAt);
    result.generationDurationMs += Math.max(0, outputEnd - step.first - union(blocked, step.first, outputEnd));
  }
  return result;
}

function currentStep(turn: Turn): Step | undefined {
  const step = turn.steps.at(-1);
  return step?.end === undefined ? step : undefined;
}

function responseStep(turn: Turn, at: number): Step | undefined {
  if (turn.tools.size) return undefined;
  let step = currentStep(turn);
  if (!step) {
    step = { start: Math.min(at, turn.toolsEndedAt ?? at) };
    turn.steps.push(step);
  }
  step.first ??= at;
  return step;
}

type Counts = { input: number; output: number; cachedInput: number; reasoning: number };
type UsageEvent = Extract<RuntimeEvent, { type: "thread.token-usage.updated" }>;
type StatsEvent = { event: RuntimeEvent; at: number; outputWeight?: number };

const zeroCounts = (): Counts => ({ input: 0, output: 0, cachedInput: 0, reasoning: 0 });
const tokenCount = (n: number | undefined): number => typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
const countFrame = (event: { input: number; output: number; cachedInput?: number; reasoning?: number }): Counts =>
  ({ input: tokenCount(event.input), output: tokenCount(event.output), cachedInput: tokenCount(event.cachedInput), reasoning: tokenCount(event.reasoning) });

function addCounts(total: Counts, counts: Counts, direction = 1): void {
  total.input += direction * counts.input;
  total.output += direction * counts.output;
  total.cachedInput += direction * counts.cachedInput;
  total.reasoning += direction * counts.reasoning;
}

function strongerFrame(previous: Counts | undefined, next: Counts): Counts {
  if (!previous) return next;
  if (previous.input >= next.input && previous.output >= next.output &&
      (previous.input > next.input || previous.output > next.output)) return previous;
  return next;
}

class TurnUsage {
  private calls = new Map<string, Counts>();
  private callTotal = zeroCounts();
  private latest?: Counts;
  private anonymous?: Counts;
  fallback?: Counts;

  replace(itemId: string | undefined, counts: Counts): void {
    this.latest = strongerFrame(this.latest, counts);
    if (!itemId) {
      this.anonymous = strongerFrame(this.anonymous, counts);
      return;
    }
    const previous = this.calls.get(itemId);
    const next = strongerFrame(previous, counts);
    if (previous) addCounts(this.callTotal, previous, -1);
    addCounts(this.callTotal, next);
    this.calls.set(itemId, next);
  }

  counts(provider: string): Counts | undefined {
    const reportsCalls = provider === "claude" || provider === "claudeAgent";
    if (this.calls.size > 1 || (this.calls.size > 0 && reportsCalls)) return this.callTotal;
    return (reportsCalls ? this.anonymous : this.latest) ?? this.fallback;
  }
}

type Reading = { value: number; at: number };
type EngineContext = {
  sessionId?: string;
  model?: string;
  window?: number;
  usage?: Reading;
  input?: Reading;
  codexTotal?: Counts;
};

function engineKey(event: RuntimeEvent): string {
  return event.providerInstanceId ?? event.provider;
}

interface TurnTokenRecord {
  key: string;
  seq: number;
  startedAt: number;
  updatedAt: number;
  counts: Counts;
}

interface StatsBaseline {
  version: 1;
  resetAt: number;
  lastTurnSeqAtReset: number;
  billedAtReset: Counts;
  dev?: number;
  ino?: number;
  offset?: number;
}

interface StatsCheckpoint {
  version: 2;
  dev: number;
  ino: number;
  offset: number;
  turnsCount: number;
  finished: Timing;
  billed: Counts;
  engines: Array<[string, EngineContext]>;
  lastEngine?: string;
  turnSeq: number;
  recentTurns: TurnTokenRecord[];
}

class SessionState {
  readonly seen = new Set<string>();
  private started = new Set<string>();
  private turnsCount = 0;
  private turns = new Map<string, Turn>();
  private finished = emptyTiming();
  private usages = new Map<string, TurnUsage>();
  private billed = zeroCounts();
  private codexOutput = new Map<string, number>();
  private engines = new Map<string, EngineContext>();
  private lastEngine?: string;
  private turnSeq = 0;
  private recentTurns: TurnTokenRecord[] = [];

  get currentTurnSeq(): number {
    return this.turnSeq;
  }

  billedSnapshot(): Counts {
    return { ...this.billed };
  }

  private recordRecentTurn(key: string, at: number, counts: Counts, mode: "replace" | "add"): void {
    if (!counts.input && !counts.output && !counts.cachedInput && !counts.reasoning) return;
    const existing = this.recentTurns.find((item) => item.key === key);
    if (existing) {
      existing.updatedAt = Math.max(existing.updatedAt, at);
      if (mode === "add") addCounts(existing.counts, counts);
      else existing.counts = { ...counts };
      return;
    }
    const startedAt = this.turns.get(key)?.start ?? at;
    this.turnSeq += 1;
    this.recentTurns.push({
      key,
      seq: this.turnSeq,
      startedAt,
      updatedAt: at,
      counts: { ...counts },
    });
    if (this.recentTurns.length > RECENT_TURNS_BUFFER) {
      this.recentTurns.splice(0, this.recentTurns.length - RECENT_TURNS_BUFFER);
    }
  }

  private rememberSeen(eventId: string): void {
    this.seen.add(eventId);
    if (this.seen.size > MAX_SEEN_EVENTS) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private rememberStarted(turnId: string): void {
    this.started.add(turnId);
    this.turnsCount += 1;
    if (this.started.size > MAX_STARTED_TURNS) {
      for (const oldId of this.started) {
        if (!this.turns.has(oldId)) {
          this.started.delete(oldId);
          if (this.started.size <= MAX_STARTED_TURNS) break;
        }
      }
    }
  }

  toCheckpoint(dev: number, ino: number, offset: number): StatsCheckpoint | null {
    if (this.turns.size > 0) return null;
    return {
      version: 2,
      dev,
      ino,
      offset,
      turnsCount: this.turnsCount,
      finished: { ...this.finished },
      billed: { ...this.billed },
      engines: Array.from(this.engines.entries()),
      ...(this.lastEngine ? { lastEngine: this.lastEngine } : {}),
      turnSeq: this.turnSeq,
      recentTurns: this.recentTurns.map((item) => ({ ...item, counts: { ...item.counts } })),
    };
  }

  static fromCheckpoint(cp: StatsCheckpoint): SessionState {
    const state = new SessionState();
    state.turnsCount = Math.max(0, Math.floor(cp.turnsCount || 0));
    state.finished = { ...emptyTiming(), ...cp.finished };
    state.billed = { ...zeroCounts(), ...cp.billed };
    state.engines = new Map(Array.isArray(cp.engines) ? cp.engines : []);
    state.lastEngine = cp.lastEngine;
    state.turnSeq = Math.max(0, Math.floor(cp.turnSeq || 0));
    state.recentTurns = Array.isArray(cp.recentTurns)
      ? cp.recentTurns
          .filter((item): item is TurnTokenRecord =>
            Boolean(item && typeof item.key === "string" && typeof item.seq === "number" && item.counts))
          .slice(-RECENT_TURNS_BUFFER)
          .map((item) => ({
            key: item.key,
            seq: Math.max(0, Math.floor(item.seq)),
            startedAt: Number.isFinite(item.startedAt) ? item.startedAt : 0,
            updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
            counts: { ...zeroCounts(), ...item.counts },
          }))
      : [];
    return state;
  }

  get hasLiveTurn(): boolean {
    for (const turn of this.turns.values()) if (turn.live) return true;
    return false;
  }

  restoreLiveTurns(previous: SessionState): void {
    for (const [key, turn] of this.turns) {
      if (previous.turns.get(key)?.live) turn.live = true;
    }
  }

  private turnKey(event: RuntimeEvent): string | undefined {
    if (event.turnId) return event.turnId;
    const engine = engineKey(event);
    let latest: string | undefined;
    for (const [key, turn] of this.turns) {
      if (turn.engine === engine) latest = key;
    }
    return latest;
  }

  private recordUsage(event: UsageEvent, engine: EngineContext, key: string, at: number): void {
    const next = countFrame(event);
    const usage = tokenCount(event.contextTokens);
    const window = tokenCount(event.contextWindow);
    if (usage) engine.usage = { value: usage, at };
    if (window) engine.window = window;
    if (!next.input && !next.output) return;

    if (event.provider === "codex") {
      const previous = engine.codexTotal;
      const delta = { ...next };
      if (previous && next.input >= previous.input && next.output >= previous.output) {
        if (event.cachedInput === undefined) next.cachedInput = previous.cachedInput;
        if (event.reasoning === undefined) next.reasoning = previous.reasoning;
        delta.input -= previous.input;
        delta.output -= previous.output;
        delta.cachedInput = Math.max(0, next.cachedInput - previous.cachedInput);
        delta.reasoning = Math.max(0, next.reasoning - previous.reasoning);
      }
      engine.codexTotal = next;
      addCounts(this.billed, delta);
      this.recordRecentTurn(key, at, delta, "add");
      if (this.turns.has(key)) this.codexOutput.set(key, (this.codexOutput.get(key) ?? 0) + delta.output);
      return;
    }

    if (next.input) engine.input = { value: next.input, at };
    this.updateUsage(event.provider, key, at, (turnUsage) => turnUsage.replace(event.itemId, next));
  }

  private updateUsage(provider: string, key: string, at: number, update: (usage: TurnUsage) => void): void {
    const usage = this.usages.get(key) ?? new TurnUsage();
    const prior = usage.counts(provider);
    if (prior) addCounts(this.billed, prior, -1);
    update(usage);
    const next = usage.counts(provider);
    if (next) {
      addCounts(this.billed, next);
      this.recordRecentTurn(key, at, next, "replace");
    }
    this.usages.set(key, usage);
  }

  apply(record: StatsEvent, live: boolean): void {
    const { event, at } = record;
    const key = this.turnKey(event);
    const turn = key === undefined ? undefined : this.turns.get(key);
    if (turn && live) turn.live = true;
    if (this.seen.has(event.eventId)) return;
    this.rememberSeen(event.eventId);
    if (turn) turn.last = Math.max(turn.last, at);

    const engineId = engineKey(event);
    const engine = this.engines.get(engineId) ?? {};
    this.engines.set(engineId, engine);
    if (event.type === "session.started" || event.type === "turn.started" || event.type === "thread.token-usage.updated") this.lastEngine = engineId;

    switch (event.type) {
      case "session.started":
        if (event.rebuilt || (event.sessionId && engine.sessionId && event.sessionId !== engine.sessionId)) {
          engine.codexTotal = undefined;
          engine.usage = engine.input = undefined;
          engine.window = undefined;
        } else if (event.model && engine.model && event.model !== engine.model) {
          engine.usage = engine.input = undefined;
          engine.window = undefined;
        }
        if (event.sessionId) engine.sessionId = event.sessionId;
        if (event.model) engine.model = event.model;
        break;
      case "context.compacted":
        engine.usage = engine.input = undefined;
        break;
      case "turn.started": {
        const id = event.turnId ?? event.eventId;
        if (this.started.has(id)) break;
        this.rememberStarted(id);
        this.turns.set(id, { id: event.turnId ?? null, engine: engineId, provider: event.provider, start: at, last: at, live, steps: [{ start: at }],
          tools: new Map(), toolWindows: [], approvals: new Map(), approvalWindows: [], outputWeight: 0 });
        break;
      }
      case "thread.token-usage.updated":
        this.recordUsage(event, engine, key ?? event.eventId, at);
        break;
      case "turn.completed":
        if (event.usage && key && event.provider !== "codex") {
          const fallback = countFrame(event.usage);
          this.updateUsage(event.provider, key, at, (usage) => { usage.fallback = fallback; });
        }
        this.endTurn(key, turn, at);
        break;
      case "runtime.error":
        if (event.terminal) this.endTurn(key, turn, at);
        break;
      case "session.exited":
      case "cap.exhausted":
        this.endTurn(key, turn, at);
        break;
      case "item.started": {
        if (!turn || event.itemType !== "tool" || !event.itemId || turn.tools.has(event.itemId)) break;
        const step = responseStep(turn, at);
        if (step) step.end = at;
        turn.tools.set(event.itemId, at);
        break;
      }
      case "item.completed":
        if (!turn) break;
        if (event.itemType === "tool" && event.itemId) {
          const start = turn.tools.get(event.itemId);
          if (start === undefined) break;
          turn.toolWindows.push([start, at]);
          turn.tools.delete(event.itemId);
          if (!turn.tools.size) turn.toolsEndedAt = at;
        } else if (event.itemType === "assistant_text" && record.outputWeight) {
          const step = responseStep(turn, at);
          if (step) {
            step.outputAt = at;
            if (!step.streamed) turn.outputWeight += record.outputWeight;
          }
        }
        break;
      case "content.delta": {
        if (!turn || !record.outputWeight) break;
        if (turn.tools.size > 0) {
          closeImplicitTools(turn, at, 25);
        }
        const step = responseStep(turn, at);
        if (step) {
          step.outputAt = at;
          step.streamed = true;
          step.streamedWeight = (step.streamedWeight ?? 0) + record.outputWeight;
          turn.outputWeight += record.outputWeight;
        }
        break;
      }
      case "request.opened":
        if (turn && event.requestId && !turn.approvals.has(event.requestId)) turn.approvals.set(event.requestId, at);
        break;
      case "request.resolved": {
        if (!turn || !event.requestId) break;
        const start = turn.approvals.get(event.requestId);
        if (start === undefined) break;
        turn.approvalWindows.push([start, at]);
        turn.approvals.delete(event.requestId);
        break;
      }
    }
  }

  private endTurn(key: string | undefined, turn: Turn | undefined, at: number): void {
    if (key === undefined || !turn) return;
    addTiming(this.finished, turnTiming(turn, at, false));
    this.turns.delete(key);
    this.codexOutput.delete(key);
    if (this.usages.size > MAX_STORED_USAGES) {
      for (const oldKey of this.usages.keys()) {
        if (!this.turns.has(oldKey)) {
          this.usages.delete(oldKey);
          if (this.usages.size <= MAX_STORED_USAGES) break;
        }
      }
    }
  }

  private computeScopedTokens(
    target: SessionStatsTarget,
    baseline?: StatsBaseline,
    cursor?: Cursor,
  ): { tokens: SessionTokenStats; lifetime: SessionTokenTotals } {
    const lifetime = tokenTotals(this.billed);
    const freshStartAt = target.freshStartAt;
    const baselineFileReplaced = Boolean(
      baseline
      && baseline.dev !== undefined
      && baseline.ino !== undefined
      && cursor !== undefined
      && (baseline.dev !== cursor.dev || baseline.ino !== cursor.ino),
    );
    const eligible = this.recentTurns.filter((turn) => {
      if (baseline) {
        if (baselineFileReplaced) {
          if (turn.updatedAt <= baseline.resetAt) return false;
        } else if (turn.seq <= baseline.lastTurnSeqAtReset) {
          return false;
        }
      }
      if (freshStartAt !== undefined && turn.updatedAt <= freshStartAt) return false;
      return true;
    });
    const windowRecords = eligible.slice(-RECENT_CACHE_WINDOW_TURNS);
    const windowCounts = zeroCounts();
    for (const rec of windowRecords) addCounts(windowCounts, rec.counts);

    let reason: SessionStatsScopeReason = "rolling";
    if (eligible.length <= RECENT_CACHE_WINDOW_TURNS) {
      const hasReset = baseline !== undefined;
      const hasFresh = freshStartAt !== undefined;
      if (hasReset && (!hasFresh || baseline.resetAt >= freshStartAt)) {
        reason = "reset";
      } else if (hasFresh) {
        reason = "topic";
      }
    }

    return {
      lifetime,
      tokens: {
        ...tokenTotals(windowCounts),
        scope: {
          reason,
          windowTurns: RECENT_CACHE_WINDOW_TURNS,
          includedTurns: windowRecords.length,
          resetAt: baseline?.resetAt ?? null,
          freshStartAt: freshStartAt ?? null,
        },
        lifetime,
      },
    };
  }

  snapshot(
    threadId: string,
    target: SessionStatsTarget,
    now: number,
    baseline?: StatsBaseline,
    cursor?: Cursor,
  ): SessionStatsSnapshot {
    const timing = { ...this.finished };
    let active: Turn | undefined;
    let liveOutput = 0;
    for (const [key, turn] of this.turns) {
      const running = turn.live && target.busy !== false;
      addTiming(timing, turnTiming(turn, running ? Math.max(now, turn.last) : turn.last, running));
      if (!running) continue;
      if (!active || turn.start >= active.start) active = turn;
      if (!this.codexOutput.get(key) && !this.usages.get(key)?.counts(turn.provider)?.output) liveOutput += Math.ceil(turn.outputWeight);
    }
    const activeStep = active && currentStep(active);
    const { tokens, lifetime } = this.computeScopedTokens(target, baseline, cursor);
    // Require >= 200ms of actual generation window; never fall back to total model duration (which includes prefill),
    // and never flip algorithms on a hardcoded 250 tok/s speed ceiling.
    const useGenWindow = timing.generationDurationMs >= 200;
    const rawOutput = lifetime.outputTokens + liveOutput;
    const hasSilentSteps = timing.steps > timing.streamedSteps;
    const output = useGenWindow && hasSilentSteps && timing.streamedWeight >= 10 && rawOutput > timing.streamedWeight * 4
      ? Math.ceil(timing.streamedWeight)
      : rawOutput;
    const engine = target.instanceId
      ? this.engines.get(target.instanceId) ?? this.engines.get(target.provider ?? "")
      : this.engines.get(this.lastEngine ?? "");
    const model = engine?.model ?? target.model ?? null;

    return {
      threadId, botId: target.botId, groupId: target.groupId, model,
      busy: Boolean(active), activeTurnId: active?.id ?? null,
      activeStepStartedAt: activeStep?.start ?? null, activeFirstTokenAt: activeStep?.first ?? null,
      updatedAt: now,
      timing: {
        turns: this.turnsCount, steps: timing.steps, modelDurationMs: timing.modelDurationMs,
        toolDurationMs: timing.toolDurationMs, generationDurationMs: timing.generationDurationMs,
        avgTtftMs: timing.ttftSamples ? timing.ttftTotal / timing.ttftSamples : null,
        lastTtftMs: timing.lastTtftMs, ttftSamples: timing.ttftSamples,
        outputTps: useGenWindow && output > 0 ? Math.round(output * 10_000 / timing.generationDurationMs) / 10 : null,
      },
      tokens,
      context: contextStats(target, model, engine),
    };
  }
}

function tokenTotals({ input, output, cachedInput, reasoning }: Counts): SessionTokenTotals {
  const cached = Math.min(input, cachedInput);
  return {
    totalTokens: input + output, totalInputTokens: input, uncachedInputTokens: input - cached,
    cachedReadTokens: cached, outputTokens: output, reasoningTokens: reasoning,
    cacheHitPercent: input > 0 ? Math.round(cached / input * 100) : null,
  };
}

function contextStats(target: SessionStatsTarget, model: string | null, engine?: EngineContext): SessionContextBreakdown {
  const prompt = target.prompt ?? {};
  let systemPromptTokens = 2800
    + estimateTextTokens(prompt.soul ?? "") + estimateTextTokens(prompt.memory ?? "")
    + (prompt.coordination ? 550 : 0) + (prompt.browser ? 300 : 0) + (prompt.desktop ? 350 : 0);
  let toolDefinitionTokens = (prompt.files ? 2200 : 0) + (prompt.coordination ? 2400 : 0)
    + (prompt.browser ? 2200 : 0) + (prompt.desktop ? 2600 : 0) + (prompt.dataOrEmail ? 1200 : 0)
    + (prompt.customMcpCount ?? 0) * 900;
  const reading = target.rewound ? undefined : [engine?.usage, engine?.input].find(candidate =>
    candidate && (target.freshStartAt === undefined || candidate.at > target.freshStartAt));
  let messageTokens = (target.messages?.() ?? []).reduce((total, message) => {
    if (reading && (!message.pendingInput || message.at <= reading.at)) return total;
    return total + estimateMessageTokensCached(message);
  }, 0);
  const baseline = systemPromptTokens + toolDefinitionTokens;
  const usedTokens = (reading?.value ?? baseline) + messageTokens;
  if (reading && reading.value < baseline) {
    systemPromptTokens = Math.round(reading.value * systemPromptTokens / baseline);
    toolDefinitionTokens = reading.value - systemPromptTokens;
  }
  messageTokens = usedTokens - systemPromptTokens - toolDefinitionTokens;
  const windowTokens = contextWindowFor(model ?? undefined, target.catalog, engine?.window);
  return {
    usedTokens, windowTokens, usedPercent: Math.min(100, Math.round(usedTokens / windowTokens * 100)),
    systemPromptTokens, toolDefinitionTokens, messageTokens, exactWindowUsage: reading !== undefined,
  };
}

function eventForStats(event: RuntimeEvent): StatsEvent | undefined {
  const at = Date.parse(event.createdAt);
  if (!Number.isFinite(at) || event.synthetic) return undefined;
  const { eventId, threadId, turnId, provider, providerInstanceId, createdAt, itemId, requestId, type } = event;
  const base = { eventId, threadId, turnId, provider, providerInstanceId, createdAt, itemId, requestId };
  switch (type) {
    case "content.delta":
      return { at, event: { ...base, type, streamKind: event.streamKind, delta: "" }, outputWeight: textTokenWeight(event.delta) };
    case "item.started":
      return event.itemType === "tool" ? { at, event: { ...base, type, itemType: "tool" } } : undefined;
    case "item.completed":
      if (event.itemType === "tool") return { at, event: { ...base, type, itemType: "tool", ok: event.ok } };
      if (event.itemType === "assistant_text") return { at, event: { ...base, type, itemType: "assistant_text", text: "" }, outputWeight: textTokenWeight(event.text) };
      return undefined;
    case "request.opened":
      return { at, event: { ...base, type, requestType: event.requestType, tool: "", summary: "" } };
    case "runtime.error":
      return event.terminal ? { at, event: { ...base, type, message: "", terminal: true } } : undefined;
    case "request.resolved":
    case "session.started":
    case "session.exited":
    case "turn.started":
    case "turn.completed":
    case "cap.exhausted":
    case "context.compacted":
    case "thread.token-usage.updated":
      return { at, event: { ...event, raw: undefined } };
    default:
      return undefined;
  }
}

type Cursor = { dev: number; ino: number; size: number; mtimeMs: number; offset: number };
type Entry = {
  state: SessionState;
  pending: Map<string, StatsEvent>;
  cursor?: Cursor;
  baseline?: StatsBaseline;
  baselineStamp?: { mtimeMs: number; size: number };
  loading?: Promise<void>;
  ready: boolean;
  persistedWhileLoading: Set<string>;
  lastBroadcast?: number;
  lastCheckpointOffset?: number;
  timer?: ReturnType<typeof setTimeout>;
};

interface EngineOptions {
  dataDir: string;
  target?: (threadId: string) => SessionStatsTarget | null;
  broadcast?: (threadId: string, stats: SessionStatsSnapshot) => void;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export class SessionStatsEngine {
  private readonly entries = new Map<string, Entry>();
  private readonly options: EngineOptions;

  constructor(options: EngineOptions) {
    this.options = options;
  }

  emptySnapshot(threadId: string, target: SessionStatsTarget): SessionStatsSnapshot {
    return new SessionState().snapshot(threadId, target, this.now());
  }

  async snapshot(threadId: string, target: () => SessionStatsTarget): Promise<SessionStatsSnapshot> {
    const entry = this.entry(threadId);
    await this.refresh(threadId, entry);
    return entry.state.snapshot(threadId, target(), this.now(), entry.baseline, entry.cursor);
  }

  async resetBaseline(threadId: string, target: () => SessionStatsTarget): Promise<SessionStatsSnapshot> {
    const entry = this.entry(threadId);
    await this.refresh(threadId, entry);
    const resetAt = this.now();
    const baseline: StatsBaseline = {
      version: 1,
      resetAt,
      lastTurnSeqAtReset: entry.state.currentTurnSeq,
      billedAtReset: entry.state.billedSnapshot(),
      ...(entry.cursor ? { dev: entry.cursor.dev, ino: entry.cursor.ino, offset: entry.cursor.offset } : {}),
    };
    const path = this.baselinePath(threadId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, JSON.stringify(baseline), { mode: 0o600 });
    entry.baseline = baseline;
    try {
      const st = await statFile(path);
      entry.baselineStamp = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      entry.baselineStamp = undefined;
    }
    const snapshot = entry.state.snapshot(threadId, target(), resetAt, entry.baseline, entry.cursor);
    entry.lastBroadcast = resetAt;
    this.options.broadcast?.(threadId, snapshot);
    return snapshot;
  }

  async publish(threadId: string): Promise<void> {
    const target = this.options.target?.(threadId);
    if (!target || !this.options.broadcast) return;
    const stats = await this.snapshot(threadId, () => this.options.target?.(threadId) ?? target);
    if (this.options.target?.(threadId)) this.options.broadcast(threadId, stats);
  }

  observe(event: RuntimeEvent): void {
    const record = eventForStats(event);
    if (!record) return;
    const entry = this.entry(event.threadId);
    if (entry.pending.has(event.eventId) || entry.state.seen.has(event.eventId)) return;
    if (entry.ready && record.event.type === "content.delta") {
      // Streaming deltas do not need to remain in pending once applied to ready state.
      this.applyLive(event.threadId, entry, record);
      return;
    }
    entry.pending.set(event.eventId, record);
    if (entry.pending.size > MAX_PENDING_EVENTS) {
      const oldest = entry.pending.keys().next().value;
      if (oldest !== undefined) entry.pending.delete(oldest);
    }
    if (entry.ready) this.applyLive(event.threadId, entry, record);
    else if (!entry.loading) this.reconcile(event.threadId, entry);
  }

  private applyLive(threadId: string, entry: Entry, record: StatsEvent): void {
    entry.state.apply(record, true);
    if (record.event.type === "content.delta") {
      entry.pending.delete(record.event.eventId);
    }
    const type = record.event.type;
    this.schedule(threadId, entry, type === "thread.token-usage.updated" || type === "turn.completed");
  }

  private reconcile(threadId: string, entry: Entry): void {
    void this.refresh(threadId, entry).catch((error: unknown) => this.options.onError?.(error));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private entry(threadId: string): Entry {
    if (!/^[\w-]+$/.test(threadId)) throw new Error("invalid thread id");
    const entry = this.entries.get(threadId) ?? { state: new SessionState(), pending: new Map(), ready: false, persistedWhileLoading: new Set() };
    this.entries.delete(threadId);
    this.entries.set(threadId, entry);
    if (this.entries.size > MAX_CACHED_THREADS) {
      for (const [id, old] of this.entries) {
        if (id === threadId || old.loading || old.timer || old.state.hasLiveTurn) continue;
        this.entries.delete(id);
        if (this.entries.size <= MAX_CACHED_THREADS) break;
      }
    }
    return entry;
  }

  private schedule(threadId: string, entry: Entry, immediate: boolean): void {
    if (!this.options.broadcast || !this.options.target) return;
    const remaining = BROADCAST_INTERVAL_MS - (this.now() - (entry.lastBroadcast ?? -Infinity));
    if (immediate || remaining <= 0) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      this.broadcast(threadId, entry);
    } else if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        this.broadcast(threadId, entry);
      }, remaining);
      entry.timer.unref();
    }
  }

  private broadcast(threadId: string, entry: Entry): void {
    try {
      const target = this.options.target?.(threadId);
      if (!target) return;
      const now = this.now();
      entry.lastBroadcast = now;
      this.options.broadcast?.(threadId, entry.state.snapshot(threadId, target, now, entry.baseline, entry.cursor));
      this.reconcile(threadId, entry);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private refresh(threadId: string, entry: Entry): Promise<void> {
    return entry.loading ??= this.readLog(threadId, entry).finally(() => {
      const ready = entry.ready;
      entry.ready = true;
      for (const [id, record] of entry.pending) {
        if (ready) entry.state.apply(record, true);
        else this.applyLive(threadId, entry, record);
        if (entry.persistedWhileLoading.has(id)) entry.pending.delete(id);
      }
      entry.persistedWhileLoading.clear();
      entry.loading = undefined;
    });
  }

  private baselinePath(threadId: string): string {
    return join(this.options.dataDir, "events", `${threadId}.stats-baseline.json`);
  }

  private async syncBaseline(threadId: string, entry: Entry): Promise<void> {
    const path = this.baselinePath(threadId);
    let st;
    try {
      st = await statFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        entry.baseline = undefined;
        entry.baselineStamp = undefined;
      }
      return;
    }
    if (!st.isFile()) return;
    if (entry.baselineStamp && entry.baselineStamp.mtimeMs === st.mtimeMs && entry.baselineStamp.size === st.size) {
      return;
    }
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as Partial<StatsBaseline>;
      if (
        raw
        && raw.version === 1
        && typeof raw.resetAt === "number"
        && Number.isFinite(raw.resetAt)
        && typeof raw.lastTurnSeqAtReset === "number"
        && Number.isFinite(raw.lastTurnSeqAtReset)
      ) {
        entry.baseline = {
          version: 1,
          resetAt: raw.resetAt,
          lastTurnSeqAtReset: Math.max(0, Math.floor(raw.lastTurnSeqAtReset)),
          billedAtReset: { ...zeroCounts(), ...raw.billedAtReset },
          ...(typeof raw.dev === "number" ? { dev: raw.dev } : {}),
          ...(typeof raw.ino === "number" ? { ino: raw.ino } : {}),
          ...(typeof raw.offset === "number" ? { offset: raw.offset } : {}),
        };
        entry.baselineStamp = { mtimeMs: st.mtimeMs, size: st.size };
      }
    } catch {
      // Ignore malformed baseline file without disturbing raw event logs.
    }
  }

  private async readLog(threadId: string, entry: Entry): Promise<void> {
    await this.syncBaseline(threadId, entry);
    const path = join(this.options.dataDir, "events", `${threadId}.ndjson`);
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!file) {
      if (entry.cursor) {
        entry.state = new SessionState();
        entry.cursor = undefined;
      }
      return;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return;
      const { dev, ino, size, mtimeMs } = stat;
      const previous = entry.cursor;
      const sameFile = previous?.dev === dev && previous.ino === ino;
      if (sameFile && previous.size === size && previous.mtimeMs === mtimeMs) return;
      const append = sameFile && size > previous.size;
      const checkpointPath = join(this.options.dataDir, "events", `${threadId}.stats-checkpoint.json`);
      let state = append ? entry.state : new SessionState();
      let offset = append ? previous.offset : 0;
      if (!append && size >= CHECKPOINT_MIN_BYTES) {
        try {
          const rawCp = JSON.parse(await readFile(checkpointPath, "utf8")) as Partial<StatsCheckpoint>;
          if (
            rawCp
            && rawCp.version === 2
            && Array.isArray(rawCp.recentTurns)
            && rawCp.dev === dev
            && rawCp.ino === ino
            && typeof rawCp.offset === "number"
            && rawCp.offset > 0
            && rawCp.offset <= size
          ) {
            state = SessionState.fromCheckpoint(rawCp as StatsCheckpoint);
            offset = rawCp.offset;
            entry.lastCheckpointOffset = rawCp.offset;
          }
        } catch {
          // Ignore absent or unreadable checkpoint and replay from byte 0.
        }
      }
      let complete = offset;
      let fragments: Buffer[] = [];
      while (offset < size) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, size - offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) return;
        const data = chunk.subarray(0, bytesRead);
        let start = 0;
        for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
          const tail = data.subarray(start, end);
          const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
          fragments = [];
          start = end + 1;
          complete = offset + start;
          const record = parseLine(threadId, line);
          if (!record) continue;
          const id = record.event.eventId;
          const pending = entry.pending.get(id);
          if (pending && !entry.ready) {
            entry.persistedWhileLoading.add(id);
          } else {
            state.apply(pending ?? record, Boolean(pending));
            if (pending) entry.pending.delete(id);
          }
        }
        if (start < data.length) fragments.push(data.subarray(start));
        offset += bytesRead;
      }
      if (!append) state.restoreLiveTurns(entry.state);
      entry.state = state;
      entry.cursor = { dev, ino, size, mtimeMs, offset: complete };
      if (
        complete >= CHECKPOINT_MIN_BYTES
        && (!entry.lastCheckpointOffset || complete - entry.lastCheckpointOffset >= CHECKPOINT_MIN_BYTES)
      ) {
        const cp = state.toCheckpoint(dev, ino, complete);
        if (cp) {
          try {
            writeFileAtomic(checkpointPath, JSON.stringify(cp), { mode: 0o600 });
            entry.lastCheckpointOffset = complete;
          } catch {
            // Best-effort cache checkpoint; ignore write errors on read-only paths.
          }
        }
      }
    } finally {
      await file.close();
    }
  }
}

function parseLine(threadId: string, line: Buffer): StatsEvent | undefined {
  try {
    const event: unknown = JSON.parse(line.toString("utf8"));
    if (isRuntimeEvent(event) && event.threadId === threadId) return eventForStats(event);
  } catch {
    // A damaged log record cannot invalidate the surrounding events.
  }
}
