// Renders open plain question cards referenced from active specialist tasks, answering the original card directly.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { JobQuestionRef } from "../../shared/job-projection";
import { api } from "@/state/api";
import type { Bot, Group, Message } from "@/state/store";
import { useOptionalStoreDispatch, useOptionalStoreSelector, useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import {
  collectSharedQuestionRefs,
  findLoadedQuestionMessage,
  isEligibleSharedQuestionMessage,
  questionRefKey,
  type SharedQuestionItem,
} from "@/lib/shared-question-refs";
import { useShowThreads } from "@/lib/thread-preferences";
import type { BotExchangeEntry } from "@/lib/bot-exchanges";
import { QuestionCard } from "./QuestionCard";

const EMPTY_GROUPS: Group[] = [];

type CachedMessage = { status: "ready"; message: Message } | { status: "missing" };

async function fetchOriginQuestion(ref: JobQuestionRef, signal?: AbortSignal): Promise<Message | null> {
  const page = await api<{ messages?: Message[] }>(
    `/api/threads/${encodeURIComponent(ref.originThreadId)}/messages?around=${encodeURIComponent(ref.messageId)}`,
    { signal, background: true },
  );
  const hit = page?.messages?.find((message) => message.id === ref.messageId);
  return hit && hit.card?.requestId === ref.requestId ? hit : null;
}

export function SharedQuestionTray({
  exchanges,
  currentThreadId,
  onOpenExchange,
  onRefreshJob,
}: {
  exchanges: readonly BotExchangeEntry[];
  currentThreadId?: string;
  onOpenExchange?: (entry: BotExchangeEntry) => void;
  onRefreshJob?: () => void;
}) {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useOptionalStoreSelector((state) => state.groups, EMPTY_GROUPS);
  const dispatch = useOptionalStoreDispatch();
  const showThreads = useShowThreads();
  const items = useMemo(() => collectSharedQuestionRefs(exchanges, currentThreadId, groups), [exchanges, currentThreadId, groups]);
  const [cache, setCache] = useState<Record<string, CachedMessage>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const inFlight = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);
  const refreshedMissing = useRef<Set<string>>(new Set());
  const itemsRef = useRef<readonly SharedQuestionItem[]>(items);
  itemsRef.current = items;
  const onRefreshJobRef = useRef(onRefreshJob);
  onRefreshJobRef.current = onRefreshJob;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of inFlight.current.values()) controller.abort();
      inFlight.current.clear();
    };
  }, []);

  const refreshOne = useCallback(async (ref: JobQuestionRef, force = false) => {
    const key = questionRefKey(ref);
    const existing = inFlight.current.get(key);
    if (existing) {
      if (!force) return;
      existing.abort();
      inFlight.current.delete(key);
    }
    const controller = new AbortController();
    inFlight.current.set(key, controller);
    try {
      const hit = await fetchOriginQuestion(ref, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || inFlight.current.get(key) !== controller) return;
      if (hit) {
        setCache((prev) => ({ ...prev, [key]: { status: "ready", message: hit } }));
        if (!isEligibleSharedQuestionMessage(hit, ref)) onRefreshJobRef.current?.();
      } else {
        setCache((prev) => ({ ...prev, [key]: { status: "missing" } }));
        if (!refreshedMissing.current.has(key)) {
          refreshedMissing.current.add(key);
          onRefreshJobRef.current?.();
        }
      }
    } catch {
      if (!mountedRef.current || controller.signal.aborted || inFlight.current.get(key) !== controller) return;
      if (!refreshedMissing.current.has(key)) {
        refreshedMissing.current.add(key);
        onRefreshJobRef.current?.();
      }
    } finally {
      if (inFlight.current.get(key) === controller) inFlight.current.delete(key);
    }
  }, []);

  const activeKeySignature = items.map((item) => item.key).join("|");
  useEffect(() => {
    const liveKeys = new Set(itemsRef.current.map((item) => item.key));
    for (const [key, controller] of inFlight.current) {
      if (!liveKeys.has(key)) {
        controller.abort();
        inFlight.current.delete(key);
      }
    }
    setCache((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((key) => liveKeys.has(key))) return prev;
      const next: Record<string, CachedMessage> = {};
      for (const key of keys) if (liveKeys.has(key)) next[key] = prev[key]!;
      return next;
    });
    for (const key of refreshedMissing.current) if (!liveKeys.has(key)) refreshedMissing.current.delete(key);
  }, [activeKeySignature]);

  useEffect(() => {
    if (!items.length) return;
    for (const item of items) {
      if (findLoadedQuestionMessage(bots, item.ref) || cache[item.key]) continue;
      void refreshOne(item.ref);
    }
  }, [items, bots, cache, refreshOne]);

  const watchedThreadsKey = useMemo(
    () => [...new Set(items.map((item) => item.ref.originThreadId))].sort().join(","),
    [items],
  );
  useEffect(() => {
    if (!watchedThreadsKey) return;
    const watched = new Set(watchedThreadsKey.split(","));
    return listenLiveFrames({
      onFrame: (frame) => {
        if (!("threadId" in frame) || typeof frame.threadId !== "string" || !watched.has(frame.threadId)) return;
        if (frame.kind === "message" || frame.kind === "message.patch" || frame.kind === "message.updated") {
          const message = frame.message as Message;
          const matched = itemsRef.current.filter(
            (item) => item.ref.originThreadId === frame.threadId && item.ref.messageId === message.id,
          );
          if (!matched.length) return;
          for (const item of matched) {
            const pending = inFlight.current.get(item.key);
            if (pending) {
              pending.abort();
              inFlight.current.delete(item.key);
            }
          }
          const shouldRefreshJob = matched.some((item) => !isEligibleSharedQuestionMessage(message, item.ref));
          setCache((prev) => {
            const next = { ...prev };
            for (const item of matched) next[item.key] = { status: "ready", message };
            return next;
          });
          if (shouldRefreshJob) onRefreshJobRef.current?.();
        } else if (frame.kind === "message.deleted") {
          const matched = itemsRef.current.filter(
            (item) => item.ref.originThreadId === frame.threadId && item.ref.messageId === frame.messageId,
          );
          if (!matched.length) return;
          for (const item of matched) {
            const pending = inFlight.current.get(item.key);
            if (pending) {
              pending.abort();
              inFlight.current.delete(item.key);
            }
          }
          setCache((prev) => {
            const next = { ...prev };
            for (const item of matched) next[item.key] = { status: "missing" };
            return next;
          });
          onRefreshJobRef.current?.();
        }
      },
      onMissedFrames: () => {
        for (const item of itemsRef.current) void refreshOne(item.ref, true);
        onRefreshJobRef.current?.();
      },
    });
  }, [watchedThreadsKey, refreshOne]);

  const resolved = useMemo(() => {
    const ready: Array<{ item: SharedQuestionItem; message: Message }> = [];
    for (const item of items) {
      const cached = cache[item.key];
      const message = cached?.status === "ready"
        ? cached.message
        : cached?.status === "missing"
          ? undefined
          : findLoadedQuestionMessage(bots, item.ref);
      if (isEligibleSharedQuestionMessage(message, item.ref)) ready.push({ item, message });
    }
    return ready;
  }, [items, cache, bots]);

  if (!resolved.length) return null;

  const currentIdx = Math.max(0, activeKey ? resolved.findIndex(({ item }) => item.key === activeKey) : 0);
  const current = resolved[currentIdx] ?? resolved[0]!;
  const helperBot = bots.find((candidate) => candidate.id === current.item.entry.helper.botId);
  const asker = helperBot ?? { name: current.item.entry.helper.name, color: "blue" as Bot["color"] };

  const jumpToOrigin = (entry: BotExchangeEntry, ref: JobQuestionRef) => {
    if (dispatch) {
      const opened = openThread(
        dispatch,
        { botId: entry.helper.botId, threadId: ref.originThreadId },
        { bots: bots as Bot[], groups: groups as Group[] },
        showThreads,
      );
      if (opened) {
        dispatch({ type: "focusMessage", threadId: ref.originThreadId, messageId: ref.messageId });
        return;
      }
    }
    onOpenExchange?.(entry);
  };

  return (
    <div
      data-shared-question-tray
      className="pointer-events-auto mx-3 mb-2 flex flex-col items-center gap-1.5 sm:mx-5"
    >
      {resolved.length > 1 && (
        <div className="flex w-full max-w-[560px] items-center justify-end gap-1 px-1 text-[12px] text-ink-secondary">
          <span className="tabular-nums">
            {t("chat.botExchange.questionCount", { index: currentIdx + 1, total: resolved.length })}
          </span>
          <button
            type="button"
            aria-label={t("chat.botExchange.prevQuestion")}
            onClick={() => setActiveKey(resolved[(currentIdx - 1 + resolved.length) % resolved.length]!.item.key)}
            className="flex size-6 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.07] hover:text-ink"
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t("chat.botExchange.nextQuestion")}
            onClick={() => setActiveKey(resolved[(currentIdx + 1) % resolved.length]!.item.key)}
            className="flex size-6 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.07] hover:text-ink"
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      <div
        data-shared-question-key={current.item.key}
        className="max-h-[min(48dvh,380px)] w-full max-w-[560px] overflow-y-auto rounded-[18px]"
      >
        <QuestionCard
          key={current.item.key}
          threadId={current.item.ref.originThreadId}
          asker={asker}
          message={current.message}
          origin={{
            label: t("chat.botExchange.originTask"),
            hint: t("chat.botExchange.openOriginTask", { helper: current.item.entry.helper.name }),
            open: () => jumpToOrigin(current.item.entry, current.item.ref),
          }}
          onAnswerError={() => {
            void refreshOne(current.item.ref, true);
            onRefreshJobRef.current?.();
          }}
        />
      </div>
    </div>
  );
}
