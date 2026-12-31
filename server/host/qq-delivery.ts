import type { DeliveryReceipt } from "../../shared/plugin-api/delivery.ts";
import type { createExtensionHost } from "../boot/extensions.ts";
import { getMessageDb } from "../message-db.ts";
type DeliveryEvent = { kind: "skipped" | "qq_sent" | "qq_failed"; botId: string; threadId: string; reason?: string; detail?: string };
import type { MessageDraft, Store } from "../store.ts";
import type { createTurnSettlement } from "../turns/settle.ts";
import { deliveryLedger } from "./delivery.ts";
import type { createMessageCommands } from "./message-commands.ts";

interface QqBubble {
  threadId: string;
  actionId: string;
  botId: string;
  name: string;
  draft: MessageDraft & { text: string };
}

interface QqHost {
  store: Pick<Store, "appendMessage">;
  commands: Pick<ReturnType<typeof createMessageCommands>, "appendForDelivery">;
  extensions: Pick<ReturnType<typeof createExtensionHost>, "current" | "sendQq">;
  settle: ReturnType<typeof createTurnSettlement>["settleDelivery"];
  allowed: () => boolean;
  live: () => boolean;
  credentials: () => { token: string; prefix: string } | null;
  count: () => void;
  audit: (event: DeliveryEvent) => void;
}

export function saveQqBubble({ threadId, actionId, botId, name, draft }: QqBubble, host: QqHost) {
  const allowed = host.allowed();
  const live = allowed && host.live();
  const credentials = allowed && !live && host.extensions.current("qq") ? host.credentials() : null;
  if (!credentials) {
    const { id } = host.store.appendMessage(threadId, draft);
    if (live) host.audit({ kind: "skipped", botId, threadId, reason: "qq_alert_skipped:live_thread_sync", detail: `msg=${id}` });
    return { id };
  }

  const { token, prefix } = credentials;
  const { id, deliveryId } = host.commands.appendForDelivery(threadId, actionId, draft, {
    channel: "qq", target: prefix,
  });
  async function deliver() {
    const ticket = deliveryLedger(getMessageDb()).claim(deliveryId);
    if (!ticket) return;
    let receipt: Pick<DeliveryReceipt, "outcome" | "result">;
    try {
      receipt = await host.extensions.sendQq({
        token, prefix,
        eventId: `hb-${id}`, title: `${name} 给你留了句话`, body: draft.text.slice(0, 180),
      });
    } catch {
      receipt = { outcome: "unknown", result: "missing_receipt" };
    }
    const applied = host.settle({ ...ticket, outcome: receipt.outcome, result: receipt.result }, () => {
      host.count();
      host.audit({ kind: "qq_sent", botId, threadId, detail: `msg=${id}` });
    });
    if (applied && receipt.outcome !== "success") {
      host.audit({ kind: "qq_failed", botId, threadId, reason: receipt.result ?? receipt.outcome });
    }
  }
  return { id, deliveryId, deliver };
}
