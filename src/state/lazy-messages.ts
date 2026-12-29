// Helpers for on-demand per-conversation message hydration and SSE live-frame merge.
import { isOptimisticMessageId } from "./optimistic-send";
import type { Message } from "./store";

export const INITIAL_SELECTED_MESSAGE_COUNT = 40;

/**
 * Resolves which conversation id will be selected after hydrating bots & groups,
 * matching the reducer's exact precedence: current selection > resumeId > first bot.
 */
export function resolveHydratedSelectedId(
  currentSelectedId: string,
  resumeId: string | undefined,
  bots: ReadonlyArray<{ id: string; hidden?: boolean }>,
  groups: ReadonlyArray<{ id: string }>,
): string {
  const known = (id: string) => bots.some((b) => b.id === id) || groups.some((g) => g.id === id);
  if (currentSelectedId && known(currentSelectedId)) return currentSelectedId;
  const resumed =
    resumeId && (bots.some((b) => b.id === resumeId && !b.hidden) || groups.some((g) => g.id === resumeId))
      ? resumeId
      : "";
  return resumed || (bots[0]?.id ?? "");
}

/**
 * Merges a freshly fetched page of messages with any newer live SSE messages that
 * arrived while the request was in flight, preserving order and preventing duplicates.
 */
export function mergeHydratedConversationMessages(
  existing: readonly Message[],
  fetched: readonly Message[],
  options?: { replaceOnDisjoint?: boolean; atStart?: readonly Message[] },
): Message[] {
  if (existing.length === 0) return [...fetched];
  if (fetched.length === 0) return [...existing];
  const fetchedIds = new Set(fetched.map((m) => m.id));
  const atStart = options?.atStart;
  const original = atStart && atStart !== existing ? new Set(atStart) : null;
  const live = original ? new Map(existing.filter((m) => !original.has(m)).map((m) => [m.id, m])) : null;
  let headEnd = existing.findIndex((m) => fetchedIds.has(m.id));
  let tailStart: number;
  if (headEnd < 0) {
    if (options?.replaceOnDisjoint) return [...fetched];
    if (!atStart || !fetched[0]!.parentId) return [...fetched, ...existing];
    const newer = existing.findIndex((m) =>
      live?.has(m.id) || isOptimisticMessageId(m.id) || (m.parentId && fetchedIds.has(m.parentId)));
    headEnd = newer < 0 ? existing.length : newer;
    tailStart = headEnd;
  } else {
    tailStart = existing.findLastIndex((m) => fetchedIds.has(m.id)) + 1;
  }
  const headIds = new Set<string>();
  for (let i = 0; i < headEnd; i++) {
    const { id, parentId } = existing[i]!;
    if (i > 0 && parentId && !headIds.has(parentId)) break;
    headIds.add(id);
  }
  const first = fetched[0]!;
  const connected = headIds.size === headEnd &&
    (first.parentId ? headIds.has(first.parentId) : existing[headEnd]?.id === first.id);
  const head = connected ? existing.slice(0, headEnd) : [];
  const fetchedMessages = live ? fetched.map((m) => live.get(m.id) ?? m) : fetched;
  const fetchedSendIds = atStart
    ? new Set(fetched.map((m) => m.sendId).filter((id): id is string => Boolean(id)))
    : null;
  const unmatchedMid = atStart
    ? existing
        .slice(headEnd, tailStart)
        .filter((m) => !fetchedIds.has(m.id) && !(m.sendId && fetchedSendIds?.has(m.sendId)))
    : [];
  const rawTail = tailStart < existing.length ? existing.slice(tailStart) : [];
  const tail = fetchedSendIds
    ? rawTail.filter((m) => !(m.sendId && fetchedSendIds.has(m.sendId)))
    : rawTail;
  return head.length === 0 && unmatchedMid.length === 0 && tail.length === 0
    ? [...fetchedMessages]
    : [...head, ...fetchedMessages, ...unmatchedMid, ...tail];
}

type ConversationPage = { messages: Message[]; hasMore?: boolean };

export function mergeConversationTail(
  owner: ConversationPage,
  page: ConversationPage,
  atStart: readonly Message[] = owner.messages,
) {
  const messages = mergeHydratedConversationMessages(owner.messages, page.messages, { atStart });
  const first = owner.messages[0];
  const keptEarlier = first && !first.parentId && messages[0]?.id === first.id && page.messages[0]?.id !== first.id;
  const hasMore = keptEarlier
    ? (owner.hasMore ?? page.hasMore)
    : (page.hasMore ?? (first && !messages.some((m) => m.id === first.id) ? true : owner.hasMore));
  return { messages, hasMore };
}
