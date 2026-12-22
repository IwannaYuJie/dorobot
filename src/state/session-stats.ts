import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { SessionStatsSnapshot, SessionTokenTotals } from "../../shared/session-stats";
import { t } from "@/lib/i18n";
import { api } from "./api";

const MAX_THREADS = 200;
const TICK_INTERVAL_MS = 250;
const TURN_END_REFRESH_DELAY_MS = 180;
const DEFAULT_WINDOW_TOKENS = 128_000;
const DEFAULT_RECENT_WINDOW_TURNS = 20;

interface LiveTurnTracker {
  turnId: string | null;
  busy: boolean;
  turnStartedAt: number;
  endedAt: number | null;
  stepStartedAt: number | null;
  firstTokenAt: number | null;
  localSteps: number;
  baseTurnsAtStart: number;
  baseStepsAtStart: number;
  baseModelDurationMsAtStart: number;
  baseToolDurationMsAtStart: number;
  baseOutputTokensAtStart: number;
  baseLifetimeOutputTokensAtStart: number;
  baseGenMsAtStart: number;
  baseTtftSumAtStart: number;
  baseTtftSamplesAtStart: number;
  openTools: Map<string, number>;
  activeToolIntervalStart: number | null;
  localToolDurationMs: number;
  lastToolBatchEndedAt: number | null;
  awaitingNextStepAfterTools: boolean;
  approvalWaitStartAt: number | null;
  localApprovalWaitMs: number;
  stepApprovalWaitMs: number;
  localTtftSamples: number[];
  latestLocalTtftMs: number | null;
  streamedChars: number;
  streamedTokensEst: number;
  activeOutputStartAt: number | null;
  completedOutputGenMs: number;
  codexBaselineOutput: number | null;
  latestEventOutputTokens: number | null;
  latestContextTokens: number | null;
  latestContextWindow: number | null;
  syncedAt: number | null;
  syncedStreamedTokens: number;
}

const authoritativeByThread = new Map<string, SessionStatsSnapshot>();
const liveTurnByThread = new Map<string, LiveTurnTracker>();
const codexCumulativeOutputByThread = new Map<string, number>();
const viewCache = new Map<string, SessionStatsSnapshot>();
const emptyCache = new Map<string, SessionStatsSnapshot>();
const listenersByThread = new Map<string, Set<() => void>>();
const activeSubscriptions = new Map<string, { botId?: string | null; groupId?: string | null; count: number }>();
const inflightRequests = new Map<string, Promise<SessionStatsSnapshot | null>>();
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

let tickerTimer: ReturnType<typeof setInterval> | null = null;
let nowFn: () => number = () => Date.now();
let serverClockOffsetMs = 0;
let hasServerClockOffset = false;

function serverToLocalMs(serverMs: number): number {
  return hasServerClockOffset ? serverMs + serverClockOffsetMs : serverMs;
}

export function setSessionStatsClockForTest(fn: (() => number) | null): void {
  nowFn = fn ?? (() => Date.now());
}

export function clearSessionStatsStoreForTest(): void {
  authoritativeByThread.clear();
  liveTurnByThread.clear();
  codexCumulativeOutputByThread.clear();
  viewCache.clear();
  emptyCache.clear();
  inflightRequests.clear();
  serverClockOffsetMs = 0;
  hasServerClockOffset = false;
  for (const timer of refreshTimers.values()) clearTimeout(timer);
  refreshTimers.clear();
  stopTickerIfIdle();
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_THREADS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function estimateStreamTokenDelta(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3000 && code <= 0x303f)
      || (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk * 0.7 + other / 3.8;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    return k >= 100 ? `${Math.round(k)}K` : `${Number(k.toFixed(1))}K`;
  }
  const m = tokens / 1_000_000;
  return m >= 100 ? `${Math.round(m)}M` : `${Number(m.toFixed(1))}M`;
}

export function formatTps(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps <= 0) return "-- tok/s";
  if (tps >= 100) return `${Math.round(tps)} tok/s`;
  return `${Number(tps.toFixed(1))} tok/s`;
}

export function formatDurationMs(
  ms: number | null | undefined,
  translate: (key: "sessionStats.duration.seconds" | "sessionStats.duration.minutesSeconds" | "sessionStats.duration.hoursMinutes", params: Record<string, string>) => string = (key, params) => t(key, params),
): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "--";
  if (ms === 0) return translate("sessionStats.duration.seconds", { s: "0" });
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    const rounded = ms < 100 ? 0.1 : Math.round(totalSec * 10) / 10;
    if (rounded >= 60) {
      return translate("sessionStats.duration.minutesSeconds", { m: "1", s: "0" });
    }
    return translate("sessionStats.duration.seconds", { s: String(Number(rounded.toFixed(1))) });
  }
  if (totalSec < 3600) {
    let m = Math.floor(totalSec / 60);
    let s = Math.round(totalSec % 60);
    if (s === 60) {
      m += 1;
      s = 0;
    }
    if (m < 60) {
      return translate("sessionStats.duration.minutesSeconds", { m: String(m), s: String(s) });
    }
  }
  const totalMinutes = Math.round(totalSec / 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return translate("sessionStats.duration.hoursMinutes", { h: String(h), m: String(m) });
}

