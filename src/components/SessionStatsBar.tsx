import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Database, Gauge, Loader2, Minimize2, RotateCcw } from "lucide-react";
import { cn } from "@/lib/cn";
import { canCompactConversation, compactedSinceReading } from "@/lib/context-warning";
import { t } from "@/lib/i18n";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { useCodexQuota } from "@/state/codex-quota";
import { CodexQuotaWidget } from "./CodexQuotaWidget";
import type { Message, InstanceInfo } from "@/state/store";
import { useOptionalStoreSelector } from "@/state/store-select";
import {
  formatCompactTokens,
  formatDurationMs,
  formatTps,
  resetThreadSessionStatsBaseline,
  useSessionStats,
} from "@/state/session-stats";
import { QuotaOrb, quotaTone } from "./QuotaPrimitives";
import { useContextAction } from "./ContextWarning";

export type SessionStatsPanelId = "timing" | "tokens" | "context" | "quota";

export interface SessionStatsBarProps {
  quotaRef?: React.Ref<HTMLButtonElement>;
  threadId: string;
  botId?: string | null;
  groupId?: string | null;
  model?: string | null;
  instanceId?: string | null;
  driverKind?: string | null;
  instance?: InstanceInfo | null;
  speakerId?: string | null;
  busy?: boolean;
  hideTurnsSteps?: boolean;
  className?: string;
}

const VIEWPORT_EDGE_MARGIN = 12;
const EMPTY_MESSAGES: readonly Message[] = [];
const COMPACT_AWAITING_BUSY_TIMEOUT_MS = 5_000;
const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ContextRingIcon({ percent, size = 13, muted = false }: { percent: number; size?: number; muted?: boolean }) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
  const toneClass = muted
    ? "text-ink-tertiary opacity-50"
    : clamped >= 92
      ? "text-danger"
      : clamped >= 80
        ? "text-warning"
        : "text-ink-secondary";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0", toneClass)}
    >
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        stroke="currentColor"
        strokeWidth="2"
        className="opacity-20"
      />
      {clamped > 0 && (
        <circle
          cx="8"
          cy="8"
          r={RING_RADIUS}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={offset}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  );
}

function StatRow({ label, value, leading }: { label: string; value: string; leading?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1 text-[13px] leading-5">
      <span className="flex min-w-0 items-center gap-2 text-ink-secondary">
        {leading}
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 font-medium tabular-nums text-ink">{value}</span>
    </div>
  );
}

function ClampedPopover({
  id,
  label,
  align,
  widthClass = "w-[264px]",
  children,
}: {
  id: string;
  label: string;
  align: "left" | "center" | "right";
  widthClass?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [shiftX, setShiftX] = useState(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const adjust = () => {
      const prevTransform = el.style.transform;
      el.style.transform = align === "center" ? "translateX(-50%)" : "";
      const rect = el.getBoundingClientRect();
      el.style.transform = prevTransform;
      if (rect.width === 0 || typeof window === "undefined" || !window.innerWidth) {
        setShiftX(0);
        return;
      }
      let nextShift = 0;
      const available = window.innerWidth - VIEWPORT_EDGE_MARGIN * 2;
      if (rect.left < VIEWPORT_EDGE_MARGIN) {
        const delta = VIEWPORT_EDGE_MARGIN - rect.left;
        nextShift = rect.width <= available ? Math.ceil(delta) : delta;
      } else if (rect.right > window.innerWidth - VIEWPORT_EDGE_MARGIN) {
        const delta = window.innerWidth - VIEWPORT_EDGE_MARGIN - rect.right;
        nextShift = rect.width <= available ? Math.floor(delta) : delta;
      }
      setShiftX(nextShift);
    };
    adjust();
    window.addEventListener("resize", adjust);
    return () => window.removeEventListener("resize", adjust);
  }, [align]);

  const transformStyle = align === "center"
    ? (shiftX !== 0 ? `translateX(calc(-50% + ${shiftX}px))` : "translateX(-50%)")
    : (shiftX !== 0 ? `translateX(${shiftX}px)` : undefined);

  return (
    <div
      ref={ref}
      style={transformStyle ? { transform: transformStyle } : undefined}
      className={cn(
        "absolute bottom-full z-30 mb-2 w-max",
        align === "left" && "left-0",
        align === "center" && "left-1/2",
        align === "right" && "right-0",
      )}
    >
      <div
        id={id}
        role="dialog"
        aria-label={label}
        data-stats-popover
        className={cn("popover-surface animate-pop-in max-w-[calc(100vw-24px)] rounded-2xl border border-hairline/60 bg-menu p-3.5 text-ink shadow-xl", widthClass)}
      >
        {children}
      </div>
    </div>
  );
}

