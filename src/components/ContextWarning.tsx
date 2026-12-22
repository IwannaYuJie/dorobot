import { useRef, useState } from "react";
import { Gauge } from "lucide-react";

import { cn } from "@/lib/cn";
import { roomContextWarnings, threadContextWarning } from "@/lib/context-warning";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { api, type Bot, type Group, type Message } from "@/state/store";
import { useOptionalStoreDispatch } from "@/state/store-select";
import { resetThreadSessionStatsOnFreshStart } from "@/state/session-stats";

const pill = "flex items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-[13px] text-ink";
const action = "rounded-full px-1.5 font-medium text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline";

export type ContextActionResult =
  | { status: "started" }
  | { status: "skipped"; message: string; reason?: string }
  | { status: "error"; message: string; code?: string }
  | { status: "ignored" };

export function useContextAction(dispatchOverride?: ReturnType<typeof useOptionalStoreDispatch>) {
  const fallbackDispatch = useOptionalStoreDispatch();
  const dispatch = dispatchOverride ?? fallbackDispatch;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const run = (path: string, body: unknown): Promise<ContextActionResult> => {
    if (pendingRef.current || pending) return Promise.resolve({ status: "ignored" });
    pendingRef.current = true;
    setPending(true);
    return api<{ ok?: boolean; skipped?: boolean; reason?: string; message?: Message | string | null; threadId?: string }>(path, {
      method: "POST",
      body: JSON.stringify(body),
    })
      .then((res): ContextActionResult => {
        if (res?.skipped) {
          const text = typeof res.message === "string" && res.message.trim()
            ? res.message.trim()
            : t("sessionStats.context.compactedHint");
          dispatch?.({ type: "notice", notice: { kind: "note", botName: null, text } });
          return { status: "skipped", message: text, reason: res.reason };
        }
        if (path.endsWith("/start-fresh")) {
          const bodyThreadId = body && typeof body === "object" && "threadId" in body
            ? (body as { threadId?: string }).threadId
            : undefined;
          const targetThreadId = res?.threadId ?? bodyThreadId;
          if (res?.message && typeof res.message === "object" && targetThreadId) {
            dispatch?.({ type: "messageAdded", threadId: targetThreadId, message: res.message });
          }
          if (targetThreadId) {
            const botMatch = path.match(/^\/api\/bots\/([^/]+)\/start-fresh$/);
            resetThreadSessionStatsOnFreshStart(targetThreadId, { botId: botMatch?.[1] ?? null });
          }
        }
        return { status: "started" };
      })
      .catch((cause): ContextActionResult => {
        const apiCode = cause instanceof ApiError && cause.body && typeof cause.body === "object" && "code" in cause.body
          ? String((cause.body as { code?: unknown }).code ?? "")
          : undefined;
        const message = cause instanceof ApiError && cause.status === 409 && apiCode === "thread_busy"
          ? t("contextWarning.busy")
          : cause instanceof Error
            ? cause.message
            : String(cause);
        dispatch?.({ type: "error", message });
        return { status: "error", message, code: apiCode };
      })
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
  };
  return { pending, isPending: () => pendingRef.current, run };
}

export function ThreadContextWarningView({ name, percent, busy, pending, onCompact }: {
  name: string; percent: number; busy: boolean; pending: boolean; onCompact: () => void;
}) {
  return (
    <span role="status" data-testid="context-warning" className={pill}
      title={t("contextWarning.threadHint", { name, percent })}>
      <Gauge size={13} className="shrink-0 text-warning" aria-hidden="true" />
      <span className="tabular-nums">{t("contextWarning.short", { percent })}</span>
      <button type="button" className={action} disabled={busy || pending} onClick={onCompact}
        title={busy ? t("contextWarning.busy") : undefined}>
        {pending ? t("contextWarning.compacting") : t("contextWarning.compactNow")}
      </button>
    </span>
  );
}

export function ThreadContextWarning({ bot, messages }: { bot: Bot; messages: readonly Message[] }) {
  const usage = bot.tasks?.find((task) => task.threadId === bot.threadId)?.usage;
  const warning = threadContextWarning(usage, messages);
  const { pending, run } = useContextAction();
  if (!warning) return null;
  return (
    <ThreadContextWarningView name={bot.name} percent={warning.percent} busy={Boolean(bot.busy)} pending={pending}
      onCompact={() => { void run(`/api/bots/${bot.id}/compact`, { threadId: bot.threadId }); }} />
  );
}

export function RoomContextBadge({ percent }: { percent: number }) {
  return (
    <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border border-app bg-warning"
      role="img" aria-label={t("contextWarning.short", { percent })} />
  );
}

export function RoomContextWarningsView({ warnings, pendingBotId, onCompact }: {
  warnings: ReturnType<typeof roomContextWarnings>;
  pendingBotId: string | null;
  onCompact: (botId: string) => void;
}) {
  if (!warnings.length) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="room-context-warnings">
      {warnings.map(({ bot, percent, requested }) => (
        <p key={bot.id} role="status" className={cn(pill, "w-fit")}>
          <Gauge size={13} className="shrink-0 text-warning" aria-hidden="true" />
          <span>{t("contextWarning.room", { name: bot.name, percent })}</span>
          {requested
            ? <span className="text-ink-secondary">{t("contextWarning.roomRequested")}</span>
            : <button type="button" className={action} disabled={pendingBotId === bot.id} onClick={() => onCompact(bot.id)}
              title={t("contextWarning.roomHint")}>
              {pendingBotId === bot.id ? t("contextWarning.compacting") : t("contextWarning.compactNow")}
            </button>}
        </p>
      ))}
    </div>
  );
}

export function RoomContextWarnings({ group, members }: { group: Group; members: readonly Bot[] }) {
  const warnings = roomContextWarnings(group, members);
  const { pending, run } = useContextAction();
  const [target, setTarget] = useState<string | null>(null);
  if (!warnings.length) return null;
  return (
    <div className="w-full px-5 pb-1">
      <RoomContextWarningsView warnings={warnings} pendingBotId={pending ? target : null} onCompact={(botId) => {
        setTarget(botId);
        void run(`/api/groups/${group.id}/members/${botId}/compact`, {});
      }} />
    </div>
  );
}
