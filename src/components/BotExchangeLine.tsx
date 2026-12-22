// The bots' exchanges for the person's request: a line over the message box while they work; an ended one leaves it.
import { use, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, ChevronDown, Square } from "lucide-react";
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
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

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

function lineState(entry: BotExchangeEntry): string {
  if (entry.state === "asking") return t("chat.botExchange.asking");
  if (entry.state === "waiting") return t("chat.botExchange.waitingForResult");
  return entry.state === "needs-you" ? t("chat.botExchange.needsYou") : t("chat.botExchange.working");
}

function shouldShowAsker(entry: BotExchangeEntry, currentBotId?: string): boolean {
  return Boolean(entry.asker.botId && entry.asker.botId !== currentBotId);
}

export function BotExchangeLine({ botId }: { botId?: string }) {
  const { exchanges: all } = use(BotExchangesContext);
  const open = use(OpenExchangeContext);
  const bots = useStoreSelector((state) => state.bots);
  const exchanges = useMemo(() => all.filter((entry) => !exchangeEnded(entry.state)), [all]);
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const containerRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const isCollapsedMode = exchanges.length >= 2;
  const isPanelOpen = Boolean(open) && isCollapsedMode && expanded;

  useEffect(() => {
    if (expanded && exchanges.length <= 1) setExpanded(false);
  }, [expanded, exchanges.length]);

  useEffect(() => {
    if (!isPanelOpen) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [isPanelOpen]);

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

  if (!open || !exchanges.length) return null;

  const botOf = (id: string | undefined) => (id ? bots.find((candidate) => candidate.id === id) : undefined);

  const openEntry = (entry: BotExchangeEntry) => {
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

  const grants = ordered.map(entry => {
    const task = botOf(entry.helper.botId)?.tasks?.find(item => item.threadId === entry.threadId);
    return task?.toolGrant ? <TemporaryToolGrant compact helperName={entry.helper.name} key={entry.id} task={task} botId={entry.helper.botId} /> : null;
  });

  if (ordered.length === 1) {
    const entry = ordered[0]!;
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
      <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-5 mb-2 flex flex-wrap justify-center gap-1">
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
        {grants}
      </div>
    );
  }

  const namesText =
    uniqueHelpers.length <= 1
      ? (uniqueHelpers[0]?.name ?? "")
      : uniqueHelpers.length === 2
        ? t("chat.botExchange.summaryPair", { first: uniqueHelpers[0]!.name, second: uniqueHelpers[1]!.name })
        : t("chat.botExchange.summaryPairMore", { first: uniqueHelpers[0]!.name, second: uniqueHelpers[1]!.name });

  const summaryText = needsYouCount > 0
    ? t("chat.botExchange.summaryNeedsYou", { needsCount: needsYouCount, total: ordered.length })
    : t("chat.botExchange.summary", { count: ordered.length, names: namesText });

  const stackedAvatars = uniqueHelpers.slice(0, 3);

  return (
    <div ref={containerRef} role="status" data-bot-exchange-line className="pointer-events-none relative mx-5 mb-2 flex flex-wrap justify-center gap-1">
      {isPanelOpen && (
        <div
          id={panelId}
          data-bot-exchange-popover
          role="region"
          aria-label={summaryText}
          className="popover-surface pointer-events-auto absolute bottom-full left-0 right-0 z-20 mx-auto mb-1.5 max-h-[min(40dvh,320px)] max-w-[480px] overflow-y-auto rounded-[16px] border-[0.5px] border-ink/10 bg-menu p-1.5 shadow-(--shadow-float)"
        >
          <div className="flex flex-col gap-0.5">
            {ordered.map((entry) => {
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
        </div>
      )}

      <button
        type="button"
        data-bot-exchange-summary
        data-needs-you={needsYouCount > 0 ? "true" : undefined}
        aria-expanded={isPanelOpen}
        aria-haspopup="true"
        aria-controls={isPanelOpen ? panelId : undefined}
        title={summaryText}
        onClick={() => { if (!expanded) setNow(Date.now()); setExpanded((prev) => !prev); }}
        className={cn(
          "pointer-events-auto inline-flex min-h-[38px] max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-[13px] leading-[18px] text-ink",
          ELEVATED_FLOAT,
          needsYouCount > 0
            ? "ring-1 ring-warning/60 bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_14%)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--color-composer),var(--color-warning)_22%)]"
            : ELEVATED_TINT,
        )}
      >
        {needsYouCount > 0 && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />}
        <span aria-hidden="true" className="flex shrink-0 items-center -space-x-1.5">
          {stackedAvatars.map((helper) => (
            <span key={helper.botId || helper.name} className="inline-flex rounded-full ring-2 ring-composer">
              <Face bot={botOf(helper.botId)} name={helper.name} size={18} />
            </span>
          ))}
        </span>
        <span dir="auto" className={cn("min-w-0 truncate tabular-nums", needsYouCount > 0 && "font-medium")}>
          {summaryText}
        </span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={cn("shrink-0 text-ink-tertiary transition-transform duration-150", isPanelOpen && "rotate-180")}
        />
      </button>
      {grants}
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
