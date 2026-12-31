import { newId, type ProviderAdapter, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener } from "../contracts.ts";
import type { createTurnExecutions, TurnExecution } from "./execution.ts";
import { nativeReply } from "./reply-target.ts";

type Executions = Pick<ReturnType<typeof createTurnExecutions>, "current" | "run">;
export type RevisionContext = { turns(): Executions; pending?(threadId: string): Promise<void> | undefined; written(): Promise<void> };

const executionId = Symbol("executionId");
type ScopedEvent = RuntimeEvent & { [executionId]?: string };

export function executionKey(event: ScopedEvent): string {
  return event[executionId] ?? JSON.stringify([event.threadId, event.providerInstanceId ?? event.provider, event.turnId]);
}

export function withExecution<T extends RuntimeEvent>(event: ScopedEvent, next: T): T {
  return event[executionId] ? { ...next, [executionId]: event[executionId] } : next;
}

type Turn = { id: string; execution?: TurnExecution; turnId?: string };
type Endpoint = {
  revision: string;
  live: ProviderInstance;
  turns: Map<string, Turn>;
  requests: Map<string, Turn>;
  pending: number;
  off: () => void;
};

export function createRevisionProxy(initial: ProviderInstance, revision: string, context: RevisionContext) {
  const { instanceId } = initial;
  const endpoints = new Map<string, Endpoint>();
  const listeners = new Set<RuntimeEventListener>();
  const requestKey = (threadId: string, requestId: string) => JSON.stringify([threadId, requestId]);

  function close(endpoint: Endpoint) {
    endpoints.delete(endpoint.revision);
    endpoint.off();
    return endpoint.live.dispose();
  }

  function drain(endpoint: Endpoint) {
    if (endpoint === current || endpoint.pending || endpoint.turns.size || endpoint.requests.size) return;
    if (endpoints.get(endpoint.revision) !== endpoint) return;
    void close(endpoint).catch(error => console.warn("Provider revision could not close", error));
  }

  async function using<T>(endpoint: Endpoint, action: () => Promise<T>) {
    endpoint.pending++;
    try {
      return await action();
    } finally {
      endpoint.pending--;
      drain(endpoint);
    }
  }

  function request(endpoint: Endpoint, turn: Turn, threadId: string, requestId: string) {
    const key = requestKey(threadId, requestId);
    function release() {
      if (endpoint.requests.get(key) !== turn) return;
      endpoint.requests.delete(key);
      drain(endpoint);
    }
    return {
      release,
      answer: (decision: Parameters<ProviderAdapter["respondToRequest"]>[2]) => using(endpoint, async () => {
        if (endpoint.requests.get(key) !== turn) return "unavailable" as const;
        try {
          return await endpoint.live.adapter.respondToRequest(threadId, requestId, decision);
        } finally {
          release();
        }
      }),
    };
  }

  function receive(endpoint: Endpoint, event: RuntimeEvent) {
    const { threadId, requestId, turnId } = event;
    const key = requestId && requestKey(threadId, requestId);
    const turn = key && event.type === "request.resolved" ? endpoint.requests.get(key) : endpoint.turns.get(threadId);
    if (!turn || (turn.turnId && turnId && turn.turnId !== turnId)) return;
    turn.turnId ??= turnId;
    if (key && event.type === "request.opened") endpoint.requests.set(key, turn);
    if (key && event.type === "request.resolved") endpoint.requests.delete(key);
    const ended = event.type === "turn.completed" || event.type === "session.exited";
    if (event.type === "session.exited" || (event.type === "turn.completed" && !event.ok)) {
      for (const [id, owner] of endpoint.requests) if (owner === turn) endpoint.requests.delete(id);
    }
    const stamped: ScopedEvent = { ...event, turnId: turnId ?? turn.turnId, [executionId]: turn.id,
      ...(requestId && event.type === "request.opened" ? { [nativeReply]: request(endpoint, turn, threadId, requestId) } : {}) };
    const publish = () => { for (const listener of listeners) listener(stamped); };
    if (turn.execution) context.turns().run(turn.execution, publish);
    else publish();
    if (!ended && event.type !== "request.resolved") return;
    // A sticker lookup can queue completion. Decide whether this is a retry only after that thread has folded it.
    const finish = () => {
      if (ended && endpoint.turns.get(threadId) === turn) {
        const retrying = turn.execution && context.turns().current(threadId, instanceId) === turn.execution;
        if (!retrying) endpoint.turns.delete(threadId);
      }
      return context.written();
    };
    const pending = context.pending?.(threadId);
    void using(endpoint, () => pending ? pending.then(finish) : finish());
  }

  function open(live: ProviderInstance, revision: string) {
    const endpoint: Endpoint = { live, revision, turns: new Map(), requests: new Map(), pending: 0,
      off: live.adapter.onEvent(event => receive(endpoint, event)) };
    endpoints.set(revision, endpoint);
    return endpoint;
  }

  let current = open(initial, revision);
  function owner(threadId: string, turnId?: string) {
    const execution = context.turns().current(threadId, instanceId);
    const bound = execution && endpoints.get(execution.revision);
    if (bound && (!turnId || bound.turns.get(threadId)?.turnId === turnId)) return bound;
    return [...endpoints.values()].find(e => e.turns.has(threadId) && (!turnId || e.turns.get(threadId)?.turnId === turnId)) ?? current;
  }

  const adapter: ProviderAdapter = {
    provider: initial.driverKind,
    get capabilities() { return current.live.adapter.capabilities; },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async sendTurn(input) {
      const { threadId } = input;
      const execution = context.turns().current(threadId, instanceId);
      const endpoint = (execution && endpoints.get(execution.revision)) ?? current;
      const turn: Turn = { id: execution?.executionId ?? newId(), execution };
      const previous = endpoint.turns.get(threadId);
      endpoint.turns.set(threadId, turn);
      return using(endpoint, async () => {
        try {
          const result = await endpoint.live.adapter.sendTurn(input);
          turn.turnId ??= result.turnId;
          return result;
        } catch (error) {
          for (const [id, owner] of endpoint.requests) if (owner === turn) endpoint.requests.delete(id);
          if (endpoint.turns.get(threadId) === turn) {
            if (previous && (!execution || execution !== previous.execution)) endpoint.turns.set(threadId, previous);
            else endpoint.turns.delete(threadId);
          }
          throw error;
        }
      });
    },
    hasSession: threadId => owner(threadId).live.adapter.hasSession(threadId),
    interruptTurn(threadId, turnId) {
      const endpoint = owner(threadId, turnId);
      return using(endpoint, () => endpoint.live.adapter.interruptTurn(threadId, turnId));
    },
    get steer(): ProviderAdapter["steer"] {
      if (!current.live.adapter.steer && ![...endpoints.values()].some(e => e.turns.size && e.live.adapter.steer)) return undefined;
      return (threadId, text, images) => {
        const endpoint = owner(threadId);
        return using(endpoint, async () => endpoint.live.adapter.steer?.(threadId, text, images) ?? "refused");
      };
    },
    clearTemporaryTools: (threadId, botId) => owner(threadId).live.adapter.clearTemporaryTools?.(threadId, botId),
    enginePid: threadId => owner(threadId).live.adapter.enginePid?.(threadId),
    async respondToRequest(threadId, requestId, decision) {
      const key = requestKey(threadId, requestId);
      const endpoint = [...endpoints.values()].find(e => e.requests.has(key));
      if (!endpoint) return "unavailable";
      return request(endpoint, endpoint.requests.get(key)!, threadId, requestId).answer(decision);
    },
    async stopAll() { await Promise.all([...endpoints.values()].map(e => e.live.adapter.stopAll())); },
  };

  const instance: ProviderInstance = {
    instanceId, driverKind: initial.driverKind, displayName: initial.displayName, enabled: initial.enabled, adapter,
    get models() { return current.live.models; },
    get modelsUnconfirmed() { return current.live.modelsUnconfirmed; },
    get startupModelRefresh() { return current.live.startupModelRefresh; },
    get refreshModels() { return current.live.refreshModels; },
    get probeTool() { return current.live.probeTool; },
    get generateText(): ProviderInstance["generateText"] {
      const endpoint = current;
      if (!endpoint.live.generateText) return undefined;
      return (prompt, options) => using(endpoint, () => endpoint.live.generateText!(prompt, options));
    },
    snapshot: () => using(current, () => current.live.snapshot()),
    async dispose() {
      listeners.clear();
      await Promise.all([...endpoints.values()].map(close));
    },
  };

  return {
    instance,
    get revision() { return current.revision; },
    select(version: string, live: ProviderInstance) {
      const previous = current;
      current = endpoints.get(version) ?? open(live, version);
      drain(previous);
    },
    retain(version: string) {
      const endpoint = endpoints.get(version);
      if (!endpoint) return;
      endpoint.pending++;
      return { live: endpoint.live, release() { endpoint.pending--; drain(endpoint); } };
    },
  };
}

type ExtensionHost = ReturnType<typeof import("../boot/extensions.ts").createExtensionHost>;

export function withRevisionChange(host: ExtensionHost, reload: (version: string) => Promise<void>): ExtensionHost {
  return {
    ...host,
    async change(action, key) {
      if (key.kind !== "executor" || key.id !== "compat" || (action !== "activate" && action !== "rollback")) {
        return host.change(action, key);
      }
      const previous = host.current(key.id);
      await host.change(action, key);
      try {
        await reload(key.version);
      } catch (error) {
        if (host.current(key.id) === key.version) {
          if (previous) await host.change("rollback", { ...key, version: previous });
          else await host.change("disable", key);
        }
        throw error;
      }
    },
  };
}
