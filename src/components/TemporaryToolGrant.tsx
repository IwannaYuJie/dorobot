import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Clock3 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import type { Task } from "@/state/store";

type Props = { botId: string; task: Task; compact?: boolean; helperName?: string };

export function TemporaryToolGrant({ botId, task, compact, helperName }: Props) {
  const grant = task.toolGrant;
  return grant ? <ActiveGrant key={task.threadId} botId={botId} task={task} compact={compact} helperName={helperName} grant={grant} /> : null;
}

function ActiveGrant({ botId, task, compact, helperName, grant }: Props & { grant: NonNullable<Task["toolGrant"]> }) {
  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<"ready" | "sending" | "done" | "error">("ready");
  const busy = useRef(false);
  const details = useId();
  const remaining = grant.expiresAt - now;
  useEffect(() => {
    if (remaining <= 0 || state === "done") return;
    const update = () => setNow(Date.now());
    const timer = setTimeout(update, (remaining - 1) % 60_000 + 1);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [remaining, state]);
  if (remaining <= 0 || state === "done") return null;
  const services = [...new Set(grant.allow.map(selector => selector.split(":")[1]?.toUpperCase()))].join(", ");
  const label = t("chat.grant.remaining", { services, minutes: Math.ceil(remaining / 60_000) });
  const warning = t("chat.grant.warning");
  const revoke = async () => {
    if (busy.current) return;
    busy.current = true;
    setState("sending");
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}/tasks/${encodeURIComponent(task.threadId)}/tool-grant/revoke`, { method: "POST" });
      setState("done");
    } catch {
      busy.current = false;
      setState("error");
    }
  };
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
        {!compact && <span className="hidden text-ink-secondary sm:inline">{t("chat.grant.source", { name: task.openedBy?.name ?? "" })}</span>}
        <button type="button" disabled={state === "sending"} title={warning} onClick={revoke}
          className="min-h-9 rounded-lg px-2 font-medium hover:bg-warning/15 disabled:opacity-50">{t("chat.grant.revoke")}</button>
      </div>
      {expanded && <div id={details} className="max-h-[28dvh] space-y-1 overflow-y-auto break-words pb-2">
        <p className={compact ? "" : "sm:hidden"}>{t("chat.grant.source", { name: task.openedBy?.name ?? "" })}</p>
        <p>{t("chat.grant.expires", { time: new Date(grant.expiresAt).toLocaleString() })}</p>
        {grant.targets.length > 0 && <p>{t("chat.grant.targets", { targets: grant.targets.join(", ") })}</p>}
        <ul className="font-mono">{grant.allow.map(selector => <li key={selector} dir="ltr">{selector}</li>)}</ul>
        <p>{warning}</p>
      </div>}
      {state === "error" && <p role="alert" className="pb-2">{t("chat.grant.failed")}</p>}
    </div>
  );
}
