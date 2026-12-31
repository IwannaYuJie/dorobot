import { useEffect, useMemo, useRef } from "react";
import type { ActivityOutcome, ActivityRow } from "../../shared/activity";
import type { UiExtensionContext } from "../../shared/plugin-api/ui";
import { useActivityFocus, type ActivityFocus } from "@/lib/activity-focus";
import { routineLineText } from "@/lib/activity-text";
import { namesLocale } from "@/lib/clock-time";
import { activeLocale, t, tFromServer } from "@/lib/i18n";
import { listenLiveFrames, type LiveFrameListener } from "@/lib/live-events";
import { useStore, type Bot } from "@/state/store";
import { isUiExtensionAvailable } from "./catalog";
import { useUiCatalog } from "./slots";

const ACTIVITY_LIMIT = 300;
const LIVE_SETTLE_MS = 400;

export interface ActivityPanelRecord {
  readonly at: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly tool: string;
  readonly app: string | null;
  readonly label: string;
  readonly summary?: string;
  readonly outcome: ActivityOutcome;
  readonly current: boolean;
  readonly focused: boolean;
  readonly tooltip: string;
}

export interface ActivityPanelLabels {
  readonly aria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly reload: string;
  readonly close: string;
  readonly loading: string;
  readonly empty: string;
  readonly errorPrefix: string;
  readonly filterPlaceholder: string;
  readonly filterAll: string;
  readonly filterApprovals: string;
  readonly filterFailed: string;
  readonly filterRunning: string;
  readonly noMatches: string;
  readonly today: string;
  readonly yesterday: string;
  readonly dateLocale: string;
  readonly outcome: Readonly<Record<ActivityOutcome, string>>;
}

export interface ActivityPanelSnapshot {
  readonly botId: string;
  readonly botName: string;
  readonly currentThreadId: string;
  readonly rows: readonly ActivityPanelRecord[] | null;
  readonly error: string | null;
  readonly focusKey: string | null;
  readonly labels: ActivityPanelLabels;
}

/** Narrow shell contract passed to the standalone `activity` page-slot extension. */
export interface ActivityPanelApi {
  snapshot(): ActivityPanelSnapshot;
  subscribe(listener: (snapshot: ActivityPanelSnapshot) => void): () => void;
  reload(): Promise<void>;
  close(): void;
  jumpToThread(threadId: string): void;
}

export interface ActivityPanelTarget {
  readonly botId: string;
  readonly botName: string;
  readonly threadId: string;
  readonly threadIds: readonly string[];
  readonly focus: ActivityFocus | null;
}

export interface ActivityPanelControllerDeps {
  target: ActivityPanelTarget;
  close: () => void;
  jumpToThread: (threadId: string) => void;
  fetchImpl?: typeof fetch;
  subscribeLive?: (listener: LiveFrameListener) => () => void;
  settleMs?: number;
}

export interface ActivityPanelController {
  readonly api: ActivityPanelApi;
  start(): () => void;
  update(target: ActivityPanelTarget, handlers: { close: () => void; jumpToThread: (threadId: string) => void }): void;
}

function localizedApp(row: Pick<ActivityRow, "app" | "appKey">): string | null {
  return row.app !== null && row.appKey?.startsWith("activity.app.") ? tFromServer(row.appKey, row.app) : row.app;
}

function localizedLabel(row: Pick<ActivityRow, "label" | "labelKey">): string {
  return row.labelKey?.startsWith("activity.tool.") ? tFromServer(row.labelKey, row.label) : row.label;
}

function buildLabels(botName: string): ActivityPanelLabels {
  const zh = activeLocale().startsWith("zh");
  return {
    aria: t("activity.panel.aria", { name: botName }),
    title: t("activity.panel.title"),
    subtitle: t("activity.panel.subtitle", { name: botName }),
    reload: t("activity.panel.reload"),
    close: t("activity.panel.close"),
    loading: t("activity.panel.loading"),
    empty: t("activity.panel.empty", { name: botName }),
    errorPrefix: t("activity.panel.error", { message: "{message}" }),
    filterPlaceholder: zh ? "筛选工具、应用或摘要…" : "Filter tool, app, or summary…",
    filterAll: zh ? "全部" : "All",
    filterApprovals: zh ? "审批" : "Approvals",
    filterFailed: zh ? "失败" : "Failed",
    filterRunning: zh ? "进行中" : "Running",
    noMatches: zh ? "没有匹配的记录。" : "No matching activity.",
    today: t("chat.day.today"),
    yesterday: t("chat.day.yesterday"),
    dateLocale: namesLocale(),
    outcome: {
      ran: t("activity.outcome.ran"),
      failed: t("activity.outcome.failed"),
      running: t("activity.outcome.running"),
      allowed: t("activity.outcome.allowed"),
      denied: t("activity.outcome.denied"),
      waiting: t("activity.outcome.waiting"),
    },
  };
}