export function createEmptySessionStats(params: {
  threadId: string;
  botId?: string | null;
  groupId?: string | null;
  model?: string | null;
  busy?: boolean;
}): SessionStatsSnapshot {
  return {
    threadId: params.threadId,
    botId: params.botId ?? null,
    groupId: params.groupId ?? null,
    model: params.model ?? null,
    busy: Boolean(params.busy),
    activeTurnId: null,
    activeStepStartedAt: null,
    activeFirstTokenAt: null,
    updatedAt: 0,
    timing: {
      turns: 0,
      steps: 0,
      modelDurationMs: 0,
      toolDurationMs: 0,
      generationDurationMs: 0,
      avgTtftMs: null,
      lastTtftMs: null,
      ttftSamples: 0,
      outputTps: null,
    },
    tokens: {
      totalTokens: 0,
      totalInputTokens: 0,
      uncachedInputTokens: 0,
      cachedReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheHitPercent: null,
    },
    context: {
      usedTokens: 0,
      windowTokens: DEFAULT_WINDOW_TOKENS,
      usedPercent: 0,
      systemPromptTokens: 0,
      toolDefinitionTokens: 0,
      messageTokens: 0,
      exactWindowUsage: false,
    },
  };
}

function buildStatsView(
  threadId: string,
  now: number,
  hints?: { botId?: string | null; groupId?: string | null; model?: string | null; busy?: boolean },
): SessionStatsSnapshot {
  const auth = authoritativeByThread.get(threadId);
  const tracker = liveTurnByThread.get(threadId);
  const base = auth ?? createEmptySessionStats({
    threadId,
    botId: hints?.botId,
    groupId: hints?.groupId,
    model: hints?.model,
    busy: hints?.busy,
  });

  if (!tracker) {
    if (!auth) {
      return {
        ...base,
        botId: hints?.botId ?? base.botId,
        groupId: hints?.groupId ?? base.groupId,
        model: hints?.model ?? base.model,
        busy: Boolean(hints?.busy),
      };
    }
    const effectiveBusy = auth.busy && hints?.busy !== false;
    const authUpdatedLocal = serverToLocalMs(auth.updatedAt);
    if (effectiveBusy && auth.updatedAt > 0 && now > authUpdatedLocal) {
      const elapsedSinceSync = now - authUpdatedLocal;
      const modelDurationMs = auth.timing.modelDurationMs + elapsedSinceSync;
      return {
        ...auth,
        busy: true,
        model: hints?.model ?? auth.model,
        timing: {
          ...auth.timing,
          modelDurationMs,
        },
      };
    }
    if (effectiveBusy !== auth.busy || (hints?.model && !auth.model)) {
      return { ...auth, busy: effectiveBusy, model: hints?.model ?? auth.model };
    }
    return auth;
  }

  const endNow = tracker.busy ? now : (tracker.endedAt ?? now);
  const authIncludesThisTurn = Boolean(
    auth
    && serverToLocalMs(auth.updatedAt) >= tracker.turnStartedAt
    && (!tracker.turnId || !auth.activeTurnId || auth.activeTurnId === tracker.turnId),
  );

  // Turns & steps
  const turns = authIncludesThisTurn
    ? Math.max(auth!.timing.turns, tracker.baseTurnsAtStart + 1)
    : tracker.baseTurnsAtStart + 1;
  const steps = authIncludesThisTurn
    ? Math.max(auth!.timing.steps, tracker.baseStepsAtStart + tracker.localSteps)
    : tracker.baseStepsAtStart + tracker.localSteps;

  // Tool & approval durations for this live turn
  const activeToolMs = tracker.activeToolIntervalStart !== null
    ? Math.max(0, endNow - tracker.activeToolIntervalStart)
    : 0;
  const turnToolMs = tracker.localToolDurationMs + activeToolMs;
  const activeApprovalMs = tracker.approvalWaitStartAt !== null
    ? Math.max(0, endNow - tracker.approvalWaitStartAt)
    : 0;
  const turnApprovalMs = tracker.localApprovalWaitMs + activeApprovalMs;

  const turnWallMs = Math.max(0, endNow - tracker.turnStartedAt);
  const turnModelMs = Math.max(0, turnWallMs - turnToolMs - turnApprovalMs);

  const localModelTotal = tracker.baseModelDurationMsAtStart + turnModelMs;
  const modelDurationMs = authIncludesThisTurn
    ? Math.max(auth!.timing.modelDurationMs, localModelTotal)
    : localModelTotal;

  const localToolTotal = tracker.baseToolDurationMsAtStart + turnToolMs;
  const toolDurationMs = authIncludesThisTurn
    ? Math.max(auth!.timing.toolDurationMs, localToolTotal)
    : localToolTotal;

  // TTFT aggregation
  let avgTtftMs = base.timing.avgTtftMs;
  let lastTtftMs = base.timing.lastTtftMs;
  let ttftSamples = base.timing.ttftSamples;
  const localTtftSum = tracker.localTtftSamples.reduce((acc, v) => acc + v, 0);
  const localTotalSamples = tracker.baseTtftSamplesAtStart + tracker.localTtftSamples.length;
  if (authIncludesThisTurn && auth!.timing.ttftSamples >= localTotalSamples) {
    avgTtftMs = auth!.timing.avgTtftMs;
    lastTtftMs = auth!.timing.lastTtftMs;
    ttftSamples = auth!.timing.ttftSamples;
  } else if (localTotalSamples > 0 && tracker.localTtftSamples.length > 0) {
    ttftSamples = localTotalSamples;
    avgTtftMs = (tracker.baseTtftSumAtStart + localTtftSum) / localTotalSamples;
    lastTtftMs = tracker.latestLocalTtftMs ?? base.timing.lastTtftMs;
  }

  // Streaming generation duration & tokens
  const activeStepGenMs = (tracker.activeOutputStartAt !== null && tracker.activeToolIntervalStart === null && tracker.approvalWaitStartAt === null)
    ? Math.max(0, endNow - tracker.activeOutputStartAt)
    : 0;
  const turnGenMs = tracker.completedOutputGenMs + activeStepGenMs;
  const generationDurationMs = authIncludesThisTurn
    ? Math.max(auth!.timing.generationDurationMs, tracker.baseGenMsAtStart + turnGenMs)
    : tracker.baseGenMsAtStart + turnGenMs;

  // Never add runtime event input/cached/reasoning on top of authoritative server snapshots.
  const totalInputTokens = base.tokens.totalInputTokens;
  const cachedReadTokens = base.tokens.cachedReadTokens;
  const uncachedInputTokens = base.tokens.uncachedInputTokens;
  const reasoningTokens = base.tokens.reasoningTokens;
  const cacheHitPercent = base.tokens.cacheHitPercent;

  // Use authoritative output tokens when this turn is already reflected on the server;
  // only fall back to event/streamed estimates when authoritative output is not yet present.
  const estDeltaTokens = Math.round(tracker.streamedTokensEst);
  const authLifetimeOutput = auth?.tokens.lifetime?.outputTokens ?? auth?.tokens.outputTokens ?? 0;
  const authDeltaOutput = authIncludesThisTurn
    ? Math.max(0, authLifetimeOutput - tracker.baseLifetimeOutputTokensAtStart)
    : 0;
  const eventOutput = tracker.latestEventOutputTokens ?? 0;
  const turnOutputTokens = authDeltaOutput > 0
    ? authDeltaOutput
    : Math.max(eventOutput, estDeltaTokens);
  const outputTokens = authIncludesThisTurn && authDeltaOutput > 0
    ? auth!.tokens.outputTokens
    : tracker.baseOutputTokensAtStart + turnOutputTokens;
  const lifetimeOutputTokens = tracker.baseLifetimeOutputTokensAtStart + turnOutputTokens;
  const totalTokens = totalInputTokens + outputTokens;

  // Compute live TPS smoothly without initial 1ms spike using lifetime output aligned with generationDurationMs
  let outputTps = base.timing.outputTps;
  if (turnOutputTokens > 0 && turnGenMs >= 200) {
    const effectiveOutput = authIncludesThisTurn && auth!.timing.outputTps !== null && auth!.timing.generationDurationMs >= 200 && estDeltaTokens <= authDeltaOutput
      ? auth!.timing.outputTps
      : Math.round((lifetimeOutputTokens / (Math.max(generationDurationMs, 200) / 1000)) * 10) / 10;
    outputTps = effectiveOutput;
  } else if (lifetimeOutputTokens > 0 && generationDurationMs >= 200) {
    outputTps = Math.round((lifetimeOutputTokens / (generationDurationMs / 1000)) * 10) / 10;
  }

  // Context breakdown update if runtime event reported newer contextTokens/contextWindow
  let context = base.context;
  const windowTokens = tracker.latestContextWindow && tracker.latestContextWindow > 0
    ? tracker.latestContextWindow
    : base.context.windowTokens;
  if (tracker.latestContextTokens && tracker.latestContextTokens > 0 && tracker.latestContextTokens > base.context.usedTokens) {
    const usedTokens = tracker.latestContextTokens;
    const fixed = base.context.systemPromptTokens + base.context.toolDefinitionTokens;
    const messageTokens = Math.max(0, usedTokens - fixed);
    const usedPercent = windowTokens > 0 ? Math.min(100, Math.max(0, Math.round((usedTokens / windowTokens) * 100))) : 0;
    context = {
      ...base.context,
      usedTokens,
      windowTokens,
      usedPercent,
      messageTokens,
      exactWindowUsage: true,
    };
  } else if (windowTokens !== base.context.windowTokens) {
    const usedPercent = windowTokens > 0 ? Math.min(100, Math.max(0, Math.round((base.context.usedTokens / windowTokens) * 100))) : 0;
    context = {
      ...base.context,
      windowTokens,
      usedPercent,
    };
  }

  return {
    threadId,
    botId: hints?.botId ?? base.botId,
    groupId: hints?.groupId ?? base.groupId,
    model: hints?.model ?? base.model,
    busy: tracker.busy && hints?.busy !== false,
    activeTurnId: tracker.turnId ?? base.activeTurnId,
    activeStepStartedAt: tracker.stepStartedAt ?? base.activeStepStartedAt,
    activeFirstTokenAt: tracker.firstTokenAt ?? base.activeFirstTokenAt,
    updatedAt: Math.max(base.updatedAt, endNow),
    timing: {
      turns,
      steps,
      modelDurationMs: Math.round(modelDurationMs),
      toolDurationMs: Math.round(toolDurationMs),
      generationDurationMs: Math.round(generationDurationMs),
      avgTtftMs: avgTtftMs !== null ? Math.round(avgTtftMs) : null,
      lastTtftMs: lastTtftMs !== null ? Math.round(lastTtftMs) : null,
      ttftSamples,
      outputTps,
    },
    tokens: {
      totalTokens,
      totalInputTokens,
      uncachedInputTokens,
      cachedReadTokens,
      outputTokens,
      reasoningTokens,
      cacheHitPercent,
      ...(base.tokens.scope ? { scope: base.tokens.scope } : {}),
      ...(base.tokens.lifetime ? { lifetime: base.tokens.lifetime } : {}),
    },
    context,
  };
}

