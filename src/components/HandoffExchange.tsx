// A teammate's hand-off, read in place of the asker's chat: the two bots' exchange, live, with no message box.
import { createContext, Fragment, use, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowLeftRight, ChevronDown, ChevronLeft, FileText, X } from "lucide-react";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { BotExchangeStatus, jumpToJobLine } from "./BotExchangeLine";
import { ChatMarkdown } from "./ChatMarkdown";
import { DaySeparator } from "./DaySeparator";
import { ClusterLabel } from "./RoomClusterLabel";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { ELEVATED_FLOAT, ELEVATED_HOVER, ELEVATED_TINT } from "./elevated";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_STACKED, SIMPLE_USER_BUBBLE } from "./chat-bubble";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { exchangeEnded, exchangeLines, type BotExchangeEntry } from "@/lib/bot-exchanges";
import { cn } from "@/lib/cn";
import { conversationRows, handoffTranscript, LOADING_TRANSCRIPT, type ConversationRow, type ConversationSpeaker } from "@/lib/handoff-conversation";
import { intlLocale, t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { useShowThreads } from "@/lib/thread-preferences";
import { localDay } from "@/lib/transcript-derivations";
import { BotExchangesContext, latestPersonTurn, useBotExchanges, useEarlierExchange } from "@/lib/use-bot-exchanges";
import { loadFullThread } from "@/state/message-history";
import { visibleMessages } from "@/state/snapshot-navigation";
import type { Bot, Group, Message } from "@/state/store";
import { useOptionalStoreDispatch, useOptionalStoreSelector, useStoreSelector } from "@/state/store-select";

const EMPTY_GROUPS: Group[] = [];
const EMPTY_GENERATIONS: Record<string, number> = {};

type Named = ConversationSpeaker & { botId: string };

export interface HandoffExchange {
  asker: Named;
  helper: Named;
  /** The helper's work thread the hand-off went to. */
  threadId: string;
  /** The hand-off, when the view is for one exchange: only its own lines show, and it can be stopped. */
  id?: string;
  /** When its "Sent to" row was written, for a hand-off from an earlier request. */
  sentAt?: number;
  /** When its "Sent to" row last saw it end: the bound on its lines if the server no longer has the hand-off. */
  endedAt?: number;
}

/** Opens a hand-off's exchange in place of the chat it is in. Null where no chat column hosts one (a room, the side
 * panel): a hand-off line there opens the helper's thread instead. */
export const OpenExchangeContext = createContext<((exchange: HandoffExchange) => void) | null>(null);

/** The main chat column: the chat, or a hand-off's exchange in its place. Back mounts the chat again, which opens
 * where the person was reading. */
export function HandoffExchangeHost({ bot, children }: { bot: Bot; children: ReactNode }) {
  const chat = `${bot.id}:${bot.threadId}`;
  const [open, setOpen] = useState<{ chat: string; exchange: HandoffExchange } | null>(null);
  if (open && open.chat !== chat) setOpen(null);
  const openExchange = useCallback((exchange: HandoffExchange) => setOpen({ chat, exchange }), [chat]);
  const exchange = open?.chat === chat ? open.exchange : null;
  const since = useMemo(() => latestPersonTurn(bot.messages), [bot.messages]);
  const current = useBotExchanges(bot.threadId, since, Boolean(bot.busy || bot.waitingForTeammates));
  const covered = current.exchanges.some((entry) => entry.id === exchange?.id);
  const earlier = useEarlierExchange(bot.threadId, exchange?.id, exchange?.sentAt, covered);
  const exchanges = useMemo(() => earlier && !covered ? { ...current, exchanges: [...current.exchanges, earlier] } : current,
    [current, earlier, covered]);
  return (
    <BotExchangesContext value={exchanges}>
      {exchange ? <HandoffExchangeView key={exchange.id ?? exchange.threadId} exchange={exchange} parentThreadId={bot.threadId} onBack={() => setOpen(null)} />
        : <OpenExchangeContext value={openExchange}>{children}</OpenExchangeContext>}
    </BotExchangesContext>
  );
}

export function HandoffExchangeView({
  exchange: { asker, helper, threadId, id, endedAt },
  parentThreadId,
  onBack,
}: {
  exchange: HandoffExchange;
  parentThreadId?: string;
  onBack: () => void;
}) {
  const [transcript, dispatch] = useReducer(handoffTranscript, LOADING_TRANSCRIPT);
  const [load, setLoad] = useState(0);
  const [briefOpen, setBriefOpen] = useState(false);
  const [resultFallback, setResultFallback] = useState<BotExchangeEntry | null>(null);
  const mountedRef = useRef(true);
  const jumpingRef = useRef(false);
  const reload = () => {
    dispatch({ type: "reload" });
    setLoad((count) => count + 1);
  };
  const bots = useStoreSelector((state) => state.bots);
  const groups = useOptionalStoreSelector((state) => state.groups, EMPTY_GROUPS);
  const transcriptGeneration = useOptionalStoreSelector((state) => state.transcriptGeneration, EMPTY_GENERATIONS);
  const storeDispatch = useOptionalStoreDispatch();
  const showThreads = useShowThreads();
  const { dragProps, noDragStyle } = useCaptionChrome();
  const remoteClient = window.ogb?.remoteClient?.active === true;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    loadFullThread(threadId).then(
      ({ messages, activeLeafId }) => current && dispatch({ type: "loaded", messages, activeLeafId }),
      () => current && dispatch({ type: "failed" }),
    );
    return () => { current = false; };
  }, [threadId, load]);

  useEffect(() => listenLiveFrames({
    onFrame: (frame) => {
      if (!("threadId" in frame) || frame.threadId !== threadId) return;
      if (frame.kind === "message" || frame.kind === "message.patch") {
        dispatch({ type: "message", message: frame.message as Message, patch: frame.kind === "message.patch" });
      } else if (frame.kind === "thread") dispatch({ type: "active", activeLeafId: frame.activeLeafId });
    },
    onMissedFrames: reload,
  }), [threadId]);

  const entry = use(BotExchangesContext).exchanges.find((candidate) => candidate.id === id);
  const entryEnded = Boolean(entry && exchangeEnded(entry.state));
  useEffect(() => {
    if (entryEnded) setBriefOpen(false);
  }, [entryEnded]);

  const lines = useMemo(() => id === undefined ? null
    : exchangeLines(visibleMessages(transcript), { id, state: entry?.state ?? "working", finishedAt: entry?.finishedAt ?? endedAt }),
  [transcript, id, entry?.state, entry?.finishedAt, endedAt]);
  const you = t("chat.you");
  const rows = useMemo(() => {
    const all = conversationRows(transcript, asker, helper, you);
    return !lines ? all : lines.kind === "lines" ? all.filter((row) => lines.ids.has(row.id)) : [];
  }, [transcript, asker.botId, asker.name, asker.color, helper.botId, helper.name, helper.color, you, lines]);
  // The newest line stays in sight as lines come in, unless the person scrolled up to read.
  const listRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && atEnd.current) list.scrollTop = list.scrollHeight;
  }, [rows]);

  const handleJumpResult = useCallback((target: BotExchangeEntry) => {
    if (jumpingRef.current) return;
    if (!target.resultRef) {
      if (target.result || target.outcomeDetail) setResultFallback(target);
      else onBack();
      return;
    }
    jumpingRef.current = true;
    void jumpToJobLine(target.resultRef, target, {
      bots,
      groups,
      transcriptGeneration,
      currentThreadId: parentThreadId,
      dispatch: storeDispatch,
      showThreads,
      onLocated: () => {
        if (mountedRef.current) onBack();
      },
      onFallback: () => {
        if (mountedRef.current) setResultFallback(target);
      },
    }).finally(() => {
      jumpingRef.current = false;
    });
  }, [bots, groups, onBack, parentThreadId, showThreads, storeDispatch, transcriptGeneration]);

  const today = localDay(Date.now());
  const label = t("chat.handoffExchange.label", { asker: asker.name, helper: helper.name });
  const backTo = t("chat.handoffExchange.backTo", { name: asker.name });
  const botOf = (speaker: ConversationSpeaker) => speaker.botId ? bots.find((candidate) => candidate.id === speaker.botId) : undefined;
  const fallbackBrief = !rows.length && !transcript.loading && !transcript.failed ? entry?.brief : undefined;
  const fallbackResult = !rows.length && !transcript.loading && !transcript.failed ? entry?.result : undefined;

  return (
    <main data-look="chat" data-handoff-exchange={threadId} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
        <GlassBar edge="top" fade={!remoteClient} className="z-[25]">
          <div {...dragProps} data-look="chat-header" className="px-5 pb-2.5 pt-2.5 max-md:pl-14 max-md:pr-3">
            <div className="grid grid-cols-[minmax(2.25rem,1fr)_minmax(0,auto)_minmax(2.25rem,1fr)] max-md:grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
              <button
                type="button"
                data-exchange-back
                onClick={onBack}
                aria-label={t("chat.handoffExchange.back")}
                title={t("chat.handoffExchange.back")}
                style={noDragStyle}
                className={cn("flex size-9 shrink-0 items-center justify-center justify-self-start rounded-full text-ink-secondary hover:text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <div
                role="group"
                aria-label={label}
                data-chathead-pill
                style={noDragStyle}
                className={cn("flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-full p-[3px] pr-[13.5px] text-ink max-md:justify-self-start", ELEVATED_FLOAT)}
              >
                <button
                  type="button"
                  onClick={onBack}
                  aria-label={backTo}
                  title={backTo}
                  className={cn("flex min-w-0 items-center gap-2 rounded-full py-[4.5px] pl-[4.5px] pr-2", ELEVATED_TINT)}
                >
                  <Face speaker={asker} bot={botOf(asker)} />
                  <span dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{asker.name}</span>
                </button>
                <ArrowLeftRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                <span className="flex min-w-0 items-center gap-2 py-[4.5px] pl-1">
                  <Face speaker={helper} bot={botOf(helper)} />
                  <span dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{helper.name}</span>
                </span>
              </div>
            </div>
          </div>
        </GlassBar>

        <div
          ref={listRef}
          className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-4"
          onScroll={(event) => {
            const list = event.currentTarget;
            atEnd.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
          }}
        >
          <div role="log" aria-live="polite" aria-label={label} data-simple-rows=""
            style={{ "--glass-bottom-reach": "2rem" } as CSSProperties}
            className="glass-scroller-content chat-column relative flex w-full flex-col gap-4">
            {entry?.brief && rows.length > 0 && (
              <div className="rounded-xl border border-hairline/40 bg-panel text-[13px]">
                <button
                  type="button"
                  data-exchange-brief-toggle
                  aria-expanded={briefOpen}
                  onClick={() => setBriefOpen((prev) => !prev)}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-start text-ink-secondary hover:bg-raised"
                >
                  <FileText size={13} aria-hidden="true" className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{t("chat.botExchange.briefLabel")}</span>
                  <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform duration-150 motion-reduce:transition-none", briefOpen && "rotate-180")} />
                </button>
                {briefOpen && (
                  <p data-exchange-brief dir="auto" className="max-h-60 overflow-y-auto border-t border-hairline/40 px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary">
                    {entry.brief}
                  </p>
                )}
              </div>
            )}
            {rows.map((row, index) => {
              const previous = rows[index - 1], next = rows[index + 1];
              const day = !previous || localDay(row.at) !== localDay(previous.at);
              const above = Boolean(previous) && !day && sameSpeaker(previous!, row);
              const below = Boolean(next) && localDay(next!.at) === localDay(row.at) && sameSpeaker(next!, row);
              const person = row.side === "person";
              return (
                <Fragment key={row.id}>
                  {day && <DaySeparator at={row.at} today={today} simple />}
                  <div data-mid={row.id} data-side={row.side} className={cn("flex w-full flex-col", person ? "items-end" : "items-start", above && SIMPLE_STACKED)}>
                    {!above && !person && (
                      <div className="mb-1"><ClusterLabel bot={botOf(row.speaker)} name={row.speaker.name} color={row.speaker.color ?? ""} /></div>
                    )}
                    <div
                      data-chat-bubble="simple"
                      title={new Date(row.at).toLocaleString(intlLocale())}
                      className={cn("chat-text w-fit", SIMPLE_BUBBLE_MAX,
                        person ? cn(SIMPLE_USER_BUBBLE, "whitespace-pre-wrap [overflow-wrap:anywhere] text-ink") : SIMPLE_BOT_BUBBLE,
                        joinedCorners(person ? "end" : "start", { above, below }))}
                    >
                      {person ? row.text : <ChatMarkdown text={row.text} />}
                    </div>
                  </div>
                </Fragment>
              );
            })}
            {!rows.length && (
              <div className="flex flex-col gap-3 py-4">
                <p data-exchange-note className="py-2 text-center text-[13px] text-ink-secondary">
                  {transcript.loading ? t("chat.handoffExchange.loading")
                    : transcript.failed ? t("chat.handoffExchange.failed")
                    : lines?.kind === "waiting" ? t("chat.botExchange.waiting", { helper: helper.name })
                    : lines?.kind === "unknown" ? t("chat.botExchange.unknown", { helper: helper.name })
                    : t("chat.handoffExchange.empty")}
                </p>
                {(fallbackBrief || fallbackResult) && (
                  <div data-exchange-fallback className="flex flex-col gap-2 rounded-xl border border-hairline/40 bg-panel p-3 text-[13px] leading-[18px]">
                    {fallbackBrief && (
                      <div>
                        <div className="mb-1 text-[12px] font-medium text-ink-tertiary">{t("chat.botExchange.briefLabel")}</div>
                        <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">{fallbackBrief}</p>
                      </div>
                    )}
                    {fallbackResult && (
                      <div className={fallbackBrief ? "border-t border-hairline/40 pt-2" : undefined}>
                        <div className="mb-1 text-[12px] font-medium text-ink-tertiary">{t("chat.botExchange.resultLabel")}</div>
                        <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary">{fallbackResult}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {transcript.failed && (
              <div className="text-center">
                <button type="button" onClick={reload}
                  className="rounded-full bg-control px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-raised-hover">
                  {t("common.tryAgain")}
                </button>
              </div>
            )}
          </div>
        </div>
        {id && (
          <GlassBar edge="bottom" fade={!remoteClient} className="z-[25]">
            {resultFallback && (
              <div
                data-exchange-result-fallback
                role="region"
                aria-label={t("chat.botExchange.resultLabel")}
                className="chat-column mx-auto w-full px-4 pt-2"
              >
                <div className="flex flex-col gap-1.5 rounded-xl border border-hairline/40 bg-panel p-3 text-[13px] leading-[18px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-ink-tertiary">{t("chat.botExchange.resultLabel")}</span>
                    <button
                      type="button"
                      onClick={() => setResultFallback(null)}
                      aria-label={t("common.close")}
                      className="inline-flex size-6 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.07] hover:text-ink"
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                  {resultFallback.result ? (
                    <p dir="auto" className="max-h-40 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">
                      {resultFallback.result}
                    </p>
                  ) : resultFallback.outcomeDetail ? (
                    <p dir="auto" className="max-h-40 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary">
                      {resultFallback.outcomeDetail}
                    </p>
                  ) : (
                    <p className="text-ink-secondary">{t("chat.botExchange.resultNotLoaded")}</p>
                  )}
                  {resultFallback.result && resultFallback.outcomeDetail && resultFallback.outcomeDetail !== resultFallback.result && (
                    <p dir="auto" className="text-[12px] leading-4 text-ink-tertiary">{resultFallback.outcomeDetail}</p>
                  )}
                </div>
              </div>
            )}
            <BotExchangeStatus id={id} onJumpResult={handleJumpResult} />
          </GlassBar>
        )}
      </GlassScrollFrame>
    </main>
  );
}

function sameSpeaker(a: ConversationRow, b: ConversationRow): boolean {
  return a.side === b.side && a.speaker.botId === b.speaker.botId && a.speaker.name === b.speaker.name;
}

function Face({ speaker, bot }: { speaker: ConversationSpeaker; bot: Bot | undefined }) {
  if (bot) return <BotAvatar bot={bot} state="happy" size={24} animated={false} />;
  return <InitialsAvatar initials={speaker.name.slice(0, 1).toUpperCase()} size={24} />;
}
