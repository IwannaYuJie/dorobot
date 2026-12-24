// The bots' exchanges for the person's request: a line over the message box while they work; an ended one leaves it.
import { use, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, ChevronDown, Clock3, Square } from "lucide-react";
import { TemporaryToolGrant } from "./TemporaryToolGrant";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_TINT } from "./elevated";
import { OpenExchangeContext } from "./HandoffExchange";
import { exchangeEnded, type BotExchangeEntry } from "@/lib/bot-exchanges";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { BotExchangesContext } from "@/lib/use-bot-exchanges";
import { formatDuration } from "@/lib/usage-trace";
import { ApiError } from "@/state/api";
import type { Bot, Task } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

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
  formatDuration(Math.max(1, Math.round(((entry.finishedAt ?? now) - entry.createdAt) / 1_000)) * 1_000);

function formatCompactElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1_000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function formatNamePair(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return t("chat.botExchange.summaryPair", { first: names[0]!, second: names[1]! });
  return t("chat.botExchange.summaryPairMore", { first: names[0]!, second: names[1]! });
}

function lineState(entry: BotExchangeEntry): string {
  if (entry.state === "asking") return t("chat.botExchange.asking");
  if (entry.state === "waiting") return t("chat.botExchange.waitingForResult");
  return entry.state === "needs-you" ? t("chat.botExchange.needsYou") : t("chat.botExchange.working");
}

function shouldShowAsker(entry: BotExchangeEntry, currentBotId?: string): boolean {
  return Boolean(entry.asker.botId && entry.asker.botId !== currentBotId);
}

