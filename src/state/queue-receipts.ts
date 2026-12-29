// Queued-message chips and their receipts: a queued send shows as a chip until
// its message lands, and a consumed id keeps a slower POST from adding it back.
import type { SteerQueueReason } from "../../shared/wire";
import type { Action, AppState, Message } from "./store";

export type QueueBlockedBy = "images" | "busy";

export interface QueuedSendReceipt {
  threadId: string;
  queueId: string;
  reason?: SteerQueueReason;
  blockedBy?: QueueBlockedBy;
  why?: string;
}

export type SteerQueueReceipt =
  | { kind: "steered"; threadId: string; messages: Message[]; queueIds: string[] }
  | { kind: "queued"; blockedBy?: QueueBlockedBy; why?: string }
  | { kind: "none" };

const MAX_CONSUMED_QUEUE_IDS = 64;

export function parseQueueBlockedBy(value: unknown): QueueBlockedBy | undefined {
  return value === "images" || value === "busy" ? value : undefined;
}

export function parseQueueReason(value: unknown): SteerQueueReason | undefined {
  return value === "capacity" || value === "group-turn" ? value : undefined;
}

export function parseQueueWhy(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function parseQueuedSendReceipt(body: unknown): QueuedSendReceipt | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  if (raw.queued !== true || typeof raw.threadId !== "string" || typeof raw.queueId !== "string") return null;
  const reason = parseQueueReason(raw.reason);
  const blockedBy = parseQueueBlockedBy(raw.blockedBy);
  const why = parseQueueWhy(raw.why);
  return {
    threadId: raw.threadId,
    queueId: raw.queueId,
    ...(reason ? { reason } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(why ? { why } : {}),
  };
}

export function parseSteerReceipt(body: unknown): SteerQueueReceipt {
  if (!body || typeof body !== "object") return { kind: "none" };
  const raw = body as Record<string, unknown>;
  if (raw.steered === true && Array.isArray(raw.messages) && typeof raw.threadId === "string") {
    const queueIds = Array.isArray(raw.queueIds)
      ? raw.queueIds.filter((id): id is string => typeof id === "string")
      : [];
    return { kind: "steered", threadId: raw.threadId, messages: raw.messages as Message[], queueIds };
  }
  if (raw.queued === true) {
    const blockedBy = parseQueueBlockedBy(raw.blockedBy);
    const why = parseQueueWhy(raw.why);
    return { kind: "queued", ...(blockedBy ? { blockedBy } : {}), ...(why ? { why } : {}) };
  }
  return { kind: "none" };
}

/** Light notice for a queued/held steer receipt: explicit server `why` wins over `blockedBy`. */
export function queueNoticeFor(receipt: { blockedBy?: QueueBlockedBy; why?: string }): AppState["notice"] {
  if (receipt.why) return { kind: "note", botName: null, text: receipt.why };
  if (receipt.blockedBy === "images") return { kind: "steer-images", botName: null };
  if (receipt.blockedBy === "busy") return { kind: "steer-busy", botName: null };
  return null;
}

export function handleSteerReceipt(
  body: unknown,
  rawDispatch: (action: Action) => void,
  notify: (notice: NonNullable<AppState["notice"]>) => void,
): void {
  const parsed = parseSteerReceipt(body);
  if (parsed.kind === "steered") {
    for (const message of parsed.messages) {
      rawDispatch({ type: "messageAdded", threadId: parsed.threadId, message });
    }
    for (const queueId of parsed.queueIds) {
      rawDispatch({ type: "consumePendingQueued", threadId: parsed.threadId, queueId });
    }
    return;
  }
  if (parsed.kind === "queued") {
    const notice = queueNoticeFor(parsed);
    if (notice) notify(notice);
  }
}

export function handleSendReceipt(
  body: unknown,
  meta: { sendId: string; text: string; replyToId?: string; notifyQueued?: boolean },
  rawDispatch: (action: Action) => void,
  notify: (notice: NonNullable<AppState["notice"]>) => void,
): "sent" | "queued" | null {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  if (raw?.message && typeof raw.threadId === "string") {
    rawDispatch({ type: "messageAdded", threadId: raw.threadId, message: raw.message as Message });
    rawDispatch({ type: "forkPanelMessage", threadId: raw.threadId, message: raw.message as Message });
  }
  const queued = parseQueuedSendReceipt(raw);
  if (queued) {
    rawDispatch({ type: "optimisticMessageRemoved", threadId: queued.threadId, sendId: meta.sendId });
    rawDispatch({
      type: "pendingQueued",
      threadId: queued.threadId,
      queueId: queued.queueId,
      text: meta.text,
      replyToId: meta.replyToId,
      ...(queued.reason ? { reason: queued.reason } : {}),
      ...(queued.blockedBy ? { blockedBy: queued.blockedBy } : {}),
      ...(queued.why ? { why: queued.why } : {}),
    });
    if (meta.notifyQueued || queued.blockedBy === "images") {
      const notice = queueNoticeFor(queued);
      if (notice) notify(notice);
    }
    return "queued";
  }
  if (raw?.message && typeof raw.threadId === "string") return "sent";
  return null;
}

export function rememberConsumedQueueId(
  consumed: AppState["consumedQueueIds"],
  queueId: string,
): AppState["consumedQueueIds"] {
  const next = { ...consumed, [queueId]: true as const };
  const overflow = Object.keys(next).length - MAX_CONSUMED_QUEUE_IDS;
  if (overflow > 0) {
    for (const id of Object.keys(next).slice(0, overflow)) delete next[id];
  }
  return next;
}

interface QueueReceiptSnapshot {
  messages?: Message[];
}

/** Leaves a tombstone so a slower POST continuation cannot add a drained chip back. */
export function reconcileSnapshotQueues(
  state: AppState,
  conversations: QueueReceiptSnapshot[],
): AppState {
  const landed: Array<{ queueId: string; at: number }> = [];
  for (const conversation of conversations) {
    for (const message of conversation.messages ?? []) {
      if (message.queueId) landed.push({ queueId: message.queueId, at: message.at });
    }
  }
  if (landed.length === 0) return state;

  const landedIds = new Set(landed.map((entry) => entry.queueId));
  const pendingQueued: AppState["pendingQueued"] = {};
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    const waiting = entries.filter((entry) => !landedIds.has(entry.queueId));
    if (waiting.length > 0) pendingQueued[threadId] = waiting;
  }

  let consumedQueueIds: AppState["consumedQueueIds"] = {};
  landed.sort((left, right) => left.at - right.at);
  for (const entry of landed) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
  }
  // Live receipts are newer than any loaded history; never evict them for a late POST.
  for (const queueId of Object.keys(state.consumedQueueIds)) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, queueId);
  }
  return { ...state, pendingQueued, consumedQueueIds };
}

export function replaceBotQueues(state: AppState, queues: AppState["pendingQueued"]): AppState {
  const groupThreads = new Set(state.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]));
  const liveIds = new Set(Object.values(queues).flatMap((entries) => entries.map((entry) => entry.queueId)));
  const pendingQueued = { ...queues };
  let consumedQueueIds = state.consumedQueueIds;
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    if (groupThreads.has(threadId)) pendingQueued[threadId] = entries;
    else for (const entry of entries) {
      if (!liveIds.has(entry.queueId)) consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
    }
  }
  return { ...state, pendingQueued, consumedQueueIds };
}
