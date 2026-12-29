// The bots' exchanges for the person's request: a line over the message box while they work; an ended one folds quietly.
import { use, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, ChevronDown, Clock3, CornerDownRight, FileText, Square } from "lucide-react";
import type { JobLineRef } from "../../shared/job-projection";
import { TemporaryToolGrant } from "./TemporaryToolGrant";
import { SharedQuestionTray } from "./SharedQuestionTray";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_TINT } from "./elevated";
import { OpenExchangeContext } from "./HandoffExchange";
import {
  exchangeEnded,
  exchangePhaseElapsedMs,
  findJobLineMessage,
  formatCompactElapsed,
  hasJobProjection,
  type BotExchangeEntry,
} from "@/lib/bot-exchanges";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { BotExchangesContext } from "@/lib/use-bot-exchanges";
import { formatDuration } from "@/lib/usage-trace";
import { api, ApiError } from "@/state/api";
import { MESSAGE_PAGE_SIZE } from "@/state/message-history";
import { SWITCH_MESSAGE_COUNT, type Bot, type Group, type Message, type Task } from "@/state/store";
import { useOptionalStoreDispatch, useOptionalStoreSelector, useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";

const EMPTY_GROUPS: Group[] = [];
const EMPTY_GENERATIONS: Record<string, number> = {};
const MAX_RESULT_JUMP_PAGES = 10;

type ActiveGrantItem = {
  key: string;
  revokeKey: string;
  botId: string;
  helperName: string;
  task: Task;
  grant: NonNullable<Task["toolGrant"]>;
  exchangeId?: string;
};

const took = (entry: BotExchangeEntry, now = Date.now()) =>
  formatDuration(Math.max(1, Math.round(exchangePhaseElapsedMs(entry, now) / 1_000)) * 1_000);

function formatNamePair(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return t("chat.botExchange.summaryPair", { first: names[0]!, second: names[1]! });
  return t("chat.botExchange.summaryPairMore", { first: names[0]!, second: names[1]! });
}

function lineState(entry: BotExchangeEntry): string {
  switch (entry.waitReason) {
    case "queue": return t("chat.botExchange.wait.queue");
    case "resume": return t("chat.botExchange.wait.resume");
    case "teammates": return t("chat.botExchange.wait.teammates");
    case "requester": return t("chat.botExchange.wait.requester");
    case "person": return t("chat.botExchange.needsYou");
    case "computer": return t("chat.botExchange.wait.computer");
    default: break;
  }
  if (entry.state === "asking") return t("chat.botExchange.asking");
  if (entry.state === "waiting") return t("chat.botExchange.waitingForResult");
  return entry.state === "needs-you" ? t("chat.botExchange.needsYou") : t("chat.botExchange.working");
}

function endedShortState(entry: BotExchangeEntry): string {
  if (entry.state === "answered") return t("chat.botExchange.endedCompleted");
  if (entry.state === "stopped") return t("chat.botExchange.endedStopped");
  if (entry.state === "expired") return t("chat.botExchange.endedExpired");
  if (entry.outcome === "stalled") return t("chat.botExchange.endedStalled");
  return t("chat.botExchange.endedFailed");
}

function isNeedsYou(entry: Pick<BotExchangeEntry, "state" | "waitReason">): boolean {
  return entry.state === "needs-you" && entry.waitReason !== "requester";
}

function shouldShowAsker(entry: BotExchangeEntry, currentBotId?: string): boolean {
  return Boolean(entry.asker.botId && entry.asker.botId !== currentBotId);
}

async function locateJobLineMessage(
  ref: JobLineRef,
  owner: { threadId: string; messages: Message[]; hasMore?: boolean } | undefined,
  generation: number,
  dispatch: ReturnType<typeof useOptionalStoreDispatch>,
): Promise<{ message: Message; olderThanSwitchWindow: boolean } | null> {
  const loaded = owner ? findJobLineMessage(owner.messages, ref) : undefined;
  if (loaded && owner) {
    const idx = owner.messages.indexOf(loaded);
    return {
      message: loaded,
      olderThanSwitchWindow: owner.messages.length - 1 - idx >= SWITCH_MESSAGE_COUNT,
    };
  }
  if (owner && owner.messages.length > 0 && !owner.hasMore) return null;

  const heldCount = owner?.messages.length ?? 0;
  const heldFrom = owner?.messages[0]?.id;
  const older: Message[] = [];
  let before = heldFrom;
  let hasMore = true;
  let found: Message | undefined;
  let olderThanSwitchWindow = false;
  let pages = 0;

  try {
    while (hasMore && !found && pages < MAX_RESULT_JUMP_PAGES) {
      pages += 1;
      const query = before
        ? `limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(before)}`
        : `limit=${MESSAGE_PAGE_SIZE}`;
      const page = await api<{ messages?: Message[]; hasMore?: boolean }>(
        `/api/threads/${encodeURIComponent(ref.threadId)}/messages?${query}`,
        { background: true },
      );
      const messages = page?.messages ?? [];
      if (!messages.length) {
        hasMore = false;
        break;
      }
      older.unshift(...messages);
      const hit = findJobLineMessage(messages, ref);
      if (hit) {
        found = hit;
        const idx = messages.indexOf(hit);
        const distanceFromTail = older.length - 1 - idx + heldCount;
        olderThanSwitchWindow = distanceFromTail >= SWITCH_MESSAGE_COUNT;
      }
      hasMore = Boolean(page.hasMore);
      before = messages[0]?.id;
    }
  } catch {
    return null;
  }

  if (owner && dispatch && older.length > 0) {
    dispatch({
      type: "olderMessages",
      threadId: ref.threadId,
      generation,
      ...(heldFrom ? { before: heldFrom } : {}),
      messages: older,
      hasMore,
    });
  }
  return found ? { message: found, olderThanSwitchWindow } : null;
}

export async function jumpToJobLine(
  ref: JobLineRef,
  entry: BotExchangeEntry,
  options: {
    bots: readonly Bot[];
    groups: readonly Group[];
    transcriptGeneration?: Readonly<Record<string, number>>;
    currentThreadId?: string;
    dispatch: ReturnType<typeof useOptionalStoreDispatch>;
    showThreads: boolean;
    onLocated?: () => void;
    onFallback?: () => void;
  },
): Promise<boolean> {
  const { bots, groups, transcriptGeneration, currentThreadId, dispatch, showThreads, onLocated, onFallback } = options;
  if (!dispatch) {
    onFallback?.();
    return false;
  }
  const owner = [...bots, ...groups].find((candidate) => candidate.threadId === ref.threadId);
  const located = await locateJobLineMessage(ref, owner, transcriptGeneration?.[ref.threadId] ?? 0, dispatch);
  if (!located) {
    onFallback?.();
    return false;
  }
  if (ref.threadId === currentThreadId) {
    onLocated?.();
    dispatch({ type: "focusMessage", threadId: ref.threadId, messageId: located.message.id });
    return true;
  }
  const ownerGroup = groups.find((candidate) =>
    candidate.threadId === ref.threadId || (candidate.tasks ?? []).some((task) => task.threadId === ref.threadId));
  const ownerBot = ownerGroup ? undefined : bots.find((candidate) =>
    candidate.threadId === ref.threadId || (candidate.tasks ?? []).some((task) => task.threadId === ref.threadId));
  let opened: boolean;
  if (ownerGroup && located.olderThanSwitchWindow) {
    dispatch({ type: "select", id: ownerGroup.id });
    if (ownerGroup.threadId !== ref.threadId) {
      dispatch({ type: "switchGroupTask", groupId: ownerGroup.id, threadId: ref.threadId, whole: true });
    }
    dispatch({ type: "revealThread", threadId: ref.threadId });
    opened = true;
  } else if (ownerBot && located.olderThanSwitchWindow) {
    if (showThreads || ownerBot.threadId === ref.threadId) dispatch({ type: "select", id: ownerBot.id });
    dispatch({ type: "switchTask", botId: ownerBot.id, threadId: ref.threadId, whole: true });
    dispatch({ type: "revealThread", threadId: ref.threadId });
    opened = true;
  } else {
    opened = openThread(
      dispatch,
      { botId: ownerBot?.id ?? entry.asker.botId ?? entry.helper.botId, threadId: ref.threadId },
      { bots: bots as Bot[], groups: groups as Group[] },
      showThreads,
    );
  }
  if (opened) {
    onLocated?.();
    dispatch({ type: "focusMessage", threadId: ref.threadId, messageId: located.message.id });
    return true;
  }
  onFallback?.();
  return false;
}

export function BotExchangeLine({ botId, threadId }: { botId?: string; threadId?: string }) {
  const { exchanges: all, clockOffset = 0, refresh } = use(BotExchangesContext);
  const open = use(OpenExchangeContext);
  const bots = useStoreSelector((state) => state.bots);
  const groups = useOptionalStoreSelector((state) => state.groups, EMPTY_GROUPS);
  const transcriptGeneration = useOptionalStoreSelector((state) => state.transcriptGeneration, EMPTY_GENERATIONS);
  const dispatch = useOptionalStoreDispatch();
  const showThreads = useShowThreads();
  const exchanges = useMemo(() => all.filter((entry) => !exchangeEnded(entry.state)), [all]);
  const endedWithProjection = useMemo(() => all.filter((entry) => exchangeEnded(entry.state) && hasJobProjection(entry)), [all]);
  const [expanded, setExpanded] = useState(false);
  const [openBriefs, setOpenBriefs] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedResults, setExpandedResults] = useState<ReadonlySet<string>>(() => new Set());
  const [showEndedInPopover, setShowEndedInPopover] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [revokedKeys, setRevokedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const panelId = useId();
  const serverNow = now + clockOffset;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const { ordered, duplicateIndex, uniqueHelpers, needsYouCount } = useMemo(() => {
    const helperBuckets = new Map<string, BotExchangeEntry[]>();
    for (const entry of exchanges) {
      const key = entry.helper.botId || entry.helper.name;
      const bucket = helperBuckets.get(key);
      if (bucket) bucket.push(entry);
      else helperBuckets.set(key, [entry]);
    }
    const dupIdx = new Map<string, number>();
    for (const bucket of helperBuckets.values()) {
      if (bucket.length < 2) continue;
      const byTime = [...bucket].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      byTime.forEach((entry, idx) => dupIdx.set(entry.id, idx + 1));
    }
    const sorted = [...exchanges].sort((a, b) => {
      const pa = isNeedsYou(a) ? 0 : 1;
      const pb = isNeedsYou(b) ? 0 : 1;
      return pa - pb || a.createdAt - b.createdAt;
    });
    const uniq: Array<{ botId: string; name: string }> = [];
    const seen = new Set<string>();
    let needsCount = 0;
    for (const entry of sorted) {
      if (isNeedsYou(entry)) needsCount += 1;
      const key = entry.helper.botId || entry.helper.name;
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push(entry.helper);
    }
    return { ordered: sorted, duplicateIndex: dupIdx, uniqueHelpers: uniq, needsYouCount: needsCount };
  }, [exchanges]);

  const botOf = (id: string | undefined) => (id ? bots.find((candidate) => candidate.id === id) : undefined);
  const activeExchanges = open ? ordered : [];
  const endedExchanges = open ? endedWithProjection : [];
  const effectiveThreadId = threadId ?? botOf(botId)?.threadId;

  // Collect active (unexpired, unrevoked) temporary grants linked to active exchanges or the current conversation.
  const matchedExchangeIds = new Set<string>();
  const seenGrantTaskKeys = new Set<string>();
  const matchedGrants: ActiveGrantItem[] = [];
  for (const entry of activeExchanges) {
    const helperBot = botOf(entry.helper.botId);
    const task = helperBot?.tasks?.find((item) => item.threadId === entry.threadId);
    const grant = task?.toolGrant;
    if (!task || !grant || grant.expiresAt <= now) continue;
    const taskKey = `${entry.helper.botId}:${task.threadId}`;
    const revokeKey = `${taskKey}:${grant.expiresAt}`;
    if (revokedKeys.has(revokeKey) || seenGrantTaskKeys.has(taskKey)) continue;
    seenGrantTaskKeys.add(taskKey);
    matchedExchangeIds.add(entry.id);
    matchedGrants.push({
      key: taskKey,
      revokeKey,
      botId: entry.helper.botId,
      helperName: entry.helper.name,
      task,
      grant,
      exchangeId: entry.id,
    });
  }

  const allExchangeTargets = new Map<string, string>();
  for (const entry of all) {
    allExchangeTargets.set(`${entry.helper.botId}:${entry.threadId}`, entry.helper.name);
  }

  const unmatchedGrants: ActiveGrantItem[] = [];
  for (const candidate of bots) {
    for (const task of candidate.tasks ?? []) {
      const grant = task.toolGrant;
      if (!grant || grant.expiresAt <= now) continue;
      const taskKey = `${candidate.id}:${task.threadId}`;
      const revokeKey = `${taskKey}:${grant.expiresAt}`;
      if (revokedKeys.has(revokeKey) || seenGrantTaskKeys.has(taskKey)) continue;
      const isCurrentTask = Boolean(botId && candidate.id === botId && effectiveThreadId && task.threadId === effectiveThreadId);
      const isOpenedByCurrent = Boolean(
        botId
        && task.openedBy?.botId === botId
        && (!task.openedBy.threadId || !effectiveThreadId || task.openedBy.threadId === effectiveThreadId),
      );
      const linkedHelperName = allExchangeTargets.get(taskKey);
      if (!isCurrentTask && !isOpenedByCurrent && !linkedHelperName) continue;
      seenGrantTaskKeys.add(taskKey);
      unmatchedGrants.push({
        key: taskKey,
        revokeKey,
        botId: candidate.id,
        helperName: linkedHelperName || candidate.name,
        task,
        grant,
      });
    }
  }
  unmatchedGrants.sort((a, b) => a.grant.expiresAt - b.grant.expiresAt || a.helperName.localeCompare(b.helperName) || a.key.localeCompare(b.key));

  const allGrants = [...matchedGrants, ...unmatchedGrants];
  const singleEntry = activeExchanges.length === 1 && allGrants.length === 0 ? activeExchanges[0]! : null;
  const singleHasExtras = Boolean(singleEntry && (singleEntry.brief || singleEntry.waitDetail || endedExchanges.length > 0));
  const isSingleExchangeOnly = Boolean(singleEntry);
  const isEndedOnly = activeExchanges.length === 0 && allGrants.length === 0 && endedExchanges.length > 0;
  const isCollapsedMode = activeExchanges.length >= 2 || allGrants.length > 0 || isEndedOnly;
  const isPanelOpen = (isCollapsedMode || singleHasExtras) && expanded;
  const hasLivePhase = activeExchanges.some((entry) => entry.phaseStartedAt !== undefined);

  // Gently fold expanded details on the same render whenever active tasks finish.
  const activeSignature = activeExchanges.map((entry) => entry.id).join(",");
  const [seenActiveSig, setSeenActiveSig] = useState(activeSignature);
  if (seenActiveSig !== activeSignature) {
    setSeenActiveSig(activeSignature);
    const prevIds = seenActiveSig.split(",").filter(Boolean);
    const nextSet = new Set(activeSignature.split(",").filter(Boolean));
    if (prevIds.some((id) => !nextSet.has(id))) {
      setExpanded(false);
      setOpenBriefs(new Set());
      setExpandedResults(new Set());
      setShowEndedInPopover(false);
    }
  }

  useEffect(() => {
    if (expanded && !isCollapsedMode && !singleHasExtras) {
      setExpanded(false);
    }
  }, [expanded, isCollapsedMode, singleHasExtras]);

  useEffect(() => {
    if (!hasLivePhase) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasLivePhase]);

  useEffect(() => {
    if (!isPanelOpen || activeExchanges.length === 0 || hasLivePhase) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [isPanelOpen, activeExchanges.length, hasLivePhase]);

  const nextGrantTickMs = allGrants.reduce<number | null>((soonest, item) => {
    const remaining = item.grant.expiresAt - now;
    if (remaining <= 0) return 0;
    const wait = (remaining - 1) % 60_000 + 1;
    return soonest === null ? wait : Math.min(soonest, wait);
  }, null);

  useEffect(() => {
    if (nextGrantTickMs === null) return;
    const update = () => setNow(Date.now());
    const timer = setTimeout(update, nextGrantTickMs);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [nextGrantTickMs, now]);

  useEffect(() => {
    if (!isPanelOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && containerRef.current?.contains(target)) return;
      setExpanded(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isPanelOpen]);

  if (!activeExchanges.length && !allGrants.length && !endedExchanges.length) return null;

  const openEntry = (entry: BotExchangeEntry) => {
    if (!open) return;
    const asker = botOf(entry.asker.botId);
    const helper = botOf(entry.helper.botId);
    setExpanded(false);
    open({
      id: entry.id,
      threadId: entry.requestRef?.threadId ?? entry.threadId,
      asker: { botId: entry.asker.botId ?? "", name: entry.asker.name, color: asker?.color },
      helper: { botId: entry.helper.botId, name: entry.helper.name, color: helper?.color },
    });
  };

  const toggleBrief = (id: string) => {
    setOpenBriefs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const jumpResult = (entry: BotExchangeEntry) => {
    if (!entry.resultRef) {
      setExpandedResults((prev) => new Set(prev).add(entry.id));
      return;
    }
    void jumpToJobLine(entry.resultRef, entry, {
      bots,
      groups,
      transcriptGeneration,
      currentThreadId: effectiveThreadId,
      dispatch,
      showThreads,
      onLocated: () => {
        if (mountedRef.current) setExpanded(false);
      },
      onFallback: () => {
        if (!mountedRef.current) return;
        setExpandedResults((prev) => new Set(prev).add(entry.id));
      },
    });
  };

  const handleGrantRevoked = (revokeKey: string) => {
    setRevokedKeys((prev) => {
      if (prev.has(revokeKey)) return prev;
      const next = new Set(prev);
      next.add(revokeKey);
      return next;
    });
  };

  const renderEndedRow = (entry: BotExchangeEntry) => {
    const helper = botOf(entry.helper.botId);
    const shortStatus = endedShortState(entry);
    const duration = formatCompactElapsed(exchangePhaseElapsedMs(entry, serverNow));
    const briefOpen = openBriefs.has(entry.id);
    const resultFallbackOpen = expandedResults.has(entry.id);
    return (
      <div
        key={entry.id}
        data-bot-exchange-ended={entry.id}
        data-state={entry.state}
        className="flex flex-col gap-1.5 rounded-[10px] px-2.5 py-2 text-start text-[13px] leading-[18px] text-ink"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <Face bot={helper} name={entry.helper.name} size={18} />
            <span dir="auto" className="min-w-0 truncate font-medium">{entry.helper.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-[12px] tabular-nums text-ink-secondary">
            <span>{shortStatus}</span>
            <span aria-hidden="true" className="text-ink-tertiary">·</span>
            <span data-bot-exchange-elapsed className="text-ink-tertiary">{duration}</span>
          </span>
        </div>
        {!resultFallbackOpen && entry.outcomeDetail && (
          <p dir="auto" className="line-clamp-2 text-[12px] leading-4 text-ink-tertiary">{entry.outcomeDetail}</p>
        )}
        {!resultFallbackOpen && entry.result && (
          <p dir="auto" className="line-clamp-2 text-[12px] leading-4 text-ink-secondary">{entry.result}</p>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.brief && (
            <button
              type="button"
              data-bot-exchange-brief-toggle={entry.id}
              aria-expanded={briefOpen}
              onClick={() => toggleBrief(entry.id)}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-ink/[0.06] px-2 text-[11px] font-medium text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.1] hover:text-ink motion-reduce:transition-none"
            >
              <FileText size={11} aria-hidden="true" />
              <span>{briefOpen ? t("chat.botExchange.hideBrief") : t("chat.botExchange.brief")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => openEntry(entry)}
            className="inline-flex h-6 items-center gap-1 rounded-full bg-ink/[0.06] px-2 text-[11px] font-medium text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.1] hover:text-ink motion-reduce:transition-none"
          >
            <span>{t("chat.botExchange.openExchange")}</span>
          </button>
          {entry.resultRef && (
            <button
              type="button"
              data-bot-exchange-jump-result={entry.id}
              onClick={() => jumpResult(entry)}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-ink/[0.06] px-2 text-[11px] font-medium text-ink transition-colors duration-[120ms] hover:bg-ink/[0.1] motion-reduce:transition-none"
            >
              <CornerDownRight size={11} aria-hidden="true" />
              <span>{t("chat.botExchange.jumpResult")}</span>
            </button>
          )}
        </div>
        {resultFallbackOpen && (
          <div
            data-bot-exchange-result-fallback={entry.id}
            dir="auto"
            className="max-h-36 overflow-y-auto rounded-lg bg-ink/[0.04] px-2.5 py-1.5 text-[12px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary"
          >
            <div className="mb-1 text-[11px] font-medium text-ink-tertiary">{t("chat.botExchange.resultLabel")}</div>
            {entry.result ? (
              <p className="text-ink">{entry.result}</p>
            ) : entry.outcomeDetail ? (
              <p className="text-ink-secondary">{entry.outcomeDetail}</p>
            ) : (
              <p className="text-ink-secondary">{t("chat.botExchange.resultNotLoaded")}</p>
            )}
            {entry.result && entry.outcomeDetail && entry.outcomeDetail !== entry.result && (
              <p className="mt-1 text-ink-tertiary">{entry.outcomeDetail}</p>
            )}
          </div>
        )}
        {briefOpen && entry.brief && (
          <div
            data-bot-exchange-brief={entry.id}
            dir="auto"
            className="max-h-36 overflow-y-auto rounded-lg bg-ink/[0.04] px-2.5 py-1.5 text-[12px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary"
          >
            {entry.brief}
          </div>
        )}
      </div>
    );
  };

  const hasSharedQuestions = activeExchanges.some((entry) => Boolean(entry.questionRefs?.length));
  const sharedQuestions = hasSharedQuestions ? (
    <SharedQuestionTray
      exchanges={activeExchanges}
      currentThreadId={effectiveThreadId}
      onOpenExchange={openEntry}
      onRefreshJob={refresh}
    />
  ) : null;

  if (isSingleExchangeOnly && singleEntry) {
    const entry = singleEntry;
    const asker = botOf(entry.asker.botId);
    const helper = botOf(entry.helper.botId);
    const showAsker = shouldShowAsker(entry, botId);
    const label = showAsker
      ? t("chat.botExchange.open", { asker: entry.asker.name, helper: entry.helper.name })
      : t("chat.botExchange.openHelper", { helper: entry.helper.name });
    const state = lineState(entry);
    const liveDuration = entry.phaseStartedAt !== undefined
      ? formatCompactElapsed(exchangePhaseElapsedMs(entry, serverNow))
      : null;
    const titleParts = [
      showAsker ? `${entry.asker.name} ⇄ ${entry.helper.name}` : entry.helper.name,
      state,
      ...(liveDuration ? [liveDuration] : []),
      ...(entry.waitDetail ? [entry.waitDetail] : []),
    ];
    const title = titleParts.join(" · ");
    const briefOpen = openBriefs.has(entry.id);
    return (
      <>
        {sharedQuestions}
        <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-3 mb-2 flex flex-wrap justify-center gap-1 sm:mx-5">
        {isPanelOpen && singleHasExtras && (
          <div
            id={panelId}
            data-bot-exchange-popover
            role="region"
            aria-label={title}
            className="popover-surface pointer-events-auto absolute bottom-full start-0 end-0 z-20 mx-auto mb-1.5 max-h-[min(40dvh,320px)] max-w-[480px] overflow-y-auto rounded-[16px] border-[0.5px] border-ink/10 bg-menu p-2 shadow-(--shadow-float)"
          >
            {entry.waitDetail && (
              <p data-bot-exchange-wait-detail={entry.id} dir="auto" className="mb-1.5 px-1 text-[12px] leading-4 text-ink-secondary">
                {entry.waitDetail}
              </p>
            )}
            {entry.brief && (
              <div className="px-1">
                <button
                  type="button"
                  data-bot-exchange-brief-toggle={entry.id}
                  aria-expanded={briefOpen}
                  onClick={() => toggleBrief(entry.id)}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-ink/[0.06] px-2 text-[11px] font-medium text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.1] hover:text-ink motion-reduce:transition-none"
                >
                  <FileText size={11} aria-hidden="true" />
                  <span>{briefOpen ? t("chat.botExchange.hideBrief") : t("chat.botExchange.brief")}</span>
                </button>
                {briefOpen && (
                  <div
                    data-bot-exchange-brief={entry.id}
                    dir="auto"
                    className="mt-1.5 max-h-36 overflow-y-auto rounded-lg bg-ink/[0.04] px-2.5 py-1.5 text-[12px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary"
                  >
                    {entry.brief}
                  </div>
                )}
              </div>
            )}
            {endedExchanges.length > 0 && (
              <div className={cn("flex flex-col gap-0.5", (entry.waitDetail || entry.brief) && "mt-2 border-t border-ink/8 pt-1.5")}>
                <button
                  type="button"
                  data-bot-exchange-ended-toggle
                  aria-expanded={showEndedInPopover}
                  onClick={() => setShowEndedInPopover((prev) => !prev)}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-[11px] font-medium text-ink-tertiary hover:bg-menu-hover hover:text-ink-secondary"
                >
                  <span>{t("chat.botExchange.endedSection", { count: endedExchanges.length })}</span>
                  <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform duration-150 motion-reduce:transition-none", showEndedInPopover && "rotate-180")} />
                </button>
                {showEndedInPopover && endedExchanges.map(renderEndedRow)}
              </div>
            )}
          </div>
        )}
        <div className="pointer-events-auto flex max-w-full items-center gap-1">
          <button
            type="button"
            data-bot-exchange={entry.id}
            data-state={entry.state}
            aria-label={`${label} · ${state}`}
            title={title}
            onClick={() => openEntry(entry)}
            className={cn(
              "flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-1.5 pe-3 text-[13px] leading-[18px] text-ink",
              ELEVATED_FLOAT,
              ELEVATED_TINT,
            )}
          >
            {showAsker && (
              <>
                <Face bot={asker} name={entry.asker.name} />
                <span dir="auto" className="min-w-0 max-w-[160px] truncate font-medium">{entry.asker.name}</span>
                <ArrowLeftRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
              </>
            )}
            <Face bot={helper} name={entry.helper.name} />
            <span dir="auto" className="min-w-0 max-w-[160px] truncate font-medium">{entry.helper.name}</span>
            <span aria-hidden="true" className="shrink-0 text-ink-tertiary">·</span>
            <span className={cn("shrink-0 tabular-nums", (entry.state === "waiting" || entry.waitReason) && "max-w-[50%] truncate",
              isNeedsYou(entry) ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
            {liveDuration !== null && (
              <>
                <span aria-hidden="true" className="shrink-0 text-ink-tertiary">·</span>
                <span data-bot-exchange-elapsed className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{liveDuration}</span>
              </>
            )}
          </button>
          {singleHasExtras && (
            <button
              type="button"
              data-bot-exchange-details-toggle
              aria-expanded={isPanelOpen}
              aria-controls={isPanelOpen ? panelId : undefined}
              aria-label={t("chat.botExchange.brief")}
              title={t("chat.botExchange.brief")}
              onClick={() => { if (!expanded) setNow(Date.now()); setExpanded((prev) => !prev); }}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:text-ink",
                ELEVATED_FLOAT,
                ELEVATED_TINT,
              )}
            >
              <ChevronDown size={14} aria-hidden="true" className={cn("transition-transform duration-150 motion-reduce:transition-none", isPanelOpen && "rotate-180")} />
            </button>
          )}
        </div>
      </div>
      </>
    );
  }

  if (isEndedOnly) {
    const first = endedExchanges[0]!;
    const singleEnded = endedExchanges.length === 1;
    const endedNames: string[] = [];
    const seenEndedName = new Set<string>();
    for (const item of endedExchanges) {
      if (seenEndedName.has(item.helper.name)) continue;
      seenEndedName.add(item.helper.name);
      endedNames.push(item.helper.name);
    }
    const endedSummary = singleEnded
      ? `${first.helper.name} · ${endedShortState(first)} · ${formatCompactElapsed(exchangePhaseElapsedMs(first, serverNow))}`
      : t("chat.botExchange.endedSummary", { count: endedExchanges.length, names: formatNamePair(endedNames) });
    return (
      <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-3 mb-2 flex flex-wrap justify-center gap-1 sm:mx-5">
        {isPanelOpen && (
          <div
            id={panelId}
            data-bot-exchange-popover
            role="region"
            aria-label={endedSummary}
            className="popover-surface pointer-events-auto absolute bottom-full start-0 end-0 z-20 mx-auto mb-1.5 max-h-[min(40dvh,320px)] max-w-[480px] overflow-y-auto rounded-[16px] border-[0.5px] border-ink/10 bg-menu p-1.5 shadow-(--shadow-float)"
          >
            <div className="flex flex-col divide-y divide-ink/8">
              {endedExchanges.map(renderEndedRow)}
            </div>
          </div>
        )}
        <button
          type="button"
          data-bot-exchange-ended-summary
          aria-expanded={isPanelOpen}
          aria-haspopup="true"
          aria-controls={isPanelOpen ? panelId : undefined}
          title={endedSummary}
          onClick={() => setExpanded((prev) => !prev)}
          className={cn(
            "pointer-events-auto inline-flex h-8 max-w-full items-center gap-1.5 rounded-full ps-2 pe-2.5 text-[12px] leading-4 text-ink-secondary hover:text-ink",
            ELEVATED_FLOAT,
            ELEVATED_TINT,
          )}
        >
          <Face bot={botOf(first.helper.botId)} name={first.helper.name} size={16} />
          <span dir="auto" className="min-w-0 truncate tabular-nums">{endedSummary}</span>
          <ChevronDown
            size={13}
            aria-hidden="true"
            className={cn("shrink-0 text-ink-tertiary transition-transform duration-150 motion-reduce:transition-none", isPanelOpen && "rotate-180")}
          />
        </button>
      </div>
    );
  }

  const hasExchanges = activeExchanges.length > 0;
  const hasGrants = allGrants.length > 0;

  const uniqueGrantNames: string[] = [];
  const seenGrantName = new Set<string>();
  for (const item of allGrants) {
    if (!item.helperName || seenGrantName.has(item.helperName)) continue;
    seenGrantName.add(item.helperName);
    uniqueGrantNames.push(item.helperName);
  }

  const namesText = formatNamePair(uniqueHelpers.map((helper) => helper.name));
  const grantNamesText = formatNamePair(uniqueGrantNames);

  const summaryText = hasExchanges
    ? needsYouCount > 0
      ? t("chat.botExchange.summaryNeedsYou", { needsCount: needsYouCount, total: activeExchanges.length })
      : t("chat.botExchange.summary", { count: activeExchanges.length, names: namesText })
    : grantNamesText
      ? t("chat.grant.summaryOnly", { count: allGrants.length, names: grantNamesText })
      : t("chat.grant.summaryOnlyCount", { count: allGrants.length });

  const grantBadgeText = hasExchanges && hasGrants ? t("chat.grant.pillCount", { count: allGrants.length }) : null;
  const summaryTitle = grantBadgeText ? `${summaryText} · ${grantBadgeText}` : summaryText;
  const stackedAvatars = uniqueHelpers.slice(0, 3);

  return (
    <>
      {sharedQuestions}
      <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-3 mb-2 flex flex-wrap justify-center gap-1 sm:mx-5">
      {isPanelOpen && (
        <div
          id={panelId}
          data-bot-exchange-popover
          role="region"
          aria-label={summaryTitle}
          className="popover-surface pointer-events-auto absolute bottom-full left-0 right-0 z-20 mx-auto mb-1.5 max-h-[min(40dvh,320px)] max-w-[480px] overflow-y-auto rounded-[16px] border-[0.5px] border-ink/10 bg-menu p-1.5 shadow-(--shadow-float)"
        >
          {hasExchanges && (
            <div className="flex flex-col gap-0.5">
              {activeExchanges.map((entry) => {
                const asker = botOf(entry.asker.botId);
                const helper = botOf(entry.helper.botId);
                const showAsker = shouldShowAsker(entry, botId);
                const dupNum = duplicateIndex.get(entry.id);
                const state = lineState(entry);
                const elapsed = t("chat.botExchange.elapsed", { duration: formatCompactElapsed(exchangePhaseElapsedMs(entry, serverNow)) });
                const helperLabel = dupNum !== undefined ? `${entry.helper.name} #${dupNum}` : entry.helper.name;
                const label = showAsker
                  ? t("chat.botExchange.open", { asker: entry.asker.name, helper: helperLabel })
                  : t("chat.botExchange.openHelper", { helper: helperLabel });
                const title = showAsker
                  ? `${entry.asker.name} ⇄ ${helperLabel} · ${state} · ${elapsed}`
                  : `${helperLabel} · ${state} · ${elapsed}`;
                const hasMatchedGrant = matchedExchangeIds.has(entry.id);
                const briefOpen = openBriefs.has(entry.id);
                return (
                  <div key={entry.id} className="flex flex-col">
                    <button
                      type="button"
                      data-bot-exchange={entry.id}
                      data-state={entry.state}
                      aria-label={`${label} · ${state}`}
                      title={title}
                      onClick={() => openEntry(entry)}
                      className={cn(
                        "flex min-h-[40px] w-full flex-col justify-center gap-0.5 rounded-[10px] px-2.5 py-1.5 text-start text-[13px] leading-[18px] text-ink transition-colors duration-100 hover:bg-menu-hover motion-reduce:transition-none",
                        isNeedsYou(entry) &&
                          "bg-[color-mix(in_srgb,var(--color-menu),var(--color-warning)_12%)] hover:bg-[color-mix(in_srgb,var(--color-menu),var(--color-warning)_18%)]",
                      )}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          {showAsker && (
                            <>
                              <Face bot={asker} name={entry.asker.name} size={18} />
                              <span dir="auto" className="min-w-0 max-w-[96px] truncate text-ink-secondary">{entry.asker.name}</span>
                              <ArrowLeftRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                            </>
                          )}
                          <Face bot={helper} name={entry.helper.name} size={20} />
                          <span dir="auto" className="min-w-0 truncate font-medium">{entry.helper.name}</span>
                          {dupNum !== undefined && (
                            <span className="shrink-0 rounded bg-ink/[0.07] px-1 py-0.5 text-[11px] font-medium leading-none tabular-nums text-ink-secondary">
                              #{dupNum}
                            </span>
                          )}
                          {hasMatchedGrant && (
                            <Clock3 size={12} aria-hidden="true" className="shrink-0 text-warning/80" />
                          )}
                        </span>
                        <span className={cn("flex shrink-0 items-center gap-1.5 text-[12px] tabular-nums", (entry.state === "waiting" || entry.waitReason) && "max-w-[55%]")}>
                          {isNeedsYou(entry) && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />}
                          <span className={cn((entry.state === "waiting" || entry.waitReason) ? "min-w-0 truncate" : "shrink-0",
                            isNeedsYou(entry) ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
                          <span aria-hidden="true" className="text-ink-tertiary">·</span>
                          <span data-bot-exchange-elapsed className="shrink-0 text-ink-tertiary">{elapsed}</span>
                        </span>
                      </span>
                      {entry.waitDetail && (
                        <span data-bot-exchange-wait-detail={entry.id} dir="auto" className="w-full truncate ps-6 text-[12px] leading-4 text-ink-tertiary">
                          {entry.waitDetail}
                        </span>
                      )}
                    </button>
                    {entry.brief && (
                      <div className="ps-8 pe-2.5 pb-1">
                        <button
                          type="button"
                          data-bot-exchange-brief-toggle={entry.id}
                          aria-expanded={briefOpen}
                          onClick={() => toggleBrief(entry.id)}
                          className="inline-flex h-6 items-center gap-1 rounded-full bg-ink/[0.05] px-2 text-[11px] font-medium text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.09] hover:text-ink motion-reduce:transition-none"
                        >
                          <FileText size={11} aria-hidden="true" />
                          <span>{briefOpen ? t("chat.botExchange.hideBrief") : t("chat.botExchange.brief")}</span>
                        </button>
                        {briefOpen && (
                          <div
                            data-bot-exchange-brief={entry.id}
                            dir="auto"
                            className="mt-1 max-h-32 overflow-y-auto rounded-lg bg-ink/[0.04] px-2.5 py-1.5 text-[12px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary"
                          >
                            {entry.brief}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {endedExchanges.length > 0 && (
            <div className={cn("flex flex-col gap-0.5", hasExchanges && "mt-1 border-t border-ink/8 pt-1")}>
              <button
                type="button"
                data-bot-exchange-ended-toggle
                aria-expanded={showEndedInPopover}
                onClick={() => setShowEndedInPopover((prev) => !prev)}
                className="flex w-full items-center justify-between rounded-md px-2.5 py-1 text-[11px] font-medium text-ink-tertiary hover:bg-menu-hover hover:text-ink-secondary"
              >
                <span>{t("chat.botExchange.endedSection", { count: endedExchanges.length })}</span>
                <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform duration-150 motion-reduce:transition-none", showEndedInPopover && "rotate-180")} />
              </button>
              {showEndedInPopover && endedExchanges.map(renderEndedRow)}
            </div>
          )}

          {hasGrants && (
            <div
              data-tool-grants-section
              className={cn("flex flex-col gap-0.5", (hasExchanges || endedExchanges.length > 0) && "mt-1 border-t border-ink/8 pt-1")}
            >
              <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium leading-4 text-ink-tertiary">
                <span className="inline-flex items-center gap-1">
                  <Clock3 size={12} aria-hidden="true" className="shrink-0 text-warning" />
                  <span>{t("chat.grant.sectionTitle")}</span>
                </span>
                <span className="tabular-nums">{allGrants.length}</span>
              </div>
              {allGrants.map((item) => (
                <TemporaryToolGrant
                  key={item.key}
                  embedded
                  botId={item.botId}
                  task={item.task}
                  helperName={item.helperName}
                  now={now}
                  onRevoked={() => handleGrantRevoked(item.revokeKey)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        data-bot-exchange-summary
        data-needs-you={hasExchanges && needsYouCount > 0 ? "true" : undefined}
        data-has-grants={hasGrants ? "true" : undefined}
        aria-expanded={isPanelOpen}
        aria-haspopup="true"
        aria-controls={isPanelOpen ? panelId : undefined}
        title={summaryTitle}
        onClick={() => { if (!expanded) setNow(Date.now()); setExpanded((prev) => !prev); }}
        className={cn(
          "pointer-events-auto inline-flex min-h-[38px] max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-[13px] leading-[18px] text-ink",
          ELEVATED_FLOAT,
          hasExchanges && needsYouCount > 0
            ? "ring-1 ring-warning/60 bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_14%)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_22%)] motion-reduce:transition-none"
            : ELEVATED_TINT,
        )}
      >
        {hasExchanges ? (
          <>
            {needsYouCount > 0 && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />}
            <span aria-hidden="true" className="flex shrink-0 items-center -space-x-1.5">
              {stackedAvatars.map((helper) => (
                <span key={helper.botId || helper.name} className="inline-flex rounded-full ring-2 ring-composer">
                  <Face bot={botOf(helper.botId)} name={helper.name} size={18} />
                </span>
              ))}
            </span>
          </>
        ) : (
          <Clock3 size={14} aria-hidden="true" className="shrink-0 text-warning" />
        )}
        <span dir="auto" className={cn("min-w-0 truncate tabular-nums", hasExchanges && needsYouCount > 0 && "font-medium")}>
          {summaryText}
        </span>
        {grantBadgeText && (
          <span
            data-bot-exchange-grants-badge
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ink/[0.06] px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums text-ink-secondary"
          >
            <Clock3 size={11} aria-hidden="true" className="shrink-0 text-warning" />
            <span>{grantBadgeText}</span>
          </span>
        )}
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={cn("shrink-0 text-ink-tertiary transition-transform duration-150 motion-reduce:transition-none", isPanelOpen && "rotate-180")}
        />
      </button>
    </div>
    </>
  );
}

function Face({ bot, name, size = 20 }: { bot: Bot | undefined; name: string; size?: number }) {
  if (bot) return <BotAvatar bot={bot} state="happy" size={size} animated={false} />;
  return <InitialsAvatar initials={name.slice(0, 1).toUpperCase()} size={size} />;
}

function statusText(entry: BotExchangeEntry, now: number): string {
  const names = { asker: entry.asker.name, helper: entry.helper.name };
  switch (entry.state) {
    case "asking": return entry.waitDetail ? `${t("chat.botExchange.status.asking", names)} · ${entry.waitDetail}` : t("chat.botExchange.status.asking", names);
    case "waiting": {
      const base = entry.waitReason === "requester"
        ? `${entry.helper.name} · ${t("chat.botExchange.wait.requester")}`
        : t("chat.botExchange.status.waitingForResult", names);
      return entry.waitDetail ? `${base} · ${entry.waitDetail}` : base;
    }
    case "working": {
      const base = entry.waitReason === "computer" ? `${entry.helper.name} · ${t("chat.botExchange.wait.computer")}`
        : entry.waitReason === "resume" ? `${entry.helper.name} · ${t("chat.botExchange.wait.resume")}`
        : t("chat.botExchange.status.working", names);
      return entry.waitDetail ? `${base} · ${entry.waitDetail}` : base;
    }
    case "needs-you": return entry.waitReason === "requester"
      ? `${entry.helper.name} · ${t("chat.botExchange.wait.requester")}`
      : t("chat.botExchange.status.needsYou", names);
    case "answered": return t("chat.botExchange.status.answered", { ...names, duration: took(entry, now) });
    case "stopped": {
      if (entry.stoppedBy?.kind === "chief") {
        const chief = entry.stoppedBy.botName || t("chat.botExchange.teammate");
        const base = entry.stoppedBy.intervened
          ? t("chat.botExchange.status.intervenedByChief", { chief, duration: took(entry, now) })
          : t("chat.botExchange.status.interruptedByChief", { chief, duration: took(entry, now) });
        return entry.stoppedBy.reason ? `${base} · ${entry.stoppedBy.reason}` : base;
      }
      return t("chat.botExchange.status.stopped", { duration: took(entry, now) });
    }
    case "expired": return t("chat.botExchange.status.expired", { duration: took(entry, now) });
    case "failed": {
      const base = entry.outcome === "stalled"
        ? t("chat.botExchange.status.stalled", names)
        : t("chat.botExchange.status.failed", names);
      return entry.outcomeDetail ? `${base} · ${entry.outcomeDetail}` : base;
    }
  }
}

/** Under an opened exchange: how it stands, live phase timer, Stop while running, or Jump to result once ended. */
export function BotExchangeStatus({ id, onJumpResult }: { id: string; onJumpResult?: (entry: BotExchangeEntry) => void }) {
  const { exchanges, stop, clockOffset = 0 } = use(BotExchangesContext);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const entry = exchanges.find((candidate) => candidate.id === id);
  const livePhase = Boolean(entry && !exchangeEnded(entry.state) && entry.phaseStartedAt !== undefined);

  useEffect(() => {
    if (!livePhase) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [livePhase]);

  if (!entry) return null;
  const serverNow = now + clockOffset;
  const stoppable = !exchangeEnded(entry.state);
  const label = statusText(entry, serverNow);
  const liveElapsed = livePhase ? formatCompactElapsed(exchangePhaseElapsedMs(entry, serverNow)) : null;

  const stopNow = async () => {
    setStopping(true);
    setError(null);
    try {
      await stop(entry.id);
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0;
      setError(status === 403 ? t("chat.botExchange.notYours") : status === 404 ? t("chat.botExchange.gone") : t("chat.botExchange.stopFailed"));
    } finally {
      setStopping(false);
    }
  };
  return (
    <div
      data-bot-exchange-status={entry.state}
      data-stopped-by={entry.stoppedBy?.kind}
      className="chat-column mx-auto flex w-full items-center gap-3 px-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pt-2"
    >
      <div className="min-w-0 flex-1">
        <p role="status" dir="auto" className="flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary" title={label}>
          <span className="min-w-0 truncate">{label}</span>
          {liveElapsed !== null && (
            <span data-bot-exchange-elapsed className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">· {liveElapsed}</span>
          )}
        </p>
        {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      </div>
      {!stoppable && entry.resultRef && onJumpResult && (
        <button
          type="button"
          data-bot-exchange-jump-result={entry.id}
          onClick={() => onJumpResult(entry)}
          className="ui-button ui-button-pill shrink-0"
        >
          <CornerDownRight size={13} aria-hidden="true" />
          {t("chat.botExchange.jumpResult")}
        </button>
      )}
      {stoppable && (
        <button type="button" data-bot-exchange-stop onClick={stopNow} disabled={stopping}
          className="ui-button ui-button-pill shrink-0">
          <Square size={12} aria-hidden="true" className="fill-current" />
          {stopping ? t("chat.botExchange.stopping") : t("chat.stop")}
        </button>
      )}
    </div>
  );
}
