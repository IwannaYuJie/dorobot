import { newId, type ProviderAdapter, type RequestOutcome, type RuntimeEvent } from "../contracts.ts";
import type { TurnExecution } from "./execution.ts";

type Decision = Parameters<ProviderAdapter["respondToRequest"]>[2];
type Opened = Extract<RuntimeEvent, { type: "request.opened" }>;
type Resolved = Extract<RuntimeEvent, { type: "request.resolved" }>;
type Reply = { answer(decision: Decision): Promise<RequestOutcome>; release?(): void };
export const nativeReply = Symbol("nativeReply");
type Pending = Partial<Reply> & { execution: TurnExecution; turnId: string; nativeTurnId?: string; nativeId: string };

export function createReplyTargets() {
  const pending = new Map<string, Pending>();

  function close(id: string) {
    const target = pending.get(id);
    pending.delete(id);
    target?.release?.();
  }

  function open(event: Opened & { [nativeReply]?: Reply }, execution: TurnExecution, turnId: string, adapter: ProviderAdapter, nativeTurnId = event.turnId) {
    const { [nativeReply]: route, requestId: nativeId, ...card } = event;
    if (!nativeId) return event;
    for (const [id, target] of pending) {
      if (target.nativeId !== nativeId || target.execution.threadId !== execution.threadId) continue;
      if (target.execution === execution) return { ...card, requestId: id };
      if (target.execution.instanceId === execution.instanceId && target.execution.revision === execution.revision) close(id);
    }
    // Provider request ids are local to a process and can recur after a restart.
    const requestId = newId();
    pending.set(requestId, { execution, turnId, nativeTurnId, nativeId,
      ...(route ?? { answer: decision => adapter.respondToRequest(execution.threadId, nativeId, decision) }) });
    return { ...card, requestId };
  }

  function identify(execution: TurnExecution, nativeTurnId: string) {
    for (const target of pending.values()) {
      if (target.execution === execution) target.nativeTurnId = nativeTurnId;
    }
  }

  function resolve(event: Resolved, execution?: TurnExecution) {
    for (const [id, target] of pending) {
      if (target.nativeId !== event.requestId || target.execution.threadId !== event.threadId) continue;
      if (execution ? execution !== target.execution : event.providerInstanceId !== target.execution.instanceId ||
        (event.turnId && event.turnId !== target.turnId && event.turnId !== target.nativeTurnId)) continue;
      close(id);
      return { execution: target.execution, event: { ...event, turnId: target.turnId, requestId: id } };
    }
  }

  async function respondToRequest(threadId: string, id: string, decision: Decision): Promise<RequestOutcome> {
    const target = pending.get(id);
    if (target?.execution.threadId !== threadId || !target.answer) return "unavailable";
    const answer = target.answer;
    delete target.answer;
    try {
      return await answer(decision);
    } finally {
      close(id);
    }
  }

  function clear(matches: (execution: TurnExecution) => boolean) {
    for (const [id, target] of pending) if (matches(target.execution)) close(id);
  }

  return { open, identify, resolve, respondToRequest, close, clear };
}