function projectRows(
  rawRows: readonly ActivityRow[] | null,
  target: ActivityPanelTarget,
): readonly ActivityPanelRecord[] | null {
  if (!rawRows) return null;
  const focus = target.focus;
  return rawRows.map((row) => {
    const current = row.threadId === target.threadId;
    const focused = Boolean(focus?.turnId && row.turnId === focus.turnId && row.threadId === focus.threadId);
    const summary = row.summary ? routineLineText(row.summaryCode, row.summary, row.summaryParams) : undefined;
    return {
      at: row.at,
      threadId: row.threadId,
      ...(row.turnId ? { turnId: row.turnId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      tool: row.tool,
      app: localizedApp(row),
      label: localizedLabel(row),
      ...(summary ? { summary } : {}),
      outcome: row.outcome,
      current,
      focused,
      tooltip: current ? row.tool : t("activity.panel.openOtherTask", { tool: row.tool }),
    };
  });
}

function isRelevantRuntimeType(type: string): boolean {
  return (
    type === "turn.completed" ||
    type === "runtime.error" ||
    type === "request.opened" ||
    type === "request.resolved" ||
    type === "item.completed"
  );
}

/**
 * Reuses `/api/bots/:id/activity` and the single `listenLiveFrames` stream without opening extra polling or SSE.
 */
export function createActivityPanelController(deps: ActivityPanelControllerDeps): ActivityPanelController {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const subscribeLive = deps.subscribeLive ?? listenLiveFrames;
  const settleMs = deps.settleMs ?? LIVE_SETTLE_MS;

  let target = deps.target;
  let threadSet = new Set(target.threadIds);
  let onClose = deps.close;
  let onJump = deps.jumpToThread;
  let rawRows: ActivityRow[] | null = null;
  let error: string | null = null;
  let loadAbort: AbortController | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let stopLive: (() => void) | null = null;
  let active = false;
  const listeners = new Set<(snapshot: ActivityPanelSnapshot) => void>();

  const buildSnapshot = (): ActivityPanelSnapshot => ({
    botId: target.botId,
    botName: target.botName,
    currentThreadId: target.threadId,
    rows: projectRows(rawRows, target),
    error,
    focusKey: target.focus ? `${target.focus.threadId}:${target.focus.turnId ?? ""}` : null,
    labels: buildLabels(target.botName),
  });

  let currentSnapshot = buildSnapshot();

  const emit = () => {
    currentSnapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      try {
        listener(currentSnapshot);
      } catch {
        /* isolate extension subscriber failure */
      }
    }
  };

  const load = async () => {
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    try {
      const res = await fetchImpl(`/api/bots/${target.botId}/activity?limit=${ACTIVITY_LIMIT}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`${res.status}`);
      const next = (await res.json()) as { rows?: ActivityRow[] };
      if (controller.signal.aborted) return;
      rawRows = Array.isArray(next.rows) ? next.rows : [];
      error = null;
      emit();
    } catch (cause) {
      if (controller.signal.aborted) return;
      error = cause instanceof Error ? cause.message : String(cause);
      emit();
    } finally {
      if (loadAbort === controller) loadAbort = null;
    }
  };

  const api: ActivityPanelApi = {
    snapshot: () => currentSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reload: () => load(),
    close: () => onClose(),
    jumpToThread(threadId) {
      if (threadId !== target.threadId && threadSet.has(threadId)) {
        onJump(threadId);
      }
    },
  };

  return {
    api,
    start() {
      if (active) return () => {};
      active = true;
      rawRows = null;
      error = null;
      emit();
      void load();
      stopLive = subscribeLive({
        onMissedFrames: () => {
          void load();
        },
        onFrame: (frame) => {
          if (frame.kind !== "runtime") return;
          const runtime = frame.event;
          if (!threadSet.has(runtime.threadId)) return;
          if (isRelevantRuntimeType(runtime.type)) {
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              settleTimer = null;
              void load();
            }, settleMs);
          }
        },
      });
      return () => {
        active = false;
        stopLive?.();
        stopLive = null;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        loadAbort?.abort();
        loadAbort = null;
      };
    },
    update(nextTarget, handlers) {
      const botChanged = nextTarget.botId !== target.botId;
      target = nextTarget;
      threadSet = new Set(nextTarget.threadIds);
      onClose = handlers.close;
      onJump = handlers.jumpToThread;
      if (botChanged && active) {
        rawRows = null;
        error = null;
        emit();
        void load();
      } else {
        emit();
      }
    },
  };
}

export function useActivitySlotAvailable(context?: UiExtensionContext): boolean {
  const catalog = useUiCatalog();
  return isUiExtensionAvailable("page", "activity", context, catalog);
}

/** Binds a narrow `ActivityPanelApi` to the selected bot and tears down live-frame listeners on unmount. */
export function useActivityPanelApi(bot: Bot): ActivityPanelApi {
  const { dispatch } = useStore();
  const focus = useActivityFocus(bot.id);
  const threadKey = [bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)].join("\n");
  const threadIds = useMemo(() => threadKey.split("\n"), [threadKey]);

  const target = useMemo<ActivityPanelTarget>(
    () => ({
      botId: bot.id,
      botName: bot.name,
      threadId: bot.threadId,
      threadIds,
      focus,
    }),
    [bot.id, bot.name, bot.threadId, threadIds, focus],
  );

  const handlersRef = useRef({
    close: () => dispatch({ type: "toggleActivity", open: false }),
    jumpToThread: (threadId: string) => dispatch({ type: "switchTask", botId: bot.id, threadId }),
  });
  handlersRef.current = {
    close: () => dispatch({ type: "toggleActivity", open: false }),
    jumpToThread: (threadId: string) => dispatch({ type: "switchTask", botId: bot.id, threadId }),
  };

  const controller = useMemo(
    () =>
      createActivityPanelController({
        target,
        close: () => handlersRef.current.close(),
        jumpToThread: (threadId) => handlersRef.current.jumpToThread(threadId),
      }),
    [bot.id],
  );

  useEffect(() => {
    controller.update(target, {
      close: () => handlersRef.current.close(),
      jumpToThread: (threadId) => handlersRef.current.jumpToThread(threadId),
    });
  }, [controller, target]);

  useEffect(() => controller.start(), [controller]);

  return controller.api;
}
