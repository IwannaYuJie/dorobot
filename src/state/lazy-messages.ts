// Helpers for on-demand per-conversation message hydration and SSE live-frame merge.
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
  options?: { replaceOnDisjoint?: boolean },
): Message[] {
  if (existing.length === 0) return [...fetched];
  if (fetched.length === 0) return [...existing];
  const fetchedIds = new Set(fetched.map((m) => m.id));
  let firstOverlap = -1;
  let lastOverlap = -1;
  for (let i = 0; i < existing.length; i += 1) {
    if (fetchedIds.has(existing[i]!.id)) {
      if (firstOverlap === -1) firstOverlap = i;
      lastOverlap = i;
    }
  }
  if (firstOverlap === -1) {
    return options?.replaceOnDisjoint ? [...fetched] : [...fetched, ...existing];
  }
  const head = firstOverlap > 0 ? existing.slice(0, firstOverlap) : [];
  const tail = lastOverlap + 1 < existing.length ? existing.slice(lastOverlap + 1) : [];
  return head.length === 0 && tail.length === 0 ? [...fetched] : [...head, ...fetched, ...tail];
}
