import { Sparkles } from "lucide-react";
import { t } from "@/lib/i18n";
import { useLiveTurn } from "@/lib/stop-turn";
import { useStore } from "@/state/store";
import type { FirstReplyRescue } from "../../shared/first-reply-rescue";

export const QUIET_WAITING_NOTICE_CODES = new Set<string>([
  "chat.notice.acpWaitingModel",
  "chat.notice.acpWaitingCompressing",
  "chat.notice.acpCompressing",
  "chat.notice.acpBusy",
  "chat.notice.acpBetweenRequests",
  "chat.notice.acpQuietUnknown",
]);

export function isQuietWaitingNoticeCode(code: string | undefined): boolean {
  return typeof code === "string" && QUIET_WAITING_NOTICE_CODES.has(code);
}

/** Unified, lightweight cute waiting hint pill used for both first-reply waits and ACP quiet waits.
 * Gentle breathing sparkle respects prefers-reduced-motion, and never shows Switch AI / subscription buttons. */
export function WaitingHintPill({
  text,
  live = true,
  rescue = false,
}: {
  text: string;
  live?: boolean;
  rescue?: boolean;
}) {
  return (
    <div
      role="status"
      data-waiting-hint="cute"
      data-waiting-live={live ? "true" : "false"}
      {...(rescue ? { "data-first-reply-rescue": "" } : {})}
      className="inline-flex w-fit max-w-full items-center gap-2 rounded-full border border-hairline/40 bg-panel/90 px-3 py-1.5 text-[13px] leading-4 text-ink-secondary"
    >
      <Sparkles
        size={13}
        strokeWidth={1.8}
        aria-hidden="true"
        className={live ? "doro-waiting-hint-icon shrink-0 text-accent" : "shrink-0 text-ink-tertiary"}
      />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}

/** A first reply that is still taking a while: renders the same cute, lightweight waiting hint without any Switch AI bar.
 * Naturally disappears once the AI starts answering (settled). */
export function FirstReplyRescueRow({
  rescue,
  text,
  at,
  nameCode,
}: {
  rescue: FirstReplyRescue;
  text: string;
  at: number;
  nameCode?: string;
}) {
  const { state } = useStore();
  const seen = useLiveTurn(rescue.threadId);
  const bot = state.bots.find((candidate) => candidate.id === rescue.botId);
  const task = bot?.tasks?.find((candidate) => candidate.threadId === rescue.threadId);
  const group = rescue.groupId ? state.groups.find((candidate) => candidate.id === rescue.groupId) : undefined;
  const busy = rescue.groupId ? group?.busyBotId === rescue.botId : Boolean(task ? task.busy : bot?.threadId === rescue.threadId && bot.busy);
  const startedAt = rescue.groupId ? group?.turnStartedAt : task?.turnStartedAt;
  const live = !rescue.settled && !rescue.over && busy && (seen !== undefined ? seen === rescue.turnId : startedAt == null || startedAt <= at);
  if (rescue.settled) return null;
  const ai = state.instances.find((instance) => instance.instanceId === rescue.instanceId)?.displayName || rescue.ai;
  const displayText = !rescue.over && isQuietWaitingNoticeCode(nameCode)
    ? text
    : bot
      ? t(rescue.over ? "chat.rescue.over" : "chat.rescue.waiting", { bot: bot.name, ai })
      : text;
  return <WaitingHintPill text={displayText} live={live} rescue />;
}