export function BotExchangeLine({ botId, threadId }: { botId?: string; threadId?: string }) {
  const { exchanges: all } = use(BotExchangesContext);
  const open = use(OpenExchangeContext);
  const bots = useStoreSelector((state) => state.bots);
  const exchanges = useMemo(() => all.filter((entry) => !exchangeEnded(entry.state)), [all]);
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [revokedKeys, setRevokedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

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
      const pa = a.state === "needs-you" ? 0 : 1;
      const pb = b.state === "needs-you" ? 0 : 1;
      return pa - pb || a.createdAt - b.createdAt;
    });
    const uniq: Array<{ botId: string; name: string }> = [];
    const seen = new Set<string>();
    let needsCount = 0;
    for (const entry of sorted) {
      if (entry.state === "needs-you") needsCount += 1;
      const key = entry.helper.botId || entry.helper.name;
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push(entry.helper);
    }
    return { ordered: sorted, duplicateIndex: dupIdx, uniqueHelpers: uniq, needsYouCount: needsCount };
  }, [exchanges]);

  const botOf = (id: string | undefined) => (id ? bots.find((candidate) => candidate.id === id) : undefined);
  const activeExchanges = open ? ordered : [];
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
  const isSingleExchangeOnly = activeExchanges.length === 1 && allGrants.length === 0;
  const isCollapsedMode = activeExchanges.length >= 2 || allGrants.length > 0;
  const isPanelOpen = isCollapsedMode && expanded;

  useEffect(() => {
    if (expanded && (isSingleExchangeOnly || (activeExchanges.length === 0 && allGrants.length === 0))) {
      setExpanded(false);
    }
  }, [expanded, isSingleExchangeOnly, activeExchanges.length, allGrants.length]);

  useEffect(() => {
    if (!isPanelOpen || activeExchanges.length === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [isPanelOpen, activeExchanges.length]);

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

  if (!activeExchanges.length && !allGrants.length) return null;

  const openEntry = (entry: BotExchangeEntry) => {
    if (!open) return;
    const asker = botOf(entry.asker.botId);
    const helper = botOf(entry.helper.botId);
    setExpanded(false);
    open({
      id: entry.id,
      threadId: entry.threadId,
      asker: { botId: entry.asker.botId ?? "", name: entry.asker.name, color: asker?.color },
      helper: { botId: entry.helper.botId, name: entry.helper.name, color: helper?.color },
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

  if (isSingleExchangeOnly) {
    const entry = activeExchanges[0]!;
    const asker = botOf(entry.asker.botId);
    const helper = botOf(entry.helper.botId);
    const showAsker = shouldShowAsker(entry, botId);
    const label = showAsker
      ? t("chat.botExchange.open", { asker: entry.asker.name, helper: entry.helper.name })
      : t("chat.botExchange.openHelper", { helper: entry.helper.name });
    const state = lineState(entry);
    const title = showAsker
      ? `${entry.asker.name} ⇄ ${entry.helper.name} · ${state}`
      : `${entry.helper.name} · ${state}`;
    return (
      <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-3 mb-2 flex flex-wrap justify-center gap-1 sm:mx-5">
        <button
          type="button"
          data-bot-exchange={entry.id}
          data-state={entry.state}
          aria-label={`${label} · ${state}`}
          title={title}
          onClick={() => openEntry(entry)}
          className={cn(
            "pointer-events-auto flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-1.5 pe-3 text-[13px] leading-[18px] text-ink",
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
          <span className={cn("shrink-0 tabular-nums", entry.state === "waiting" && "max-w-[50%] truncate",
            entry.state === "needs-you" ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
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
                const elapsed = t("chat.botExchange.elapsed", { duration: formatCompactElapsed(Math.max(0, now - entry.createdAt)) });
                const helperLabel = dupNum !== undefined ? `${entry.helper.name} #${dupNum}` : entry.helper.name;
                const label = showAsker
                  ? t("chat.botExchange.open", { asker: entry.asker.name, helper: helperLabel })
                  : t("chat.botExchange.openHelper", { helper: helperLabel });
                const title = showAsker
                  ? `${entry.asker.name} ⇄ ${helperLabel} · ${state} · ${elapsed}`
                  : `${helperLabel} · ${state} · ${elapsed}`;
                const hasMatchedGrant = matchedExchangeIds.has(entry.id);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-bot-exchange={entry.id}
                    data-state={entry.state}
                    aria-label={`${label} · ${state}`}
                    title={title}
                    onClick={() => openEntry(entry)}
                    className={cn(
                      "flex min-h-[40px] w-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-start text-[13px] leading-[18px] text-ink transition-colors duration-100 hover:bg-menu-hover",
                      entry.state === "needs-you" &&
                        "bg-[color-mix(in_srgb,var(--color-menu),var(--color-warning)_12%)] hover:bg-[color-mix(in_srgb,var(--color-menu),var(--color-warning)_18%)]",
                    )}
                  >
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
                    <span className={cn("flex shrink-0 items-center gap-1.5 text-[12px] tabular-nums", entry.state === "waiting" && "max-w-[55%]")}>
                      {entry.state === "needs-you" && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />}
                      <span className={cn(entry.state === "waiting" ? "min-w-0 truncate" : "shrink-0",
                        entry.state === "needs-you" ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
                      <span aria-hidden="true" className="text-ink-tertiary">·</span>
                      <span data-bot-exchange-elapsed className="shrink-0 text-ink-tertiary">{elapsed}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {hasGrants && (
            <div
              data-tool-grants-section
              className={cn("flex flex-col gap-0.5", hasExchanges && "mt-1 border-t border-ink/8 pt-1")}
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
            ? "ring-1 ring-warning/60 bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_14%)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_22%)]"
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
          className={cn("shrink-0 text-ink-tertiary transition-transform duration-150", isPanelOpen && "rotate-180")}
        />
      </button>
    </div>
  );
}

function Face({ bot, name, size = 20 }: { bot: Bot | undefined; name: string; size?: number }) {
  if (bot) return <BotAvatar bot={bot} state="happy" size={size} animated={false} />;
  return <InitialsAvatar initials={name.slice(0, 1).toUpperCase()} size={size} />;
}

function statusText(entry: BotExchangeEntry): string {
  const names = { asker: entry.asker.name, helper: entry.helper.name };
  switch (entry.state) {
    case "asking": return t("chat.botExchange.status.asking", names);
    case "waiting": return t("chat.botExchange.status.waitingForResult", names);
    case "working": return t("chat.botExchange.status.working", names);
    case "needs-you": return t("chat.botExchange.status.needsYou", names);
    case "answered": return t("chat.botExchange.status.answered", { ...names, duration: took(entry) });
    case "stopped": {
      if (entry.stoppedBy?.kind === "chief") {
        const chief = entry.stoppedBy.botName || t("chat.botExchange.teammate");
        const base = entry.stoppedBy.intervened
          ? t("chat.botExchange.status.intervenedByChief", { chief, duration: took(entry) })
          : t("chat.botExchange.status.interruptedByChief", { chief, duration: took(entry) });
        return entry.stoppedBy.reason ? `${base} · ${entry.stoppedBy.reason}` : base;
      }
      return t("chat.botExchange.status.stopped", { duration: took(entry) });
    }
    case "expired": return t("chat.botExchange.status.expired", { duration: took(entry) });
    case "failed": return t("chat.botExchange.status.failed", names);
  }
}

/** Under an opened exchange: how it stands, and Stop while the helper still works on it. */
export function BotExchangeStatus({ id }: { id: string }) {
  const { exchanges, stop } = use(BotExchangesContext);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entry = exchanges.find((candidate) => candidate.id === id);
  if (!entry) return null;
  const stoppable = !exchangeEnded(entry.state);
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
    <div data-bot-exchange-status={entry.state} data-stopped-by={entry.stoppedBy?.kind} className="chat-column mx-auto flex w-full items-center gap-3 px-4 pb-4 pt-2">
      <div className="min-w-0 flex-1">
        <p role="status" dir="auto" className="truncate text-[13px] leading-[18px] text-ink-secondary" title={statusText(entry)}>{statusText(entry)}</p>
        {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      </div>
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