function sameSnapshot(a: SessionStatsSnapshot | undefined, b: SessionStatsSnapshot): boolean {
  if (!a) return false;
  return (
    a.threadId === b.threadId
    && a.busy === b.busy
    && a.model === b.model
    && a.timing.turns === b.timing.turns
    && a.timing.steps === b.timing.steps
    && a.timing.modelDurationMs === b.timing.modelDurationMs
    && a.timing.toolDurationMs === b.timing.toolDurationMs
    && a.timing.generationDurationMs === b.timing.generationDurationMs
    && a.timing.avgTtftMs === b.timing.avgTtftMs
    && a.timing.lastTtftMs === b.timing.lastTtftMs
    && a.timing.outputTps === b.timing.outputTps
    && a.tokens.totalTokens === b.tokens.totalTokens
    && a.tokens.uncachedInputTokens === b.tokens.uncachedInputTokens
    && a.tokens.cachedReadTokens === b.tokens.cachedReadTokens
    && a.tokens.outputTokens === b.tokens.outputTokens
    && a.tokens.reasoningTokens === b.tokens.reasoningTokens
    && a.tokens.cacheHitPercent === b.tokens.cacheHitPercent
    && a.tokens.scope?.reason === b.tokens.scope?.reason
    && a.tokens.scope?.includedTurns === b.tokens.scope?.includedTurns
    && a.tokens.scope?.windowTurns === b.tokens.scope?.windowTurns
    && a.tokens.scope?.resetAt === b.tokens.scope?.resetAt
    && a.tokens.scope?.freshStartAt === b.tokens.scope?.freshStartAt
    && a.tokens.lifetime?.totalTokens === b.tokens.lifetime?.totalTokens
    && a.tokens.lifetime?.cacheHitPercent === b.tokens.lifetime?.cacheHitPercent
    && a.context.usedTokens === b.context.usedTokens
    && a.context.windowTokens === b.context.windowTokens
    && a.context.usedPercent === b.context.usedPercent
    && a.context.systemPromptTokens === b.context.systemPromptTokens
    && a.context.toolDefinitionTokens === b.context.toolDefinitionTokens
    && a.context.messageTokens === b.context.messageTokens
  );
}