export function SessionStatsBar({
  quotaRef,
  threadId,
  botId,
  groupId,
  model,
  instanceId,
  driverKind,
  instance,
  speakerId,
  busy,
  hideTurnsSteps = false,
  className,
}: SessionStatsBarProps) {
  const stats = useSessionStats({ threadId, botId, groupId, model, busy });
  const compact = useMediaQuery(PHONE_LAYOUT);
  const [openPanel, setOpenPanel] = useState<SessionStatsPanelId | null>(null);
  const [resetState, setResetState] = useState<"idle" | "pending" | "done" | "error">("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDirectChat = Boolean(botId && !groupId);
  const storeBot = useOptionalStoreSelector(
    (state) => (isDirectChat && botId ? state.bots.find((candidate) => candidate.id === botId) ?? null : null),
    null,
  );
  const forkMessages = useOptionalStoreSelector(
    (state) =>
      isDirectChat && botId && threadId && state.forkPanel?.kind === "bot" && state.forkPanel.ownerId === botId && state.forkPanel.threadId === threadId
        ? state.forkPanel.messages
        : null,
    null,
  );
  const hasThreadMessages = forkMessages !== null || Boolean(storeBot && storeBot.threadId === threadId);
  const threadMessages = forkMessages ?? (storeBot && storeBot.threadId === threadId ? storeBot.messages : EMPTY_MESSAGES);
  const currentTask = storeBot?.tasks?.find((task) => task.threadId === threadId);
  const storeBusy = currentTask
    ? Boolean(
        currentTask.busy
        ?? (currentTask.activity
          ? currentTask.activity === "working" || currentTask.activity === "waiting-on-you"
          : storeBot?.threadId === threadId && storeBot.busy),
      )
    : Boolean(storeBot && storeBot.threadId === threadId && storeBot.busy);
  const effectiveBusy = Boolean(busy || storeBusy);
  const effectiveBusyRef = useRef(effectiveBusy);
  effectiveBusyRef.current = effectiveBusy;
  const switchingThread = Boolean(storeBot?.switchingTo && storeBot.threadId === threadId);

  const latestCompaction = (() => {
    for (let i = threadMessages.length - 1; i >= 0; i -= 1) {
      if (threadMessages[i]?.kind === "compaction") return threadMessages[i]!;
    }
    return null;
  })();
  const atFreshStart = Boolean(
    latestCompaction?.compaction?.fresh === true
    && threadMessages.at(-1)?.id === latestCompaction.id,
  );
  const isCompactedStale = isDirectChat && !atFreshStart && compactedSinceReading(threadMessages);

  const compactAction = useContextAction();
  const [compactPhase, setCompactPhase] = useState<"idle" | "submitting" | "awaiting_busy" | "running">("idle");
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  const compactAwaitingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const compactBaselineIdRef = useRef<string | null>(null);
  const codex = useCodexQuota(instance?.instanceId === instanceId ? instance : null, model, effectiveBusy, openPanel === "quota");
  useLayoutEffect(() => {
    setOpenPanel(panel => panel === "quota" ? null : panel);
  }, [speakerId, model, instanceId, driverKind, instance?.snapshot?.account?.email, codex.visible]);
  const barRef = useRef<HTMLDivElement>(null);
  const popoverBaseId = useId();

  useEffect(() => {
    setOpenPanel(null);
    setResetState("idle");
    setCompactPhase("idle");
    setCompactNotice(null);
    compactBaselineIdRef.current = null;
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (compactAwaitingTimerRef.current !== null) {
      clearTimeout(compactAwaitingTimerRef.current);
      compactAwaitingTimerRef.current = null;
    }
  }, [threadId]);

  useEffect(() => () => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (compactAwaitingTimerRef.current !== null) {
      clearTimeout(compactAwaitingTimerRef.current);
      compactAwaitingTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (openPanel !== "context" && compactNotice !== null) {
      setCompactNotice(null);
    }
  }, [openPanel, compactNotice]);

  useEffect(() => {
    if (isCompactedStale && compactNotice !== null) {
      setCompactNotice(null);
    }
  }, [isCompactedStale, compactNotice]);

  useEffect(() => {
    if (compactPhase === "awaiting_busy") {
      if (effectiveBusy) {
        if (compactAwaitingTimerRef.current !== null) {
          clearTimeout(compactAwaitingTimerRef.current);
          compactAwaitingTimerRef.current = null;
        }
        setCompactPhase("running");
      } else if (
        isCompactedStale
        && latestCompaction?.id
        && latestCompaction.id !== compactBaselineIdRef.current
      ) {
        if (compactAwaitingTimerRef.current !== null) {
          clearTimeout(compactAwaitingTimerRef.current);
          compactAwaitingTimerRef.current = null;
        }
        setCompactPhase("idle");
      }
    } else if (compactPhase === "running" && !effectiveBusy) {
      setCompactPhase("idle");
    }
  }, [compactPhase, effectiveBusy, isCompactedStale, latestCompaction?.id]);

  usePopoverDismiss(openPanel !== null, barRef, () => setOpenPanel(null));

  const togglePanel = (panel: SessionStatsPanelId) => {
    setOpenPanel((current) => (current === panel ? null : panel));
  };

  const { timing, tokens, context } = stats;
  const inlineTtftMs = timing.lastTtftMs ?? timing.avgTtftMs;
  const inlineTtftText = inlineTtftMs !== null ? formatDurationMs(inlineTtftMs) : null;
  const inlineTpsText = formatTps(timing.outputTps);
  const turnsStepsText = hideTurnsSteps
    ? null
    : t("sessionStats.turnsSteps", {
        turns: timing.turns,
        steps: timing.steps,
      });
  const turnsStepsCompactText = hideTurnsSteps
    ? null
    : t("sessionStats.turnsStepsCompact", {
        turns: timing.turns,
        steps: timing.steps,
      });
  const timingSummary = (
    compact
      ? [
          ...(turnsStepsCompactText !== null ? [turnsStepsCompactText] : []),
          inlineTpsText,
        ]
      : [
          ...(turnsStepsText !== null ? [turnsStepsText] : []),
          ...(inlineTtftText !== null
            ? [t("sessionStats.ttftInline", { ttft: inlineTtftText })]
            : []),
          inlineTpsText,
        ]
  ).join(" · ");

  const compactTotalTokens = formatCompactTokens(tokens.totalTokens);
  const cacheHitText = tokens.cacheHitPercent !== null ? `${tokens.cacheHitPercent}%` : "--";
  const cacheHitInline = t("sessionStats.cacheHitInline", { rate: cacheHitText });
  const cacheHitCompactText = t("sessionStats.cacheHitCompact", { rate: cacheHitText });

  const tokenScope = tokens.scope;
  const tokenScopeLabel = (() => {
    if (!tokenScope) return null;
    if (tokenScope.reason === "reset") {
      return tokenScope.includedTurns > 0
        ? t("sessionStats.tokens.scopeReset", { count: tokenScope.includedTurns })
        : t("sessionStats.tokens.scopeResetEmpty");
    }
    if (tokenScope.reason === "topic") {
      return tokenScope.includedTurns > 0
        ? t("sessionStats.tokens.scopeTopic", { count: tokenScope.includedTurns })
        : t("sessionStats.tokens.scopeTopicEmpty");
    }
    return tokenScope.includedTurns > 0
      ? t("sessionStats.tokens.scopeRolling", { count: tokenScope.includedTurns, max: tokenScope.windowTurns })
      : t("sessionStats.tokens.scopeRollingEmpty", { max: tokenScope.windowTurns });
  })();

  const lifetimeTokens = tokens.lifetime;
  const showLifetimeRow = Boolean(lifetimeTokens && lifetimeTokens.totalTokens > tokens.totalTokens);
  const lifetimeCacheHitText = lifetimeTokens && lifetimeTokens.cacheHitPercent !== null
    ? `${lifetimeTokens.cacheHitPercent}%`
    : "--";
  const alreadyAtZeroReset = Boolean(
    tokenScope?.reason === "reset"
    && tokenScope.includedTurns === 0
    && tokens.totalTokens === 0,
  );

  const handleResetBaseline = async () => {
    if (resetState === "pending" || !threadId) return;
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setResetState("pending");
    try {
      const updated = await resetThreadSessionStatsBaseline(threadId, { botId, groupId });
      setResetState(updated ? "done" : "error");
    } catch {
      setResetState("error");
    }
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      setResetState("idle");
    }, 2400);
  };

  const percentToneClass = isCompactedStale
    ? "text-ink-tertiary opacity-65"
    : context.usedPercent >= 92
      ? "text-danger"
      : context.usedPercent >= 80
        ? "text-warning"
        : "";

  const compactionLanded = Boolean(
    isCompactedStale
    && latestCompaction?.id
    && latestCompaction.id !== compactBaselineIdRef.current,
  );
  const isCompacting =
    compactAction.pending
    || compactPhase === "submitting"
    || (compactPhase === "awaiting_busy" && !compactionLanded)
    || (compactPhase === "running" && effectiveBusy);
  const canCompactNow = hasThreadMessages && storeBot
    ? canCompactConversation(
        { busy: effectiveBusy, switchingTo: switchingThread ? storeBot.switchingTo : undefined },
        threadMessages,
      )
    : !effectiveBusy && !switchingThread;
  const compactButtonDisabled = isCompacting || !canCompactNow;

  const handleCompactNow = async () => {
    if (!isDirectChat || !botId || !threadId || compactButtonDisabled) return;
    setCompactNotice(null);
    compactBaselineIdRef.current = latestCompaction?.id ?? null;
    setCompactPhase("submitting");
    const outcome = await compactAction.run(`/api/bots/${botId}/compact`, { threadId });
    if (outcome.status === "started") {
      if (effectiveBusyRef.current) {
        setCompactPhase("running");
      } else {
        setCompactPhase("awaiting_busy");
        if (compactAwaitingTimerRef.current !== null) {
          clearTimeout(compactAwaitingTimerRef.current);
        }
        compactAwaitingTimerRef.current = setTimeout(() => {
          compactAwaitingTimerRef.current = null;
          setCompactPhase((current) => (current === "awaiting_busy" ? "idle" : current));
        }, COMPACT_AWAITING_BUSY_TIMEOUT_MS);
      }
    } else {
      setCompactPhase("idle");
      if (outcome.status === "skipped") {
        setCompactNotice(outcome.message);
      }
    }
  };

  const segmentDenominator = Math.max(context.windowTokens, context.usedTokens, 1);
  const sysWidthPct = (context.systemPromptTokens / segmentDenominator) * 100;
  const toolWidthPct = (context.toolDefinitionTokens / segmentDenominator) * 100;
  const msgWidthPct = (context.messageTokens / segmentDenominator) * 100;

  const timingPopoverId = `${popoverBaseId}-timing`;
  const tokensPopoverId = `${popoverBaseId}-tokens`;
  const contextPopoverId = `${popoverBaseId}-context`;
  const quotaPopoverId = `${popoverBaseId}-quota`;
  const capsuleIconSize = compact ? 12 : 13;

  const usage = codex.snapshot?.usage;
  const quotaFiveHour = usage?.fiveHour.remainingPercent ?? null;
  const quotaWeekly = usage?.weekly.remainingPercent ?? null;
  const quotaPillTone = quotaTone(quotaFiveHour !== null && quotaWeekly !== null
    ? Math.min(quotaFiveHour, quotaWeekly) : quotaFiveHour ?? quotaWeekly);
  const quotaTextToneClass =
    quotaPillTone === "critical"
      ? "text-rose-600 dark:text-rose-400"
      : quotaPillTone === "caution"
        ? "text-amber-600 dark:text-amber-400"
        : "";
  const quotaInlineLabel = (() => {
    if (codex.visible && quotaFiveHour === null && quotaWeekly === null) {
      if (usage) return t("codexQuota.title");
      return codex.loading ? t("quota.capsuleLoading") : "—";
    }
    if (quotaFiveHour !== null && quotaWeekly !== null) {
      const fh = Math.round(quotaFiveHour);
      const wk = Math.round(quotaWeekly);
      return t("quota.capsuleBoth", { fiveHour: fh, weekly: wk });
    }
    if (quotaFiveHour !== null) {
      const fh = Math.round(quotaFiveHour);
      return t("quota.capsuleFiveHour", { fiveHour: fh });
    }
    if (quotaWeekly !== null) {
      const wk = Math.round(quotaWeekly);
      return t("quota.capsuleWeekly", { weekly: wk });
    }
    return "--";
  })();

  const capsuleClass = (active: boolean, shrinkable = true) =>
    cn(
      "inline-flex cursor-pointer select-none items-center whitespace-nowrap rounded-full tabular-nums transition-colors duration-150",
      "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
      compact
        ? "gap-1 px-1.5 py-1 text-[11px] leading-4"
        : "gap-1.5 px-2 py-0.5 text-[12px] leading-5",
      shrinkable ? "max-w-full min-w-0 shrink" : "shrink-0",
      active
        ? "bg-raised/80 text-ink-secondary"
        : "text-ink-tertiary hover:bg-raised/80 hover:text-ink-secondary",
    );

  return (
    <div
      ref={barRef}
      data-session-stats-bar
      role="region"
      aria-label={t("sessionStats.bar.aria")}
      className={cn(
        "relative z-[2] mt-1.5 flex w-full flex-nowrap items-center justify-center overflow-visible",
        compact ? "gap-x-1" : "gap-x-2",
        className,
      )}
    >
      {/* Capsule 1: Speed & Session Stats */}
      <div className="relative min-w-0 shrink">
        <button
          type="button"
          data-stats-capsule="timing"
          aria-haspopup="dialog"
          aria-expanded={openPanel === "timing"}
          aria-controls={openPanel === "timing" ? timingPopoverId : undefined}
          onClick={() => togglePanel("timing")}
          className={capsuleClass(openPanel === "timing", true)}
        >
          <Gauge size={capsuleIconSize} strokeWidth={1.75} aria-hidden="true" className="shrink-0 opacity-85" />
          <span className="min-w-0 truncate">{timingSummary}</span>
        </button>

        {openPanel === "timing" && (
          <ClampedPopover id={timingPopoverId} label={t("sessionStats.timing.title")} align="left">
            <div className="flex items-center gap-2 text-[14px] font-medium leading-5 text-ink">
              <Gauge size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-ink-secondary" />
              <span>{t("sessionStats.timing.title")}</span>
            </div>
            <div className="my-2.5 h-px bg-hairline/50" />
            <div className="flex flex-col gap-0.5">
              <StatRow
                label={t("sessionStats.timing.modelDuration")}
                value={timing.turns === 0 && timing.modelDurationMs === 0 ? "--" : formatDurationMs(timing.modelDurationMs)}
              />
              <StatRow
                label={t("sessionStats.timing.toolDuration")}
                value={formatDurationMs(timing.toolDurationMs)}
              />
              <StatRow
                label={t("sessionStats.timing.avgTtft")}
                value={formatDurationMs(timing.avgTtftMs)}
              />
              <StatRow
                label={t("sessionStats.timing.lastTtft")}
                value={formatDurationMs(timing.lastTtftMs)}
              />
              <StatRow
                label={t("sessionStats.timing.outputTps")}
                value={formatTps(timing.outputTps)}
              />
            </div>
          </ClampedPopover>
        )}
      </div>

      {/* Capsule 2: Token Usage & Cache Hit Rate */}
      <div className="relative min-w-0 shrink">
        <button
          type="button"
          data-stats-capsule="tokens"
          aria-haspopup="dialog"
          aria-expanded={openPanel === "tokens"}
          aria-controls={openPanel === "tokens" ? tokensPopoverId : undefined}
          onClick={() => togglePanel("tokens")}
          className={capsuleClass(openPanel === "tokens", true)}
        >
          <Database size={capsuleIconSize} strokeWidth={1.75} aria-hidden="true" className="shrink-0 opacity-85" />
          {compact ? (
            <span className="min-w-0 truncate">
              {compactTotalTokens} · {cacheHitCompactText}
            </span>
          ) : (
            <span className="min-w-0 truncate">
              {compactTotalTokens} tok · {cacheHitInline}
            </span>
          )}
        </button>

        {openPanel === "tokens" && (
          <ClampedPopover id={tokensPopoverId} label={t("sessionStats.tokens.title")} align="center" widthClass="w-[272px]">
            <div className="flex items-center justify-between gap-3 text-[14px] leading-5">
              <span className="flex items-center gap-2 font-medium text-ink">
                <Database size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                <span>{t("sessionStats.tokens.title")}</span>
              </span>
              <span className="font-semibold tabular-nums text-ink">
                {tokens.totalTokens.toLocaleString()} tok
              </span>
            </div>
            {tokenScopeLabel && (
              <div
                data-stats-token-scope
                className="mt-1 flex items-center justify-between gap-2 text-[11px] leading-4 text-ink-tertiary"
              >
                <span className="truncate">{tokenScopeLabel}</span>
              </div>
            )}
            <div className="my-2.5 h-px bg-hairline/50" />
            <div className="flex flex-col gap-0.5">
              <StatRow label={t("sessionStats.tokens.cacheHit")} value={cacheHitText} />
              <StatRow
                label={t("sessionStats.tokens.uncachedInput")}
                value={`${tokens.uncachedInputTokens.toLocaleString()} tok`}
              />
              <StatRow
                label={t("sessionStats.tokens.cachedRead")}
                value={`${tokens.cachedReadTokens.toLocaleString()} tok`}
              />
              <StatRow
                label={t("sessionStats.tokens.output")}
                value={`${tokens.outputTokens.toLocaleString()} tok`}
              />
              {tokens.reasoningTokens > 0 && (
                <StatRow
                  label={t("sessionStats.tokens.reasoning")}
                  value={`${tokens.reasoningTokens.toLocaleString()} tok`}
                />
              )}
            </div>
            {showLifetimeRow && lifetimeTokens && (
              <>
                <div className="my-2 h-px bg-hairline/40" />
                <div
                  data-stats-lifetime-row
                  className="flex items-center justify-between gap-3 py-0.5 text-[12px] leading-4 text-ink-tertiary"
                >
                  <span className="truncate">{t("sessionStats.tokens.lifetime")}</span>
                  <span className="shrink-0 tabular-nums">
                    {formatCompactTokens(lifetimeTokens.totalTokens)} tok · {lifetimeCacheHitText}
                  </span>
                </div>
              </>
            )}
            <div className="mt-2.5 border-t border-hairline/50 pt-2.5">
              <button
                type="button"
                data-stats-reset-baseline
                disabled={resetState === "pending" || (alreadyAtZeroReset && resetState === "idle")}
                onClick={() => void handleResetBaseline()}
                className={cn(
                  "inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-hairline/60 px-2.5 py-1.5 text-[12px] font-medium transition-colors",
                  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
                  "disabled:cursor-not-allowed disabled:opacity-55",
                  resetState === "done"
                    ? "bg-raised/80 text-ink"
                    : resetState === "error"
                      ? "bg-raised/60 text-danger"
                      : "bg-raised/60 text-ink-secondary hover:bg-raised hover:text-ink",
                )}
              >
                {resetState === "done" ? (
                  <Check size={13} strokeWidth={2} aria-hidden="true" className="shrink-0" />
                ) : (
                  <RotateCcw
                    size={13}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className={cn("shrink-0", resetState === "pending" && "animate-spin")}
                  />
                )}
                <span>
                  {resetState === "pending"
                    ? t("sessionStats.tokens.resetting")
                    : resetState === "done"
                      ? t("sessionStats.tokens.resetDone")
                      : resetState === "error"
                        ? t("sessionStats.tokens.resetFailed")
                        : t("sessionStats.tokens.resetBaseline")}
                </span>
              </button>
              <p className="mt-1.5 text-center text-[11px] leading-4 text-ink-tertiary">
                {t("sessionStats.tokens.resetHint")}
              </p>
            </div>
          </ClampedPopover>
        )}
      </div>

      {/* Capsule 3: Context Window & Breakdown */}
      <div className="relative shrink-0">
        <button
          type="button"
          data-stats-capsule="context"
          data-compacted={isCompactedStale ? "true" : undefined}
          aria-haspopup="dialog"
          aria-expanded={openPanel === "context"}
          aria-controls={openPanel === "context" ? contextPopoverId : undefined}
          onClick={() => togglePanel("context")}
          className={capsuleClass(openPanel === "context", false)}
        >
          <ContextRingIcon percent={context.usedPercent} size={capsuleIconSize} muted={isCompactedStale} />
          <span className={percentToneClass}>{context.usedPercent}%</span>
        </button>

        {openPanel === "context" && (
          <ClampedPopover id={contextPopoverId} label={t("sessionStats.context.title")} align="right" widthClass="w-[272px]">
            <div className="flex items-center justify-between gap-3 text-[14px] leading-5">
              <span className="flex items-center gap-1.5">
                <span className="text-ink-secondary">{t("sessionStats.context.title")}</span>
                <span className={cn("font-semibold tabular-nums", percentToneClass || "text-ink")}>
                  {context.usedPercent}%
                </span>
              </span>
              <span className={cn("font-semibold tabular-nums", isCompactedStale ? "text-ink-tertiary opacity-70" : "text-ink")}>
                ~{formatCompactTokens(context.usedTokens)} / {formatCompactTokens(context.windowTokens)}
              </span>
            </div>
            <div
              className={cn(
                "mt-2.5 mb-3 flex h-1.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-ink/[0.08]",
                isCompactedStale && "opacity-45",
              )}
              aria-hidden="true"
            >
              {context.systemPromptTokens > 0 && (
                <span
                  className="h-full min-w-[3px] rounded-[1px] bg-[#9ca3af]"
                  style={{ width: `${sysWidthPct}%` }}
                />
              )}
              {context.toolDefinitionTokens > 0 && (
                <span
                  className="h-full min-w-[3px] rounded-[1px] bg-[#a78bfa]"
                  style={{ width: `${toolWidthPct}%` }}
                />
              )}
              {context.messageTokens > 0 && (
                <span
                  className="h-full min-w-[3px] rounded-[1px] bg-[#3b82f6]"
                  style={{ width: `${msgWidthPct}%` }}
                />
              )}
            </div>
            <div className="flex flex-col gap-0.5">
              <StatRow
                leading={<span className="size-2 shrink-0 rounded-[2px] bg-[#9ca3af]" aria-hidden="true" />}
                label={t("sessionStats.context.systemPrompt")}
                value={`~${formatCompactTokens(context.systemPromptTokens)}`}
              />
              <StatRow
                leading={<span className="size-2 shrink-0 rounded-[2px] bg-[#a78bfa]" aria-hidden="true" />}
                label={t("sessionStats.context.toolDefinitions")}
                value={`~${formatCompactTokens(context.toolDefinitionTokens)}`}
              />
              <StatRow
                leading={<span className="size-2 shrink-0 rounded-[2px] bg-[#3b82f6]" aria-hidden="true" />}
                label={t("sessionStats.context.messages")}
                value={`~${formatCompactTokens(context.messageTokens)}`}
              />
            </div>
            {isCompactedStale && (
              <p
                role="status"
                data-stats-compacted-hint
                className="mt-2.5 rounded-lg bg-raised/70 px-2.5 py-1.5 text-center text-[11px] leading-4 text-ink-secondary"
              >
                {t("sessionStats.context.compactedHint")}
              </p>
            )}
            {isDirectChat && (
              <div className="mt-2.5 border-t border-hairline/50 pt-2.5">
                <button
                  type="button"
                  data-stats-compact-now
                  disabled={compactButtonDisabled}
                  title={effectiveBusy && !isCompacting ? t("contextWarning.busy") : undefined}
                  onClick={() => void handleCompactNow()}
                  className={cn(
                    "inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-hairline/60 px-2.5 py-1.5 text-[12px] font-medium transition-colors",
                    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus",
                    "disabled:cursor-not-allowed disabled:opacity-55",
                    "bg-raised/60 text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  {isCompacting ? (
                    <Loader2 size={13} strokeWidth={2} aria-hidden="true" className="shrink-0 animate-spin" />
                  ) : (
                    <Minimize2 size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                  )}
                  <span>
                    {isCompacting ? t("contextWarning.compacting") : t("contextWarning.compactNow")}
                  </span>
                </button>
                {compactNotice && (
                  <p
                    role="status"
                    data-stats-compact-notice
                    className="mt-1.5 text-balance rounded-md bg-raised/70 px-2 py-1 text-center text-[11px] leading-4 text-ink-secondary"
                  >
                    {compactNotice}
                  </p>
                )}
                <p
                  data-stats-compact-hint
                  className="mt-1.5 text-balance text-center text-[11px] leading-4 text-ink-tertiary"
                >
                  {t("sessionStats.context.compactCacheHint")}
                </p>
              </div>
            )}
          </ClampedPopover>
        )}
      </div>

      {(codex.visible) && (
        <div className="relative shrink-0">
          <button
            type="button"
            ref={quotaRef}
            data-stats-capsule="quota"
            aria-haspopup="dialog"
            aria-expanded={openPanel === "quota"}
            aria-controls={openPanel === "quota" ? quotaPopoverId : undefined}
            aria-label={`${t("codexQuota.title")} ${quotaInlineLabel}`}
            onClick={() => togglePanel("quota")}
            className={capsuleClass(openPanel === "quota", false)}
          >
            <QuotaOrb
              fiveHourPercent={quotaFiveHour}
              weeklyPercent={quotaWeekly}
              size={compact ? 15 : 17}
              loading={codex.loading && !codex.snapshot}
            />
            <span className={cn("font-medium", quotaTextToneClass)}>{quotaInlineLabel}</span>
            {codex.visible && codex.expiring && <span data-credit-expiring title={t("codexQuota.soon")}
              className="pointer-events-none absolute end-0 top-0 size-1.5 rounded-full bg-warning" />}
            {codex.visible && usage && (codex.snapshot?.stale || codex.failed) && (
              <span className="text-warning" title={t("quota.staleBadge")}>*</span>
            )}
          </button>

          {openPanel === "quota" && (
            <ClampedPopover
              id={quotaPopoverId}
              label={t("codexQuota.title")}
              align="right"
              widthClass="w-[304px]"
            >
              {<CodexQuotaWidget quota={codex} />}
            </ClampedPopover>
          )}
        </div>
      )}
    </div>
  );
}
