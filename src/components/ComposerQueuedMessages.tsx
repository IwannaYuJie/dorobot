import { useEffect, useState } from "react";
import { AlertTriangle, CornerDownRight, Pencil, Trash2 } from "lucide-react";

import type { SteerQueueReason } from "../../shared/wire";
import type { Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { replySnippet } from "@/lib/replies";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";

export interface QueuedEditRestoreTarget {
  text: string;
  replyToId?: string;
}

export function resolveQueuedReplyMessage(
  messages: readonly Message[] | undefined,
  replyToId: string | undefined,
): Message | undefined {
  if (!replyToId || !messages?.length) return undefined;
  return messages.find((message) => message.id === replyToId);
}

/** Restores a cancelled queued message back into the composer draft: text, citations/attachments, and reply strip. */
export function applyQueuedEditRestore(
  queued: QueuedEditRestoreTarget,
  messages: readonly Message[] | undefined,
  actions: {
    prependText: (text: string) => void;
    appendAttachments: (citations: CitationAttachment[]) => void;
    restoreReply?: (message: Message) => void;
  },
): { display: string; citations: CitationAttachment[]; restoredReply: Message | undefined } {
  const cited = splitTranscriptCitations(queued.text);
  if (cited.display) actions.prependText(cited.display);
  if (cited.citations.length) actions.appendAttachments(cited.citations);
  const restoredReply = resolveQueuedReplyMessage(messages, queued.replyToId);
  if (restoredReply) actions.restoreReply?.(restoredReply);
  return { display: cited.display, citations: cited.citations, restoredReply };
}

const ATTACHMENT_TAG = /<attached-(?:image|file)\s/;

function queuedMessageLabel(text: string): string {
  return splitTranscriptCitations(text).citations.length || ATTACHMENT_TAG.test(text) ? replySnippet(text, 500) : text;
}

export function composerCanSteerQueuedMessages(
  busy: boolean,
  locked: boolean,
  pendingCount: number,
  approvalPending = false,
): boolean {
  return busy && !locked && !approvalPending && pendingCount > 0;
}

export const DOUBLE_ENTER_STEER_WINDOW_MS = 1_500;

export function doubleEnterSteerWindowExpiresAt(
  prevPendingCount: number,
  pendingCount: number,
  busy: boolean,
  canSteer: boolean,
  now = Date.now(),
): number | null {
  if (!busy || !canSteer) return null;
  return pendingCount > prevPendingCount ? now + DOUBLE_ENTER_STEER_WINDOW_MS : null;
}

export function doubleEnterSteersQueue(
  windowExpiresAt: number,
  now: number,
  pendingCount: number,
  hasContent: boolean,
): boolean {
  return !hasContent && pendingCount > 0 && now < windowExpiresAt;
}

export function QueuedComposerMessages({
  items,
  onSteer,
  steerMode = "all",
  steering = false,
  steerInterrupts = false,
  waitingForTeammates = false,
  onCancel,
  onEdit,
  oneThreadPerBot = false,
  onSeePlans,
}: {
  items: Array<{ queueId: string; text: string; reason?: SteerQueueReason; blockedBy?: "images" | "busy"; why?: string }>;
  oneThreadPerBot?: boolean;
  onSeePlans?: () => void;
  onSteer?: () => void;
  steerMode?: "all" | "next";
  steering?: boolean;
  steerInterrupts?: boolean;
  waitingForTeammates?: boolean;
  onCancel: (queueId: string) => void;
  onEdit?: (queueId: string) => void;
}) {
  const interruptsTeammates = Boolean(steerInterrupts && waitingForTeammates);
  const headQueueId = items[0]?.queueId ?? "";
  const [confirmingInterrupt, setConfirmingInterrupt] = useState(false);

  useEffect(() => {
    setConfirmingInterrupt(false);
  }, [interruptsTeammates, steering, headQueueId]);

  useEffect(() => {
    if (!confirmingInterrupt) return;
    const timer = window.setTimeout(() => setConfirmingInterrupt(false), 6_000);
    return () => window.clearTimeout(timer);
  }, [confirmingInterrupt]);

  if (!items.length) return null;

  const multiple = items.length > 1;
  const steerLabel = steering
    ? t("composer.queued.steering")
    : interruptsTeammates
      ? multiple
        ? t(steerMode === "all" ? "composer.queued.stopAllAndSendAll" : "composer.queued.stopAllAndSendNext")
        : t("composer.queued.stopAllAndSend")
      : steerInterrupts
        ? multiple
          ? t(steerMode === "all" ? "composer.queued.stopAndSendAll" : "composer.queued.stopAndSendNext")
          : t("composer.queued.stopAndSend")
        : multiple
          ? steerMode === "all"
            ? t("composer.queued.steerAll")
            : t("composer.queued.steerNext")
          : t("composer.queued.steer");
  const steerDescription = interruptsTeammates
    ? t("composer.queued.stopAllTeammatesHint")
    : steerInterrupts
      ? multiple
        ? steerMode === "all"
          ? t("composer.queued.steerAllInterruptHint", { count: items.length })
          : t("composer.queued.steerNextInterruptHint")
        : t("composer.queued.steerInterruptHint")
      : multiple
        ? steerMode === "all"
          ? t("composer.queued.steerAllHint", { count: items.length })
          : t("composer.queued.steerNextHint")
        : t("composer.queued.steerHint");

  const handleSteerClick = () => {
    if (!onSteer || steering) return;
    if (interruptsTeammates && !confirmingInterrupt) {
      setConfirmingInterrupt(true);
      return;
    }
    setConfirmingInterrupt(false);
    onSteer();
  };

  return (
    <div
      className="relative z-[1] mx-3 -mb-3 max-h-36 overflow-y-auto rounded-t-2xl border border-b-0 border-hairline/40 bg-raised/95 pb-3 shadow-sm backdrop-blur-sm max-md:mb-1 max-md:rounded-2xl max-md:border-b max-md:pb-0"
      aria-label={
        items.length === 1
          ? t("composer.queued.regionOne")
          : t("composer.queued.regionMany", { count: items.length })
      }
      aria-live="polite"
    >
      {confirmingInterrupt && interruptsTeammates && onSteer && (
        <div
          role="alert"
          data-teammate-interrupt-confirm=""
          className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline/30 bg-danger/10 px-3 py-2 text-[12px] text-danger"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
            <span>{t("composer.queued.confirmStopTeammates")}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setConfirmingInterrupt(false)}
              className="rounded-md px-2 py-1 text-[12px] font-medium text-ink-secondary hover:bg-raised-hover hover:text-ink"
            >
              {t("composer.queued.confirmCancel")}
            </button>
            <button
              type="button"
              data-teammate-interrupt-confirm-action=""
              onClick={() => {
                setConfirmingInterrupt(false);
                onSteer();
              }}
              disabled={steering}
              className="rounded-md bg-danger/15 px-2.5 py-1 text-[12px] font-medium text-danger hover:bg-danger/25 disabled:cursor-wait disabled:opacity-60"
            >
              {t("composer.queued.confirmStopTeammatesAction")}
            </button>
          </div>
        </div>
      )}
      {(() => {
        const explicitWhys = [...new Set(items.map((item) => item.why?.trim()).filter((text): text is string => Boolean(text)))];
        const withoutWhy = items.filter((item) => !item.why?.trim());
        const hasGroupTurn = withoutWhy.some((item) => item.reason === "group-turn");
        const hasCapacity = withoutWhy.some((item) => item.reason === "capacity");
        const hasBlockedImages = withoutWhy.some((item) => !item.reason && item.blockedBy === "images");
        const hasBlockedBusy = withoutWhy.some((item) => !item.reason && item.blockedBy === "busy");
        return (
          <>
            {explicitWhys.map((why) => (
              <p key={why} data-queued-why="" dir="auto" className="px-3 pt-2 text-[12px] text-ink-secondary">{why}</p>
            ))}
            {hasGroupTurn && (
              <p className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.groupTurn")}</p>
            )}
            {hasCapacity && (
              <p className="px-3 pt-2 text-[12px] text-ink-secondary">
                {t(oneThreadPerBot ? "composer.queued.capacityStarter" : "composer.queued.capacity")}
                {oneThreadPerBot && onSeePlans && <>{" "}<button type="button" className="underline" onClick={onSeePlans}>{t("composer.queued.seePlans")}</button></>}
              </p>
            )}
            {hasBlockedImages && (
              <p data-queued-blocked-by="images" className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.blockedImages")}</p>
            )}
            {hasBlockedBusy && (
              <p data-queued-blocked-by="busy" className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.blockedBusy")}</p>
            )}
          </>
        );
      })()}
      <ul className="divide-y divide-hairline/25" aria-label={t("composer.queued.list")}>
        {items.map((item, index) => {
          const label = queuedMessageLabel(item.text);
          return <li key={item.queueId} className="flex min-h-10 min-w-0 items-center gap-2 px-2.5 py-1.5">
            <CornerDownRight
              size={14}
              strokeWidth={1.8}
              className="shrink-0 text-ink-secondary"
              aria-hidden="true"
            />
            <span dir="auto" className="min-w-0 flex-1 truncate text-[14px] text-ink" title={label}>
              {label}
            </span>
            {index === 0 && onSteer && (
              <button
                type="button"
                onClick={handleSteerClick}
                disabled={steering}
                aria-label={steering ? t("composer.queued.steeringAria") : steerInterrupts ? steerLabel : steerDescription}
                title={steerDescription}
                className={
                  interruptsTeammates
                    ? "flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-danger outline-none hover:bg-danger/10 focus-visible:ring-2 focus-visible:ring-danger/50 disabled:cursor-wait disabled:opacity-60"
                    : "flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-wait disabled:opacity-60"
                }
              >
                {interruptsTeammates ? (
                  <AlertTriangle
                    size={13}
                    strokeWidth={2}
                    className={steering ? "animate-pulse" : undefined}
                    aria-hidden="true"
                  />
                ) : (
                  <CornerDownRight
                    size={13}
                    strokeWidth={2}
                    className={steering ? "animate-pulse" : undefined}
                    aria-hidden="true"
                  />
                )}
                {steerLabel}
              </button>
            )}
            {onEdit && (
              <button
                type="button"
                onClick={() => onEdit(item.queueId)}
                aria-label={t("composer.queued.editAria", { index: index + 1, count: items.length })}
                title={t("composer.queued.editTitle")}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <Pencil size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onCancel(item.queueId)}
              aria-label={t("composer.queued.deleteAria", { index: index + 1, count: items.length })}
              title={t("composer.queued.deleteTitle")}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </li>;
        })}
      </ul>
    </div>
  );
}