function notifyThread(threadId: string): void {
  const prev = viewCache.get(threadId);
  const next = buildStatsView(threadId, nowFn());
  if (sameSnapshot(prev, next)) return;
  lruSet(viewCache, threadId, next);
  const set = listenersByThread.get(threadId);
  if (!set) return;
  for (const listener of Array.from(set)) listener();
}

function anySubscribedThreadBusy(): boolean {
  for (const threadId of listenersByThread.keys()) {
    const tracker = liveTurnByThread.get(threadId);
    const auth = authoritativeByThread.get(threadId);
    if (tracker?.busy || auth?.busy) return true;
  }
  return false;
}

function ensureTicker(): void {
  if (tickerTimer !== null) return;
  if (!anySubscribedThreadBusy()) return;
  tickerTimer = setInterval(() => {
    if (!anySubscribedThreadBusy()) {
      stopTickerIfIdle();
      return;
    }
    const now = nowFn();
    for (const threadId of Array.from(listenersByThread.keys())) {
      const tracker = liveTurnByThread.get(threadId);
      const auth = authoritativeByThread.get(threadId);
      if (tracker?.busy || auth?.busy) {
        const prev = viewCache.get(threadId);
        const next = buildStatsView(threadId, now);
        if (!sameSnapshot(prev, next)) {
          lruSet(viewCache, threadId, next);
          const set = listenersByThread.get(threadId);
          if (set) for (const listener of Array.from(set)) listener();
        }
      }
    }
  }, TICK_INTERVAL_MS);
}

function stopTickerIfIdle(): void {
  if (tickerTimer === null) return;
  if (anySubscribedThreadBusy()) return;
  clearInterval(tickerTimer);
  tickerTimer = null;
}

export function applyAuthoritativeSessionStats(stats: SessionStatsSnapshot): void {
  if (!stats?.threadId) return;
  const receivedAt = nowFn();
  if (stats.updatedAt > 0) {
    const sample = receivedAt - stats.updatedAt;
    if (!hasServerClockOffset || Math.abs(sample - serverClockOffsetMs) > 60_000) {
      serverClockOffsetMs = sample;
      hasServerClockOffset = true;
    } else {
      serverClockOffsetMs = Math.round(serverClockOffsetMs * 0.7 + sample * 0.3);
    }
  }
  lruSet(authoritativeByThread, stats.threadId, stats);

  const tracker = liveTurnByThread.get(stats.threadId);
  if (tracker) {
    tracker.syncedAt = stats.updatedAt;
    tracker.syncedStreamedTokens = tracker.streamedTokensEst;
    if (!stats.busy) {
      liveTurnByThread.delete(stats.threadId);
    }
  }
  notifyThread(stats.threadId);
  if (stats.busy) ensureTicker();
  else stopTickerIfIdle();
}

function closeActiveOutputSegment(tracker: LiveTurnTracker, at: number): void {
  if (tracker.activeOutputStartAt !== null) {
    tracker.completedOutputGenMs += Math.max(0, at - tracker.activeOutputStartAt);
    tracker.activeOutputStartAt = null;
  }
}

