import {
  forgetTranscriptPositions,
  readTranscriptPosition,
  rememberTranscriptPosition,
  type RememberedTranscriptPosition,
} from "@/lib/transcript-follow";

export type ChatThreadAnchor = RememberedTranscriptPosition;

export interface ResolvedThreadAnchor {
  readonly atEnd: boolean;
  readonly messageId: string | null;
  readonly offsetWithinRow: number;
  readonly windowStart?: number;
  readonly windowEnd?: number | null;
}

/** Matches `useTranscriptViewport`'s key scheme (`ownerId:threadId`) so shell and views share one anchor table. */
export function threadPositionKey(ownerId: string, threadId: string): string {
  return `${ownerId}:${threadId}`;
}

export function saveThreadAnchor(ownerId: string, threadId: string, anchor: ChatThreadAnchor): void {
  rememberTranscriptPosition(threadPositionKey(ownerId, threadId), anchor);
}

export function readThreadAnchor(ownerId: string, threadId: string): ChatThreadAnchor | null {
  return readTranscriptPosition(threadPositionKey(ownerId, threadId)) ?? null;
}

/**
 * Resolves a thread's remembered scroll anchor against its visible messages so switching back lands on the
 * original message, or falls back to the end when the message is absent or the reader was following latest.
 */
export function resolveThreadAnchor(
  ownerId: string,
  threadId: string,
  messages: readonly { id: string }[],
): ResolvedThreadAnchor {
  const remembered = readThreadAnchor(ownerId, threadId);
  if (!remembered || remembered.atEnd || !remembered.rowId) {
    return { atEnd: true, messageId: null, offsetWithinRow: 0 };
  }
  const present = messages.some((message) => message.id === remembered.rowId);
  if (!present) {
    return { atEnd: true, messageId: null, offsetWithinRow: 0 };
  }
  return {
    atEnd: false,
    messageId: remembered.rowId,
    offsetWithinRow: remembered.offsetWithinRow ?? 0,
    ...(remembered.windowStart !== undefined ? { windowStart: remembered.windowStart } : {}),
    ...(remembered.windowEnd !== undefined ? { windowEnd: remembered.windowEnd } : {}),
  };
}

export function clearThreadAnchors(): void {
  forgetTranscriptPositions();
}
