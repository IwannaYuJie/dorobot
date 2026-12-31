import type { createExtensionHost } from "../boot/extensions.ts";
import { EmailError, type MailDelivery, type MailReply } from "../email/client.ts";
import { getMessageDb } from "../message-db.ts";
import { deliveryLedger } from "./delivery.ts";

export function createMailDelivery(extensions: Pick<ReturnType<typeof createExtensionHost>, "current" | "sendMail">): MailDelivery {
  return async input => {
    if (!extensions.current("mail")) throw new EmailError("refused", "Email sending is unavailable.");
    const ledger = deliveryLedger(getMessageDb());
    const id = ledger.recordCall(input.messageId, { channel: "mail", target: input.envelope.from || "" });
    const ticket = ledger.claim(id);
    if (!ticket) return { outcome: "unknown" };
    let receipt: MailReply;
    try {
      receipt = await extensions.sendMail(input);
    } catch {
      receipt = { outcome: "unknown" };
    }
    ledger.settle({ ...ticket, outcome: receipt.outcome, result: receipt.outcome === "unsent" ? receipt.error.code : input.messageId });
    return receipt;
  };
}