export function noteSessionStatsRuntimeEvent(event: RuntimeEvent): void {
  const threadId = event.threadId;
  if (!threadId) return;
  const now = nowFn();
  const auth = authoritativeByThread.get(threadId);

  if (event.type === "session.started" && event.rebuilt) {
    codexCumulativeOutputByThread.delete(threadId);
    return;
  }

  if (event.type === "turn.started") {
    const alreadyInAuth = Boolean(auth?.busy && (!event.turnId || auth.activeTurnId === event.turnId) && serverToLocalMs(auth.updatedAt) >= now - 2000);
    const tracker: LiveTurnTracker = {
      turnId: event.turnId ?? null,
      busy: true,
      turnStartedAt: now,
      endedAt: null,
      stepStartedAt: now,
      firstTokenAt: null,
      localSteps: 1,
      baseTurnsAtStart: alreadyInAuth ? Math.max(0, (auth?.timing.turns ?? 1) - 1) : (auth?.timing.turns ?? 0),
      baseStepsAtStart: alreadyInAuth ? Math.max(0, (auth?.timing.steps ?? 1) - 1) : (auth?.timing.steps ?? 0),
      baseModelDurationMsAtStart: auth?.timing.modelDurationMs ?? 0,
      baseToolDurationMsAtStart: auth?.timing.toolDurationMs ?? 0,
      baseOutputTokensAtStart: auth?.tokens.outputTokens ?? 0,
      baseLifetimeOutputTokensAtStart: auth?.tokens.lifetime?.outputTokens ?? auth?.tokens.outputTokens ?? 0,
      baseGenMsAtStart: auth?.timing.generationDurationMs ?? 0,
      baseTtftSumAtStart: (auth?.timing.avgTtftMs ?? 0) * (auth?.timing.ttftSamples ?? 0),
      baseTtftSamplesAtStart: auth?.timing.ttftSamples ?? 0,
      openTools: new Map(),
      activeToolIntervalStart: null,
      localToolDurationMs: 0,
      lastToolBatchEndedAt: null,
      awaitingNextStepAfterTools: false,
      approvalWaitStartAt: null,
      localApprovalWaitMs: 0,
      stepApprovalWaitMs: 0,
      localTtftSamples: [],
      latestLocalTtftMs: null,
      streamedChars: 0,
      streamedTokensEst: 0,
      activeOutputStartAt: null,
      completedOutputGenMs: 0,
      codexBaselineOutput: codexCumulativeOutputByThread.get(threadId) ?? null,
      latestEventOutputTokens: null,
      latestContextTokens: null,
      latestContextWindow: null,
      syncedAt: null,
      syncedStreamedTokens: 0,
    };
    lruSet(liveTurnByThread, threadId, tracker);
    notifyThread(threadId);
    ensureTicker();
    return;
  }

  let tracker = liveTurnByThread.get(threadId);
  if (!tracker) {
    // Once we have an authoritative idle snapshot, late non-turn.started events must not spawn a phantom busy tracker.
    if (auth && !auth.busy) return;
    if (
      event.type !== "content.delta"
      && event.type !== "item.started"
      && event.type !== "thread.token-usage.updated"
    ) {
      return;
    }
    const authStepStart = auth?.activeStepStartedAt ? serverToLocalMs(auth.activeStepStartedAt) : now;
    const authFirstToken = auth?.activeFirstTokenAt ? serverToLocalMs(auth.activeFirstTokenAt) : null;
    tracker = {
      turnId: event.turnId ?? auth?.activeTurnId ?? null,
      busy: true,
      turnStartedAt: authStepStart,
      endedAt: null,
      stepStartedAt: authStepStart,
      firstTokenAt: authFirstToken,
      localSteps: 1,
      baseTurnsAtStart: auth?.busy ? Math.max(0, (auth.timing.turns || 1) - 1) : (auth?.timing.turns ?? 0),
      baseStepsAtStart: auth?.busy ? Math.max(0, (auth.timing.steps || 1) - 1) : (auth?.timing.steps ?? 0),
      baseModelDurationMsAtStart: auth?.timing.modelDurationMs ?? 0,
      baseToolDurationMsAtStart: auth?.timing.toolDurationMs ?? 0,
      baseOutputTokensAtStart: auth?.tokens.outputTokens ?? 0,
      baseLifetimeOutputTokensAtStart: auth?.tokens.lifetime?.outputTokens ?? auth?.tokens.outputTokens ?? 0,
      baseGenMsAtStart: auth?.timing.generationDurationMs ?? 0,
      baseTtftSumAtStart: (auth?.timing.avgTtftMs ?? 0) * (auth?.timing.ttftSamples ?? 0),
      baseTtftSamplesAtStart: auth?.timing.ttftSamples ?? 0,
      openTools: new Map(),
      activeToolIntervalStart: null,
      localToolDurationMs: 0,
      lastToolBatchEndedAt: null,
      awaitingNextStepAfterTools: false,
      approvalWaitStartAt: null,
      localApprovalWaitMs: 0,
      stepApprovalWaitMs: 0,
      localTtftSamples: [],
      latestLocalTtftMs: null,
      streamedChars: 0,
      streamedTokensEst: 0,
      activeOutputStartAt: null,
      completedOutputGenMs: 0,
      codexBaselineOutput: codexCumulativeOutputByThread.get(threadId) ?? null,
      latestEventOutputTokens: null,
      latestContextTokens: null,
      latestContextWindow: null,
      syncedAt: null,
      syncedStreamedTokens: 0,
    };
    lruSet(liveTurnByThread, threadId, tracker);
  }

  switch (event.type) {
    case "item.started": {
      if (event.itemType === "tool") {
        closeActiveOutputSegment(tracker, now);
        if (tracker.awaitingNextStepAfterTools) {
          tracker.localSteps += 1;
          tracker.stepStartedAt = tracker.lastToolBatchEndedAt ?? now;
          tracker.firstTokenAt = now;
          tracker.stepApprovalWaitMs = 0;
          tracker.awaitingNextStepAfterTools = false;
          const ttft = Math.max(0, now - tracker.stepStartedAt);
          tracker.localTtftSamples.push(ttft);
          tracker.latestLocalTtftMs = ttft;
        } else if (tracker.firstTokenAt === null && tracker.stepStartedAt !== null) {
          tracker.firstTokenAt = now;
          const ttft = Math.max(0, now - tracker.stepStartedAt - tracker.stepApprovalWaitMs);
          tracker.localTtftSamples.push(ttft);
          tracker.latestLocalTtftMs = ttft;
        }
        const key = event.itemId || `tool:${tracker.openTools.size}:${now}`;
        tracker.openTools.set(key, now);
        if (tracker.activeToolIntervalStart === null) {
          tracker.activeToolIntervalStart = now;
        }
        notifyThread(threadId);
        ensureTicker();
      }
      break;
    }
    case "item.completed": {
      if (event.itemType === "tool") {
        if (event.itemId && tracker.openTools.has(event.itemId)) {
          tracker.openTools.delete(event.itemId);
        } else if (tracker.openTools.size > 0) {
          const firstKey = tracker.openTools.keys().next().value;
          if (firstKey !== undefined) tracker.openTools.delete(firstKey);
        }
        if (tracker.openTools.size === 0 && tracker.activeToolIntervalStart !== null) {
          tracker.localToolDurationMs += Math.max(0, now - tracker.activeToolIntervalStart);
          tracker.activeToolIntervalStart = null;
          tracker.lastToolBatchEndedAt = now;
          tracker.awaitingNextStepAfterTools = true;
        }
        notifyThread(threadId);
      } else if (event.itemType === "assistant_text") {
        if (tracker.awaitingNextStepAfterTools) {
          tracker.localSteps += 1;
          tracker.stepStartedAt = tracker.lastToolBatchEndedAt ?? now;
          tracker.firstTokenAt = null;
          tracker.stepApprovalWaitMs = 0;
          tracker.awaitingNextStepAfterTools = false;
        }
        if (tracker.firstTokenAt === null && tracker.stepStartedAt !== null) {
          tracker.firstTokenAt = now;
          const ttft = Math.max(0, now - tracker.stepStartedAt - tracker.stepApprovalWaitMs);
          tracker.localTtftSamples.push(ttft);
          tracker.latestLocalTtftMs = ttft;
        }
        if (tracker.streamedChars === 0 && event.text) {
          tracker.streamedChars += event.text.length;
          tracker.streamedTokensEst += estimateStreamTokenDelta(event.text);
        }
        notifyThread(threadId);
      }
      break;
    }
    case "content.delta": {
      if (tracker.openTools.size > 0) {
        tracker.openTools.clear();
        if (tracker.activeToolIntervalStart !== null) {
          const cap = now;
          tracker.localToolDurationMs += Math.max(0, cap - tracker.activeToolIntervalStart);
          tracker.activeToolIntervalStart = null;
          tracker.lastToolBatchEndedAt = cap;
          tracker.awaitingNextStepAfterTools = true;
        }
      }
      if (tracker.awaitingNextStepAfterTools) {
        tracker.localSteps += 1;
        tracker.stepStartedAt = tracker.lastToolBatchEndedAt ?? now;
        tracker.firstTokenAt = null;
        tracker.stepApprovalWaitMs = 0;
        tracker.awaitingNextStepAfterTools = false;
      }
      if (tracker.firstTokenAt === null) {
        const stepStart = tracker.stepStartedAt ?? tracker.turnStartedAt;
        tracker.firstTokenAt = now;
        const ttft = Math.max(0, now - stepStart - tracker.stepApprovalWaitMs);
        tracker.localTtftSamples.push(ttft);
        tracker.latestLocalTtftMs = ttft;
      }
      if (tracker.activeOutputStartAt === null && tracker.activeToolIntervalStart === null && tracker.approvalWaitStartAt === null) {
        tracker.activeOutputStartAt = now;
      }
      tracker.streamedChars += event.delta.length;
      tracker.streamedTokensEst += estimateStreamTokenDelta(event.delta);
      notifyThread(threadId);
      ensureTicker();
      break;
    }
    case "request.opened": {
      closeActiveOutputSegment(tracker, now);
      if (tracker.approvalWaitStartAt === null) {
        tracker.approvalWaitStartAt = now;
      }
      notifyThread(threadId);
      break;
    }
    case "request.resolved": {
      if (tracker.approvalWaitStartAt !== null) {
        const waited = Math.max(0, now - tracker.approvalWaitStartAt);
        tracker.localApprovalWaitMs += waited;
        tracker.stepApprovalWaitMs += waited;
        tracker.approvalWaitStartAt = null;
      }
      if (tracker.firstTokenAt !== null && tracker.activeToolIntervalStart === null && tracker.activeOutputStartAt === null) {
        tracker.activeOutputStartAt = now;
      }
      notifyThread(threadId);
      break;
    }
    case "thread.token-usage.updated": {
      if (typeof event.contextTokens === "number" && event.contextTokens > 0) {
        tracker.latestContextTokens = event.contextTokens;
      }
      if (typeof event.contextWindow === "number" && event.contextWindow > 0) {
        tracker.latestContextWindow = event.contextWindow;
      }
      if (event.output > 0) {
        if (event.provider === "codex") {
          const baseline = tracker.codexBaselineOutput ?? 0;
          if (event.output >= baseline) {
            tracker.latestEventOutputTokens = event.output - baseline;
          } else {
            tracker.codexBaselineOutput = 0;
            tracker.latestEventOutputTokens = event.output;
          }
          lruSet(codexCumulativeOutputByThread, threadId, event.output);
        } else {
          tracker.latestEventOutputTokens = event.output;
        }
      }
      notifyThread(threadId);
      break;
    }
    case "turn.completed":
    case "session.exited":
    case "cap.exhausted":
    case "runtime.error": {
      if (event.type === "runtime.error" && !event.terminal) break;
      closeActiveOutputSegment(tracker, now);
      if (tracker.activeToolIntervalStart !== null) {
        tracker.localToolDurationMs += Math.max(0, now - tracker.activeToolIntervalStart);
        tracker.activeToolIntervalStart = null;
        tracker.openTools.clear();
      }
      if (tracker.approvalWaitStartAt !== null) {
        tracker.localApprovalWaitMs += Math.max(0, now - tracker.approvalWaitStartAt);
        tracker.approvalWaitStartAt = null;
      }
      tracker.busy = false;
      tracker.endedAt = now;
      notifyThread(threadId);
      stopTickerIfIdle();

      const sub = activeSubscriptions.get(threadId);
      if (sub && sub.count > 0 && !refreshTimers.has(threadId)) {
        const timer = setTimeout(() => {
          refreshTimers.delete(threadId);
          void fetchThreadSessionStats(threadId, { botId: sub.botId, groupId: sub.groupId, force: true });
        }, TURN_END_REFRESH_DELAY_MS);
        refreshTimers.set(threadId, timer);
      }
      break;
    }
    default:
      break;
  }
}

