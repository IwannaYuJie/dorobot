import type { DeliveryReceipt } from "../../shared/plugin-api/delivery.ts";
import { deliveryLedger } from "../host/delivery.ts";
import { getMessageDb } from "../message-db.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { RetiredTurnRegistry } from "../turn-dispatch-guard.ts";

type Completed = Extract<RuntimeEvent, { type: "turn.completed" }>;
type Usage = NonNullable<Completed["usage"]>;
type Context = { tokens?: number; window?: number };

export function turnKey(event: RuntimeEvent) {
  return JSON.stringify([event.threadId, event.turnId ?? event.eventId]);
}

export function replyKey(event: RuntimeEvent) {
  const { threadId, turnId, itemId, eventId } = event;
  const item = turnId && itemId && !itemId.startsWith("text-") ? itemId : undefined;
  return JSON.stringify([threadId, turnId, "reply", item ?? eventId]);
}

function receipt(event: RuntimeEvent) {
  const { threadId, turnId, type, eventId } = event;
  if (type === "turn.completed") return turnKey(event);
  if (type === "item.completed" && event.itemType === "assistant_text") return replyKey(event);
  if (type === "request.opened" || type === "request.resolved" || type === "item.completed" || type === "runtime.error") {
    return JSON.stringify([threadId, turnId, type, eventId]);
  }
}

export function createTurnSettlement() {
  const applied = new RetiredTurnRegistry();
  const tools = new Map<string, Map<string, string>>();
  const turnUsage = new Map<string, Usage>();
  const turnContext = new Map<string, Context>();

  const dataKey = (threadId: string, turnId?: string) => JSON.stringify([threadId, turnId]);

  function record(event: Extract<RuntimeEvent, { type: "thread.token-usage.updated" }>) {
    const key = dataKey(event.threadId, event.turnId);
    const { input, output, cachedInput, cacheWrite, contextTokens, contextWindow } = event;
    turnUsage.set(key, { input, output, cachedInput, cacheWrite });
    if (contextTokens !== undefined || contextWindow !== undefined) {
      turnContext.set(key, { tokens: contextTokens, window: contextWindow });
    }
  }

  function startTool(event: RuntimeEvent, messageId: string) {
    if (!event.itemId) return;
    const key = dataKey(event.threadId, event.turnId);
    const items = tools.get(key) ?? new Map<string, string>();
    items.set(event.itemId, messageId);
    tools.set(key, items);
  }

  function finishTool(event: RuntimeEvent) {
    if (!event.itemId) return;
    const key = dataKey(event.threadId, event.turnId);
    const items = tools.get(key);
    const id = items?.get(event.itemId);
    items?.delete(event.itemId);
    if (!items?.size) tools.delete(key);
    return id;
  }

  function clear(threadId: string, turnId?: string) {
    const key = dataKey(threadId, turnId);
    turnUsage.delete(key);
    turnContext.delete(key);
    tools.delete(key);
  }

  function takeUsage(event: Completed) {
    const key = dataKey(event.threadId, event.turnId);
    const tokens = event.usage ?? turnUsage.get(key);
    const lastContext = turnContext.get(key);
    clear(event.threadId, event.turnId);
    return { tokens, lastContext };
  }

  function alreadyApplied(event: RuntimeEvent) {
    return applied.has(receipt(event));
  }

  function apply(event: RuntimeEvent, fold: (event: RuntimeEvent) => void) {
    const key = receipt(event);
    if (key && applied.has(key)) return;
    if (key) applied.retire(key);
    fold(event);
  }

  function settleDelivery(receipt: DeliveryReceipt, onSuccess?: () => void) {
    const applied = deliveryLedger(getMessageDb()).settle(receipt);
    if (applied && receipt.outcome === "success") onSuccess?.();
    return applied;
  }

  return { turnUsage, turnContext, startTool, finishTool, clear, record, takeUsage, alreadyApplied, apply, settleDelivery };
}
