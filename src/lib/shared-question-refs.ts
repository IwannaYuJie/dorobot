// Shared plain question references between a chief chat and a specialist's personal thread.
// Identity is always `(originThreadId, requestId)`; the original card remains the single source of truth.
import type { JobQuestionRef } from "../../shared/job-projection";
import { exchangeEnded, type BotExchangeEntry } from "./bot-exchanges";
import { isQuestionCard } from "./question-card";
import type { Bot, Group, Message } from "@/state/store";

export interface SharedQuestionItem {
  key: string;
  ref: JobQuestionRef;
  entry: BotExchangeEntry;
}

export function questionRefKey(ref: Pick<JobQuestionRef, "originThreadId" | "requestId">): string {
  return `${ref.originThreadId}:${ref.requestId}`;
}

export function isCardDecidedByBot(card: NonNullable<Message["card"]>): boolean {
  return card.answeredBy?.kind === "bot" && card.answered === "answer" && !card.dismissed && !card.expired && !card.stopped;
}

/** True only for an open, plain personal question card that matches the projected reference. */
export function isEligibleSharedQuestionMessage(message: Message | undefined, ref: JobQuestionRef): message is Message {
  if (!message || message.id !== ref.messageId || message.inbox) return false;
  const card = message.card;
  if (!card || card.requestId !== ref.requestId) return false;
  if (!isQuestionCard(card)) return false;
  if (card.answered || card.dismissed || card.expired || card.stopped || isCardDecidedByBot(card)) return false;
  return true;
}

/** Collects deduplicated active `questionRefs` belonging to personal specialist threads other than the open thread. */
export function collectSharedQuestionRefs(
  exchanges: readonly BotExchangeEntry[],
  currentThreadId: string | undefined,
  groups: readonly Group[] = [],
): SharedQuestionItem[] {
  const groupThreads = new Set(groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]));
  const seen = new Set<string>();
  const items: SharedQuestionItem[] = [];
  for (const entry of exchanges) {
    if (exchangeEnded(entry.state) || !entry.questionRefs?.length) continue;
    for (const ref of entry.questionRefs) {
      if (!ref.requestId || !ref.originThreadId || !ref.messageId) continue;
      if (ref.originThreadId === currentThreadId || groupThreads.has(ref.originThreadId)) continue;
      const key = questionRefKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ key, ref, entry });
    }
  }
  return items;
}

/** Reads an already-loaded copy of the original message from the store's bots before hitting the network. */
export function findLoadedQuestionMessage(bots: readonly Bot[], ref: JobQuestionRef): Message | undefined {
  for (const bot of bots) {
    if (bot.threadId !== ref.originThreadId) continue;
    const hit = bot.messages.find((message) => message.id === ref.messageId);
    if (hit) return hit;
  }
  return undefined;
}