function pickTokenTotals(tokens: SessionStatsSnapshot["tokens"]): SessionTokenTotals {
  return {
    totalTokens: tokens.totalTokens,
    totalInputTokens: tokens.totalInputTokens,
    uncachedInputTokens: tokens.uncachedInputTokens,
    cachedReadTokens: tokens.cachedReadTokens,
    outputTokens: tokens.outputTokens,
    reasoningTokens: tokens.reasoningTokens,
    cacheHitPercent: tokens.cacheHitPercent,
  };
}

export function resetThreadSessionStatsOnFreshStart(
  threadId: string,
  options?: { botId?: string | null; groupId?: string | null },
): void {
  if (!threadId) return;
  liveTurnByThread.delete(threadId);
  viewCache.delete(threadId);
  const auth = authoritativeByThread.get(threadId);
  if (auth) {
    const now = nowFn();
    const fixed = auth.context.systemPromptTokens + auth.context.toolDefinitionTokens;
    const windowTokens = auth.context.windowTokens;
    const usedPercent = windowTokens > 0 ? Math.min(100, Math.round((fixed / windowTokens) * 1000) / 10) : 0;
    const lifetime = auth.tokens.lifetime ?? pickTokenTotals(auth.tokens);
    lruSet(authoritativeByThread, threadId, {
      ...auth,
      busy: false,
      updatedAt: now,
      tokens: {
        totalTokens: 0,
        totalInputTokens: 0,
        uncachedInputTokens: 0,
        cachedReadTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheHitPercent: null,
        scope: {
          reason: "topic",
          windowTurns: auth.tokens.scope?.windowTurns ?? DEFAULT_RECENT_WINDOW_TURNS,
          includedTurns: 0,
          resetAt: auth.tokens.scope?.resetAt ?? null,
          freshStartAt: now,
        },
        lifetime,
      },
      context: {
        ...auth.context,
        usedTokens: fixed,
        usedPercent,
        messageTokens: 0,
      },
    });
  }
  notifyThread(threadId);
  stopTickerIfIdle();
  const sub = activeSubscriptions.get(threadId);
  void fetchThreadSessionStats(threadId, {
    botId: options?.botId ?? sub?.botId,
    groupId: options?.groupId ?? sub?.groupId,
    force: true,
  });
}

