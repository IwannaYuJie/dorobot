import { CornerDownRight, Hand, RefreshCw } from "lucide-react";
import { t } from "@/lib/i18n";
import { useReactor } from "@/lib/cloud-guest";
import { shownPersonName } from "../../shared/bot-owner";
import { isChiefStoppedTurnName, PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import type { ResolvedSender, WireMessage } from "../../shared/wire";

export type ChiefInterruptBadge = NonNullable<WireMessage["chiefInterrupt"]>;

/** What a stopped row says: who stopped it when that was someone else, "You stopped this." to whoever did, or the Chief's interrupt reason. */
export function stoppedWords(
  name: string | undefined,
  stoppedBy: ResolvedSender | undefined,
  viewer: string,
  chiefInterrupt?: ChiefInterruptBadge,
): string {
  if (chiefInterrupt || isChiefStoppedTurnName(name)) {
    const chief = chiefInterrupt?.botName || stoppedBy?.name || t("chat.botExchange.teammate");
    const reason = chiefInterrupt?.reason?.trim();
    if (chiefInterrupt?.intervened) {
      return reason
        ? t("chat.turnIntervenedByChiefReason", { name: chief, reason })
        : t("chat.turnIntervenedByChief", { name: chief });
    }
    return reason
      ? t("chat.turnInterruptedByChiefReason", { name: chief, reason })
      : t("chat.turnInterruptedByChief", { name: chief });
  }
  if (name !== PERSON_STOPPED_TURN_NAME) return t("chat.turnStopped");
  return stoppedBy?.id && stoppedBy.id !== viewer ? t("chat.turnStoppedBy", { name: shownPersonName(stoppedBy.name) }) : t("chat.turnStoppedByYou");
}

/** A stopped turn, never an error. `name` is the row's tool name: distinguishes user Stop from Chief interrupt/intervention. */
export function CancelledTurnRow({
  onRetry,
  name,
  stoppedBy,
  chiefInterrupt,
}: {
  onRetry?: () => void;
  name?: string;
  stoppedBy?: ResolvedSender;
  chiefInterrupt?: ChiefInterruptBadge;
}) {
  const viewer = useReactor();
  const isChief = Boolean(chiefInterrupt || isChiefStoppedTurnName(name));
  const intervened = Boolean(chiefInterrupt?.intervened);
  const Icon = intervened ? CornerDownRight : Hand;
  return (
    <div
      role="status"
      data-chief-interrupt={isChief ? (intervened ? "intervene" : "stop") : undefined}
      className={isChief
        ? "inline-flex w-fit max-w-full flex-wrap items-center gap-1.5 rounded-xl border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[13px] text-ink"
        : "flex w-fit max-w-full flex-wrap items-center gap-2 text-[13px] text-ink-secondary"}
    >
      {isChief && <Icon size={13} aria-hidden="true" className="shrink-0 text-warning" />}
      <span className="min-w-0 break-words">{stoppedWords(name, stoppedBy, viewer, chiefInterrupt)}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <RefreshCw size={12} /> {t("chat.retry")}
        </button>
      )}
    </div>
  );
}
