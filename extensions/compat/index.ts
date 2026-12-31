import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorRequest } from "../../shared/plugin-api/executor.ts";
import type { AnyProviderDriver, DriverCreateInput, ProviderAdapter, ProviderInstance } from "../../server/contracts.ts";
import type { ProviderMapping, ProviderNotice } from "../../server/host/extensions/provider.ts";
import { SPAWNED_PROXIES } from "../../server/proxy-paths.ts";
import type { ChatHost } from "../../server/drivers/openai-chat.ts";
import { OpenAICompatDriver } from "../../server/drivers/openai-compat.ts";
import { GrokDriver } from "../../server/drivers/grok.ts";
import { MistralDriver } from "../../server/drivers/mistral.ts";
import { CerebrasDriver } from "../../server/drivers/cerebras.ts";
import { GroqDriver } from "../../server/drivers/groq.ts";
import { GreenferenceDriver } from "../../server/drivers/greenference.ts";
import { ModelgoDriver } from "../../server/drivers/modelgo.ts";
import { MetaDriver } from "../../server/drivers/meta.ts";
import { MinimaxDriver } from "../../server/drivers/minimax.ts";

const adapters = new Map<string, AnyProviderDriver>([
  OpenAICompatDriver, GrokDriver, MistralDriver, CerebrasDriver, GroqDriver,
  GreenferenceDriver, ModelgoDriver, MetaDriver, MinimaxDriver,
].map(driver => [driver.driverKind, driver]));
const rows: ProviderMapping[] = JSON.parse(readFileSync(join(import.meta.dirname, "providers.json"), "utf8"));
const mappings = new Map(rows.map(row => [row.driverKind, adapters.get(row.adapter ?? "openai-compat")]));

export function check() {
  return mappings.size === rows.length && rows.length > 0 && [...mappings.values()].every(Boolean);
}

interface Open {
  handle: string;
  driverKind: string;
  input: DriverCreateInput<unknown>;
  env: Record<string, string>;
  proxies: typeof SPAWNED_PROXIES;
}

const instances = new Map<string, { instance: ProviderInstance; notify: (message: ProviderNotice) => void; closed: () => void }>();
const helpers = new Map<string, AbortController>();
const answers = new Map<string, (value: unknown) => void>();

async function open({ handle, driverKind, input, env, proxies }: Open, notify: (message: ProviderNotice) => void) {
  Object.assign(process.env, env);
  Object.assign(SPAWNED_PROXIES, proxies);
  const driver = mappings.get(driverKind);
  if (!driver) throw new Error("Unknown mapping: " + driverKind);
  function ask<T>(request: (id: string) => ProviderNotice) {
    const id = randomUUID();
    return new Promise<T>(resolve => {
      answers.set(id, value => resolve(value as T));
      notify(request(id));
    });
  }
  const chatHost: ChatHost = {
    native: (...args) => notify({ type: "native", args }),
    budget: (...args) => notify({ type: "budget", args }),
    key: (...args) => notify({ type: "key", args }),
    handoff: (...args) => ask(id => ({ type: "handoff", args, id })),
    decision: (...args) => ask(id => ({ type: "decision", args, id })),
  };
  const config = driver === OpenAICompatDriver ? input.config : driver.decodeConfig(input.config);
  const creation = { ...input, config, chatHost };
  const instance = await driver.create(creation);
  instance.adapter.onEvent(event => notify({ type: "event", event: { ...event, provider: driverKind } }));
  let closed!: () => void;
  const promise = new Promise<void>(resolve => { closed = resolve; });
  instances.set(handle, { instance, notify, closed });
  notify({
    type: "ready", models: instance.models, capabilities: instance.adapter.capabilities,
    refresh: !!instance.refreshModels, probe: !!instance.probeTool, loading: !!instance.startupModelRefresh,
  });
  void instance.startupModelRefresh?.then(() => {
    if (instances.has(handle)) notify({ type: "models", models: instance.models, loaded: true });
  });
  await promise;
}

type Call = {
  handle: string;
  args: unknown[];
  prompt: string;
  model?: string;
  timeoutMs?: number;
};

async function invoke({ method, input, requestId }: Extract<ExecutorRequest, { type: "invoke" }>) {
  const send = (value: unknown) => process.send?.({ type: "event", requestId, value });
  if (method === "check") return check();
  if (method === "open") return open(input as unknown as Open, send);
  const { handle, args, prompt, model, timeoutMs } = input as unknown as Call;
  const connection = instances.get(handle);
  if (!connection) throw new Error("Provider is closed");
  const { instance, notify, closed } = connection;
  const adapter = instance.adapter;
  switch (method) {
    case "reply": {
      const id = String(args[0]);
      answers.get(id)?.(args[1]);
      answers.delete(id);
      return;
    }
    case "snapshot": {
      const snapshot = await instance.snapshot();
      notify({ type: "models", models: instance.models });
      return snapshot;
    }
    case "refreshModels":
      await instance.refreshModels?.();
      return notify({ type: "models", models: instance.models });
    case "probeTool": return instance.probeTool?.(String(args[0]));
    case "generateText": {
      const controller = new AbortController();
      helpers.set(requestId, controller);
      try { return await instance.generateText!(prompt, { model, timeoutMs, signal: controller.signal, onUsage: send }); }
      finally { helpers.delete(requestId); }
    }
    case "sendTurn": return adapter.sendTurn(...args as Parameters<ProviderAdapter["sendTurn"]>);
    case "interruptTurn": return adapter.interruptTurn(...args as Parameters<ProviderAdapter["interruptTurn"]>);
    case "respondToRequest": return adapter.respondToRequest(...args as Parameters<ProviderAdapter["respondToRequest"]>);
    case "steer": return adapter.steer!(...args as Parameters<NonNullable<ProviderAdapter["steer"]>>);
    case "clearTemporaryTools": return adapter.clearTemporaryTools!(...args as [string, string]);
    case "stopAll": return adapter.stopAll();
    case "close":
      try { await instance.dispose(); }
      finally { instances.delete(handle); closed(); }
      return;
    default: throw new Error("Unknown provider method " + method);
  }
}

if (process.send) process.on("message", async (request: ExecutorRequest) => {
  const { type, requestId } = request;
  const reply = (result: object) => process.send?.({ type: "result", requestId, ...result });
  if (type === "cancel") helpers.get(requestId)?.abort();
  if (type === "dispose") {
    reply({ ok: true, value: true });
    process.disconnect?.();
  }
  if (type === "invoke") {
    try { reply({ ok: true, value: await invoke(request) ?? null }); }
    catch (error) { reply({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  }
});