export function handleSessionStatsFrame(frame: unknown): void {
  if (!frame || typeof frame !== "object") return;
  const candidate = frame as {
    kind?: string;
    type?: string;
    threadId?: string;
    stats?: SessionStatsSnapshot;
    event?: RuntimeEvent;
    message?: { kind?: string; compaction?: { fresh?: boolean } };
  };
  if (
    (candidate.kind === "thread.stats.updated" || candidate.type === "thread.stats.updated")
    && candidate.stats
  ) {
    applyAuthoritativeSessionStats(candidate.stats);
    return;
  }
  if (
    candidate.kind === "message"
    && candidate.threadId
    && candidate.message?.kind === "compaction"
    && candidate.message?.compaction?.fresh === true
  ) {
    resetThreadSessionStatsOnFreshStart(candidate.threadId);
    return;
  }
  if (candidate.kind === "runtime" && candidate.event) {
    noteSessionStatsRuntimeEvent(candidate.event);
  }
}

export async function fetchThreadSessionStats(
  threadId: string,
  options: { botId?: string | null; groupId?: string | null; force?: boolean; signal?: AbortSignal } = {},
): Promise<SessionStatsSnapshot | null> {
  if (!threadId || typeof fetch !== "function") return null;
  const params = new URLSearchParams();
  if (options.botId) params.set("botId", options.botId);
  if (options.groupId) params.set("groupId", options.groupId);
  const query = params.toString();
  const url = `/api/threads/${encodeURIComponent(threadId)}/stats${query ? `?${query}` : ""}`;
  const key = `${threadId}|${options.botId ?? ""}|${options.groupId ?? ""}`;
  if (!options.force && inflightRequests.has(key)) {
    return inflightRequests.get(key)!;
  }

  const req = api<SessionStatsSnapshot>(url, {
    signal: options.signal,
    background: true,
  })
    .then((snapshot) => {
      if (snapshot && typeof snapshot === "object" && snapshot.threadId) {
        applyAuthoritativeSessionStats(snapshot);
        return snapshot;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightRequests.get(key) === req) inflightRequests.delete(key);
    });

  inflightRequests.set(key, req);
  return req;
}

