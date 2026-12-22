// A card that asked whether a bot may contact another, left open on disk by an earlier version. Nothing can answer it any
// more, and an open card locks the composer.
import { openCardRows, optionCardsForTools } from "../message-db.ts";
import type { Store } from "../store.ts";

const PEER_CARD_TOOLS = ["ask_bot", "delegate_bot", "post_to_room"];

export function dismissLeftoverPeerCards(store: Pick<Store, "bots" | "groups" | "messagesFor" | "patchMessage">): number {
  const threads = new Set([...store.bots, ...store.groups].flatMap((owner) => [owner.threadId, ...(owner.tasks ?? []).map((task) => task.threadId)]));
  let dismissed = 0;
  for (const { threadId, messageId } of optionCardsForTools(PEER_CARD_TOOLS)) {
    if (!threads.has(threadId)) continue;
    const card = store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
    if (!card?.requestId || card.answered || card.dismissed) continue;
    if (store.patchMessage(threadId, messageId, { card: { ...card, answered: "deny", dismissed: true } })) dismissed += 1;
  }
  return dismissed;
}

export function expireToolCards(store: Pick<Store, "messagesFor" | "patchMessage">, personal: (threadId: string) => boolean): number {
  let expired = 0;
  for (const { threadId, id } of openCardRows()) {
    if (!personal(threadId)) continue;
    const card = store.messagesFor(threadId).find(line => line.id === id)?.card;
    if (!card?.tool || card.requestType === "question" || card.questionRequest ||
        (card.title !== "Approval needed" && card.title !== "Local computer approval")) continue;
    if (store.patchMessage(threadId, id, { card: { ...card, expired: true, options: [] } })) expired++;
  }
  return expired;
}
