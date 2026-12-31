import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ProviderInstance, RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import type { createTurnOwnership } from "./ownership.ts";
import { createReplyTargets } from "./reply-target.ts";
import type { TurnOwner } from "../turn-resources.ts";

export type TurnTask = Pick<TurnOwner, "threadId" | "generation"> & { runId?: string; assignmentId?: string; model?: string };
export type TurnExecution = Readonly<TurnTask & { executionId: string; instanceId: string; revision: string }>;

type Binding = {
  execution: TurnExecution;
  engine: ProviderInstance;
  turnId?: string;
  nativeTurnId?: string;
};

export function createTurnExecutions(
  revision: (engine: ProviderInstance) => string,
  ownership: Pick<ReturnType<typeof createTurnOwnership>, "claimProviderId" | "bindInternalCapabilityToProviderTurn">,
  release?: (threadId: string, turnId?: string) => void,
) {
  const replies = createReplyTargets();
  const channel = new AsyncLocalStorage<TurnExecution>();
  const receipts = new WeakMap<TurnExecution, string | null>();
  const threads = new Map<string, Map<string, Binding>>();

  function bind(task: TurnTask, engine: ProviderInstance) {
    const { threadId } = task;
    const execution: TurnExecution = Object.freeze({
      ...task, executionId: randomUUID(), instanceId: engine.instanceId, revision: revision(engine),
    });
    const targets = threads.get(threadId) ?? new Map<string, Binding>();
    const binding: Binding = { execution, engine };
    const previous = targets.get(engine.instanceId);
    if (previous) release?.(threadId, previous.turnId);
    targets.delete(engine.instanceId);
    targets.set(engine.instanceId, binding);
    threads.set(threadId, targets);
    return binding;
  }

  function target(threadId: string, instanceId?: string) {
    const targets = threads.get(threadId);
    if (!targets) return;
    return instanceId === undefined ? [...targets.values()].at(-1) : targets.get(instanceId);
  }

  function settle(execution: TurnExecution, keepRequests = false) {
    if (!keepRequests) replies.clear(owner => owner === execution);
    const { threadId, instanceId } = execution;
    const targets = threads.get(threadId);
    const binding = targets?.get(instanceId);
    if (!targets || binding?.execution !== execution) return;
    release?.(threadId, binding.turnId);
    if (!receipts.has(execution)) receipts.set(execution, null);
    targets.delete(instanceId);
    if (!targets.size) threads.delete(threadId);
  }

  function identify(binding: Binding, externalId?: string) {
    const { threadId, generation, executionId } = binding.execution;
    if (externalId && !binding.nativeTurnId) {
      binding.nativeTurnId = externalId;
      if (binding.turnId) replies.identify(binding.execution, externalId);
    }
    if (target(threadId, binding.execution.instanceId) !== binding) return binding.turnId ?? executionId;
    if (externalId && !receipts.has(binding.execution)) {
      receipts.set(binding.execution, ownership.claimProviderId(externalId) ? externalId : null);
    }
    if (!binding.turnId) {
      binding.turnId = receipts.get(binding.execution) ?? executionId;
      ownership.bindInternalCapabilityToProviderTurn(threadId, generation, binding.turnId);
    }
    return binding.turnId;
  }

  function publish(event: RuntimeEvent, deliver: RuntimeEventListener, owner?: TurnOwner,
    late?: (event: Extract<RuntimeEvent, { type: "request.resolved" }>) => void) {
    const source = channel.getStore();
    const scoped = source?.threadId === event.threadId &&
      (!event.providerInstanceId || source.instanceId === event.providerInstanceId) ? source : undefined;
    const instanceId = scoped?.instanceId ?? event.providerInstanceId;
    const binding = instanceId === undefined ? undefined : target(event.threadId, instanceId);
    // A reused socket inherits the first send's context. Only a unique receipt can disambiguate it,
    // and a send that has not identified itself yet may still return that very same id.
    const exact = binding && event.turnId && event.turnId === receipts.get(binding.execution);
    if (event.type === "request.resolved" && event.requestId) {
      const resolved = replies.resolve(event, exact && (!scoped || receipts.has(scoped)) ? binding.execution : scoped);
      if (!resolved) return;
      if (resolved.execution !== binding?.execution || (owner && owner.generation !== resolved.execution.generation)) {
        return late?.(resolved.event);
      }
      return deliver(resolved.event);
    }
    if (scoped && scoped !== binding?.execution && !(exact && receipts.has(scoped))) return;
    const opening = event.type === "request.opened" && binding &&
      (!event.turnId || !binding.nativeTurnId || event.turnId === binding.nativeTurnId);
    const unstamped = !event.turnId && (event.type === "thread.token-usage.updated" ||
      ((event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool"));
    if (!binding || (!scoped && !exact && !opening && !unstamped)) {
      if (event.type === "turn.completed" && (owner || threads.has(event.threadId))) return;
      return deliver(event);
    }
    if (event.type === "session.exited" && !event.turnId) return deliver(event);
    const { execution } = binding;
    try {
      if (owner && owner.generation !== execution.generation) return;
      const turnId = identify(binding, event.turnId);
      const owned = event.type === "request.opened" ? replies.open(event, execution, turnId, binding.engine.adapter, binding.nativeTurnId) : event;
      deliver({ ...owned, providerInstanceId: execution.instanceId, turnId });
    } finally {
      if (event.type === "turn.completed") settle(execution, event.ok);
      else if (event.type === "session.exited") settle(execution);
    }
  }

  function run<T>(execution: TurnExecution, action: () => T) {
    return channel.run(execution, action);
  }

  function withEngine<T>(threadId: string, engine: ProviderInstance, action: () => T) {
    const binding = target(threadId, engine.instanceId);
    return binding?.engine === engine ? run(binding.execution, action) : action();
  }

  function set(threadId: string, engine: ProviderInstance) {
    const binding = target(threadId, engine.instanceId);
    if (binding && binding.execution === channel.getStore()) binding.engine = engine;
  }

  return {
    bind, identify, run, publish, settle, set, withEngine, replies,
    replyAdapter(engine: ProviderInstance): ProviderInstance["adapter"] {
      return {
        ...engine.adapter,
        respondToRequest: replies.respondToRequest,
        interruptTurn: (threadId, turnId) =>
          (target(threadId, engine.instanceId)?.engine ?? engine).adapter.interruptTurn(threadId, turnId),
      };
    },
    get: (threadId: string, instanceId?: string) => target(threadId, instanceId)?.engine,
    current: (threadId: string, instanceId?: string) => target(threadId, instanceId)?.execution,
    has: (threadId: string) => threads.has(threadId),
    delete(threadId: string) {
      replies.clear(execution => execution.threadId === threadId);
      for (const binding of threads.get(threadId)?.values() ?? []) release?.(threadId, binding.turnId);
      return threads.delete(threadId);
    },
  };
}