export async function resetThreadSessionStatsBaseline(
  threadId: string,
  options: { botId?: string | null; groupId?: string | null } = {},
): Promise<SessionStatsSnapshot | null> {
  if (!threadId || typeof fetch !== "function") return null;
  const sub = activeSubscriptions.get(threadId);
  const botId = options.botId ?? sub?.botId;
  const groupId = options.groupId ?? sub?.groupId;
  const params = new URLSearchParams();
  if (botId) params.set("botId", botId);
  if (groupId) params.set("groupId", groupId);
  const query = params.toString();
  const url = `/api/threads/${encodeURIComponent(threadId)}/stats/reset${query ? `?${query}` : ""}`;
  const snapshot = await api<SessionStatsSnapshot>(url, { method: "POST" });
  if (snapshot && typeof snapshot === "object" && snapshot.threadId) {
    liveTurnByThread.delete(threadId);
    viewCache.delete(threadId);
    applyAuthoritativeSessionStats(snapshot);
    return snapshot;
  }
  return null;
}

export function resetSessionStatsCache(): void {
  for (const [threadId, sub] of activeSubscriptions.entries()) {
    if (sub.count > 0) {
      void fetchThreadSessionStats(threadId, { botId: sub.botId, groupId: sub.groupId, force: true });
    }
  }
}

const BLANK_EMPTY_SNAPSHOT = createEmptySessionStats({ threadId: "" });

function getOrInitEmptySnapshot(threadId: string): SessionStatsSnapshot {
  if (!threadId) return BLANK_EMPTY_SNAPSHOT;
  let empty = emptyCache.get(threadId);
  if (!empty) {
    empty = createEmptySessionStats({ threadId });
    lruSet(emptyCache, threadId, empty);
  }
  return empty;
}

function mergeHintsOntoSnapshot(
  base: SessionStatsSnapshot,
  hints?: { botId?: string | null; groupId?: string | null; model?: string | null; busy?: boolean },
): SessionStatsSnapshot {
  if (!hints) return base;
  const botId = hints.botId ?? base.botId;
  const groupId = hints.groupId ?? base.groupId;
  const model = hints.model ?? base.model;
  const busy = hints.busy === false ? false : (base.busy || (hints.busy === true && base.updatedAt === 0));
  if (botId === base.botId && groupId === base.groupId && model === base.model && busy === base.busy) {
    return base;
  }
  return { ...base, botId, groupId, model, busy };
}

/**
 * Pure snapshot reader for useSyncExternalStore: never calls nowFn() or mutates caches during render.
 * Live time progression happens strictly via notifyThread() and the 250ms ticker.
 */
export function getThreadSessionStatsSnapshot(
  threadId: string,
  hints?: { botId?: string | null; groupId?: string | null; model?: string | null; busy?: boolean },
): SessionStatsSnapshot {
  if (!threadId) return mergeHintsOntoSnapshot(BLANK_EMPTY_SNAPSHOT, hints);
  const cached = viewCache.get(threadId) ?? authoritativeByThread.get(threadId) ?? getOrInitEmptySnapshot(threadId);
  return mergeHintsOntoSnapshot(cached, hints);
}

function subscribeThreadStats(threadId: string, listener: () => void): () => void {
  if (!threadId) return () => {};
  let set = listenersByThread.get(threadId);
  if (!set) {
    set = new Set();
    listenersByThread.set(threadId, set);
  }
  set.add(listener);
  ensureTicker();
  return () => {
    const current = listenersByThread.get(threadId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByThread.delete(threadId);
    stopTickerIfIdle();
  };
}

export function useSessionStats(params: {
  threadId: string;
  botId?: string | null;
  groupId?: string | null;
  model?: string | null;
  busy?: boolean;
}): SessionStatsSnapshot {
  const { threadId, botId, groupId, model, busy } = params;

  useEffect(() => {
    if (!threadId) return;
    const prev = activeSubscriptions.get(threadId);
    activeSubscriptions.set(threadId, {
      botId,
      groupId,
      count: (prev?.count ?? 0) + 1,
    });
    const controller = new AbortController();
    void fetchThreadSessionStats(threadId, { botId, groupId, signal: controller.signal });
    return () => {
      controller.abort();
      const entry = activeSubscriptions.get(threadId);
      if (entry) {
        if (entry.count <= 1) activeSubscriptions.delete(threadId);
        else entry.count -= 1;
      }
      const timer = refreshTimers.get(threadId);
      if (timer) {
        clearTimeout(timer);
        refreshTimers.delete(threadId);
      }
    };
  }, [threadId, botId, groupId]);

  const baseSnapshot = useSyncExternalStore(
    (onStoreChange) => subscribeThreadStats(threadId, onStoreChange),
    () => getThreadSessionStatsSnapshot(threadId),
    () => getThreadSessionStatsSnapshot(threadId),
  );

  const snapshot = useMemo(
    () => mergeHintsOntoSnapshot(baseSnapshot, { botId, groupId, model, busy }),
    [baseSnapshot, botId, groupId, model, busy],
  );

  useEffect(() => {
    if (busy || snapshot.busy) ensureTicker();
    else stopTickerIfIdle();
  }, [busy, snapshot.busy]);

  return snapshot;
}
