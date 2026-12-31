import type { DeliveryTarget } from "../../shared/plugin-api/delivery.ts";
import { getMessageDb } from "../message-db.ts";
import { deliveryId, deliveryLedger, messageDeliveryCommand } from "./delivery.ts";
import type { MessageDraft, Store } from "../store.ts";

export function createMessageCommands(append: Store["appendMessage"]) {
  return {
    appendForDelivery(threadId: string, actionId: string, message: MessageDraft, destination: DeliveryTarget) {
      const { id, at } = append(threadId, message, messageDeliveryCommand(threadId, actionId, destination));
      return { id, at, deliveryId: deliveryId(destination, "message", id) };
    },
    recordCallDelivery(callId: string, destination: DeliveryTarget) {
      return deliveryLedger(getMessageDb()).recordCall(callId, destination);
    },
    appendDigest(threadId: string, message: MessageDraft & { kind: "digest"; turnId: string }) {
      const { id, at } = append(threadId, message, { kind: "digest.append", key: `${threadId}:${message.turnId}` });
      return { id, at };
    },
    appendCompaction(threadId: string, lastId: string | undefined, compaction: NonNullable<MessageDraft["compaction"]>) {
      const { id, at } = append(threadId, { role: "bot", kind: "compaction", compaction }, {
        kind: "compaction.append", key: `${threadId}:${lastId}:${compaction.firstKeptId}`,
      });
      return { id, at };
    },
  };
}
