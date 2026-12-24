import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Clock3 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import type { Task } from "@/state/store";

type Props = {
  botId: string;
  task: Task;
  compact?: boolean;
  embedded?: boolean;
  helperName?: string;
  now?: number;
  onRevoked?: () => void;
};

export function formatGrantServices(grant: NonNullable<Task["toolGrant"]>): string {
  return [...new Set(grant.allow.map((selector) => (selector.split(":")[1] || selector).toUpperCase()))].join(", ");
}

export function TemporaryToolGrant({ botId, task, compact, embedded, helperName, now, onRevoked }: Props) {
  const grant = task.toolGrant;
  return grant
    ? <ActiveGrant key={task.threadId} botId={botId} task={task} compact={compact} embedded={embedded} helperName={helperName} now={now} onRevoked={onRevoked} grant={grant} />
    : null;
}

function ActiveGrant({ botId, task, compact, embedded, helperName, now: externalNow, onRevoked, grant }: Props & { grant: NonNullable<Task["toolGrant"]> }) {
  const [localNow, setLocalNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<"ready" | "sending" | "done" | "error">("ready");
  const busy = useRef(false);
  const details = useId();
  const now = externalNow ?? localNow;
  const remaining = grant.expiresAt - now;
  useEffect(() => {
    if (externalNow !== undefined || remaining <= 0 || state === "done") return;
    const update = () => setLocalNow(Date.now());
    const timer = setTimeout(update, (remaining - 1) % 60_000 + 1);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [externalNow, remaining, state]);
  if (remaining <= 0 || state === "done") return null;
  const services = formatGrantServices(grant);
  const minutes = Math.ceil(remaining / 60_000);
  const label = t("chat.grant.remaining", { services, minutes });
  const compactLabel = t("chat.grant.compactRemaining", { services, minutes });
  const warning = t("chat.grant.warning");
  const sourceName = task.openedBy?.name ?? "";
  const revoke = async () => {
    if (busy.current) return;
    busy.current = true;
    setState("sending");
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}/tasks/${encodeURIComponent(task.threadId)}/tool-grant/revoke`, { method: "POST" });
      setState("done");
      onRevoked?.();
    } catch {
      busy.current = false;
      setState("error");
    }
  };

  if (embedded) {
    const fullTitle = helperName ? `${helperName} · ${compactLabel}` : compactLabel;
    return (
      <div
        data-tool-grant
        data-tool-grant-key={`${botId}:${task.threadId}`}
        className="rounded-[10px] px-1.5 py-1 text-[12px] leading-[17px] text-ink transition-colors duration-100 hover:bg-menu-hover"
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-tool-grant-toggle
            title={fullTitle}
            aria-expanded={expanded}
            aria-controls={expanded ? details : undefined}
            onClick={() => setExpanded((value) => !value)}
            className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-start"
          >
            <Clock3 size={13} aria-hidden="true" className="shrink-0 text-warning" />
            <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-1 tabular-nums">
              {helperName && <span className="truncate font-medium"><bdi>{helperName}</bdi></span>}
              {helperName && <span aria-hidden="true" className="hidden shrink-0 text-ink-tertiary sm:inline">·</span>}
              <span className="truncate text-[11px] leading-[15px] text-ink-secondary sm:text-[12px] sm:leading-[17px]">{compactLabel}</span>
            </span>
            <ChevronDown size={13} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform duration-150", expanded && "rotate-180")} />
          </button>
          <button
            type="button"
            data-tool-grant-revoke
            disabled={state === "sending"}
            title={warning}
            onClick={revoke}
            className="min-h-8 shrink-0 whitespace-nowrap rounded-md px-2 text-[12px] font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
          >
            {t("chat.grant.revoke")}
          </button>
        </div>
        {expanded && (
          <div id={details} data-tool-grant-details className="mt-1 space-y-1 break-words rounded-lg bg-ink/[0.04] px-2.5 py-2 text-[11px] leading-4 text-ink-secondary">
            <p className="font-medium text-ink tabular-nums">{fullTitle}</p>
            {sourceName && <p>{t("chat.grant.source", { name: sourceName })}</p>}
            <p>{t("chat.grant.expires", { time: new Date(grant.expiresAt).toLocaleString() })}</p>
            {grant.targets.length > 0 && <p>{t("chat.grant.targets", { targets: grant.targets.join(", ") })}</p>}
            <ul className="space-y-0.5 font-mono text-[11px] text-ink">
              {grant.allow.map((selector) => <li key={selector} dir="ltr" className="break-all">{selector}</li>)}
            </ul>
            <p>{warning}</p>
          </div>
        )}
        {state === "error" && <p role="alert" className="px-2 pb-1 text-[11px] text-danger">{t("chat.grant.failed")}</p>}
      </div>
    );
  }

  return (
    <div data-tool-grant className={cn("pointer-events-auto min-w-0 max-w-full rounded-xl border border-warning/30 bg-warning/10 px-2 text-[12px] text-ink",
      compact ? "self-center" : "mx-3 mb-1 sm:mx-5")}>
      <div className="flex flex-wrap items-center gap-x-2">
        <button type="button" className="flex min-h-9 min-w-0 flex-1 items-center gap-1 text-start font-medium"
          aria-expanded={expanded} aria-controls={expanded ? details : undefined} onClick={() => setExpanded(value => !value)}>
          <Clock3 size={14} aria-hidden="true" className="shrink-0 text-warning" />
          <span className="min-w-0 break-words tabular-nums">{helperName && <bdi>{helperName} · </bdi>}{label}</span>
          <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0", expanded && "rotate-180")} />
        </button>
        {!compact && <span className="hidden text-ink-secondary sm:inline">{t("chat.grant.source", { name: sourceName })}</span>}
        <button type="button" disabled={state === "sending"} title={warning} onClick={revoke}
          className="min-h-9 rounded-lg px-2 font-medium hover:bg-warning/15 disabled:opacity-50">{t("chat.grant.revoke")}</button>
      </div>
      {expanded && <div id={details} className="max-h-[28dvh] space-y-1 overflow-y-auto break-words pb-2">
        <p className={compact ? "" : "sm:hidden"}>{t("chat.grant.source", { name: sourceName })}</p>
        <p>{t("chat.grant.expires", { time: new Date(grant.expiresAt).toLocaleString() })}</p>
        {grant.targets.length > 0 && <p>{t("chat.grant.targets", { targets: grant.targets.join(", ") })}</p>}
        <ul className="font-mono">{grant.allow.map(selector => <li key={selector} dir="ltr">{selector}</li>)}</ul>
        <p>{warning}</p>
      </div>}
      {state === "error" && <p role="alert" className="pb-2">{t("chat.grant.failed")}</p>}
    </div>
  );
}
