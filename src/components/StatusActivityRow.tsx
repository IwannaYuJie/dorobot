import { Info, RefreshCw } from "lucide-react";
import { t } from "@/lib/i18n";
import { statusActivity } from "@/lib/activity-runs";
import { useStore, type Message } from "@/state/store";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { bugReportFixedText } from "./BugReportNote";
import { FirstReplyRescueRow, isQuietWaitingNoticeCode, WaitingHintPill } from "./FirstReplyRescueRow";

const pill = "rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink hover:bg-raised";

function isSoftWaitingNoticeActive(
  message: Message,
  bots: ReturnType<typeof useStore>["state"]["bots"],
  groups: ReturnType<typeof useStore>["state"]["groups"],
): boolean {
  const containers: Array<{ messages: Message[]; busy: boolean }> = [];
  for (const bot of bots ?? []) {
    if (Array.isArray(bot.messages) && bot.messages.length > 0) {
      const activeTask = bot.tasks?.find((task) => task.threadId === bot.threadId);
      containers.push({ messages: bot.messages, busy: Boolean(bot.busy || activeTask?.busy) });
    }
  }
  for (const group of groups ?? []) {
    if (Array.isArray(group.messages) && group.messages.length > 0) {
      containers.push({ messages: group.messages, busy: Boolean(group.busyBotId) });
    }
  }

  for (const container of containers) {
    const idx = container.messages.findIndex((candidate) => candidate.id === message.id);
    if (idx === -1) continue;
    if (!container.busy) return false;
    for (let i = idx + 1; i < container.messages.length; i += 1) {
      const after = container.messages[i]!;
      if (message.turnId && after.turnId && after.turnId !== message.turnId) return false;
      if (after.role === "user") return false;
      if (after.role === "bot" && after.kind === "text") return false;
      if (after.role === "bot" && after.kind === "activity" && !isQuietWaitingNoticeCode(after.tool?.nameCode)) {
        return false;
      }
    }
    return true;
  }

  // Standalone rendering (e.g. isolated component preview/test without store transcript) stays visible.
  return true;
}

export function StatusActivityRow({ message }: { message: Message }) {
  const { state, dispatch } = useStore();
  const status = statusActivity(message);
  if (!status) return null;
  if (status.kind === "stopped") return <CancelledTurnRow name={message.tool?.name} stoppedBy={message.stoppedBy} chiefInterrupt={message.chiefInterrupt} />;
  if (message.tool?.rescue) {
    return (
      <FirstReplyRescueRow
        rescue={message.tool.rescue}
        text={status.text}
        at={message.at}
        nameCode={message.tool.nameCode}
      />
    );
  }
  if (status.kind === "notice" && isQuietWaitingNoticeCode(message.tool?.nameCode)) {
    if (!isSoftWaitingNoticeActive(message, state?.bots ?? [], state?.groups ?? [])) return null;
    return <WaitingHintPill text={status.text} live />;
  }
  const Icon = status.kind === "recovery" ? RefreshCw : Info;
  // A notice that signing in fixes (an AI signed out) opens the place to sign in again.
  if (status.kind === "notice" && message.tool?.setup === true) {
    return (
      <div role="status" className="flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
        <span className="flex min-w-0 items-start gap-2">
          <Icon size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{status.text}</span>
        </span>
        <button type="button" className={pill} title={t("chat.notice.signInHint")}
          onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })}>
          {t("chat.notice.signIn")}
        </button>
      </div>
    );
  }
  return (
    <div role="status" className="flex w-fit max-w-full items-start gap-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
      <Icon size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{(message.bugReport && bugReportFixedText(message.bugReport)) ?? status.text}</span>
    </div>
  );
}
