import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CompatToolProbe } from "../../../shared/compat-tool-probe.ts";
import type { ExecutorValue } from "../../../shared/plugin-api/executor.ts";
import { newEventId, type AnyProviderDriver, type DriverCreateInput, type ModelCatalog, type ProviderAdapter,
  type ProviderInstance, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput, type TextGenerationUsage } from "../../contracts.ts";
import { operatorEnvKey } from "../../credential-env.ts";
import { dataHome } from "../../data-dir.ts";
import { decodeCompatConfig } from "../../drivers/catalog-helpers.ts";
import { appendNative } from "../../drivers/native.ts";
import type { ChatHost } from "../../drivers/openai-chat.ts";
import { noteKeyAccepted, noteKeyRejected } from "../../key-rejections.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { floorBlockForToolCall } from "../../safety-floor-gate.ts";
import { noteToolBudget } from "../../tool-budgets.ts";
import { writeTurnHandoff } from "../../turn-continuation.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import { startExecutor } from "./process.ts";

export interface ProviderMapping {
  driverKind: string;
  adapter?: string;
  apiKeyEnv: string;
  customKeyEnv?: boolean;
  urlEnv?: string;
  keyOrigin?: string;
  displayName: string;
  access?: AnyProviderDriver["metadata"]["access"];
  install?: AnyProviderDriver["install"];
  models?: ModelCatalog;
  defaults?: Record<string, unknown>;
}

type Ready = {
  type: "ready"; models: ModelCatalog; capabilities: ProviderAdapter["capabilities"];
  refresh: boolean; probe: boolean; loading: boolean;
};

export type ProviderNotice = Ready
  | { type: "event"; event: RuntimeEvent }
  | { type: "models"; models: ModelCatalog; loaded?: boolean }
  | { type: "native"; args: Parameters<typeof appendNative> }
  | { type: "budget"; args: Parameters<typeof noteToolBudget> }
  | { type: "key"; args: Parameters<ChatHost["key"]> }
  | { type: "decision"; id: string; args: Parameters<ChatHost["decision"]> }
  | { type: "handoff"; id: string; args: Parameters<ChatHost["handoff"]> };

type Worker = ReturnType<typeof startExecutor>;
const workers = new Map<string, { worker: Worker; refs: number }>();

export function providerWorkers() {
  return Array.from(workers, ([entry, { worker, refs }]) => ({ entry, pid: worker.pid, refs }));
}

function acquire(entry: string) {
  let group = workers.get(entry);
  if (!group) {
    const worker = startExecutor(entry);
    group = { worker, refs: 0 };
    workers.set(entry, group);
    void worker.closed.then(() => {
      if (workers.get(entry)?.worker === worker) workers.delete(entry);
    });
  }
  const live = group;
  live.refs++;
  return {
    worker: live.worker,
    async release() {
      if (--live.refs) return;
      if (workers.get(entry) === live) workers.delete(entry);
      await live.worker.dispose();
    },
  };
}

function driver(entry: string, mapping: ProviderMapping): AnyProviderDriver {
  const { driverKind, displayName, access, install, models, apiKeyEnv, keyOrigin } = mapping;
  const generic = (mapping.adapter ?? "openai-compat") === "openai-compat";
  const decodeConfig = (raw: unknown) => {
    const config = { ...mapping.defaults, ...raw as object };
    if (generic) return decodeCompatConfig({ apiKeyEnv, ...config });
    if (mapping.urlEnv && !config.url?.toString().trim()) config.url = process.env[mapping.urlEnv];
    return config;
  };
  return {
    driverKind, metadata: { displayName, supportsMultipleInstances: true, access }, install,
    models: models ?? { default: "", options: [] }, defaultConfig: () => decodeConfig({}), decodeConfig,
    create(input) {
      const name = (generic || mapping.customKeyEnv) && typeof input.config.apiKeyEnv === "string"
        ? input.config.apiKeyEnv : apiKeyEnv;
      const url = input.config.url?.trim?.().replace(/\/+$/, "");
      const fallback = !keyOrigin || (url ?? keyOrigin) === keyOrigin ? operatorEnvKey(name) : undefined;
      const key = mapping.urlEnv ? input.environment[name]?.trim() || fallback : input.environment[name] ?? fallback;
      const environment = key === undefined ? {} : { [name]: key };
      return open(entry, driverKind, { ...input, environment }, generic ? input.config.key ?? key : key);
    },
  };
}

export function packageDrivers<Row>(
  root: string, id: string, source: string | undefined, describe: (entry: string, row: Row) => AnyProviderDriver,
): AnyProviderDriver[] {
  const catalog = createExtensionCatalog(root, probeEntry);
  try {
    const version = catalog.current("executor", id);
    const entry = version ? catalog.installed({ kind: "executor", id, version }).entry
      : source && existsSync(source) && !catalog.versions().some(v => v.kind === "executor" && v.id === id)
        ? join(source, "index.ts") : undefined;
    if (!entry) return [];
    const rows: Row[] = JSON.parse(readFileSync(join(dirname(entry), "providers.json"), "utf8"));
    return rows.map(row => describe(entry, row));
  } catch (error) {
    console.warn(`${id} package unavailable`, error);
    return [];
  }
}

export function compatDrivers(root: string, source?: string) {
  return packageDrivers(root, "compat", source, driver);
}

async function open(entry: string, driverKind: string, input: DriverCreateInput<unknown>, key?: string): Promise<ProviderInstance> {
  const { worker, release } = acquire(entry);
  const handle = randomUUID();
  const listeners = new Set<RuntimeEventListener>();
  const turns = new Map<string, { turnId?: string; mode: () => SendTurnInput["approvalMode"] }>();
  let started!: (info: Ready) => void;
  let failed!: (error: Error) => void;
  let loaded!: () => void;
  const ready = new Promise<Ready>((resolve, reject) => { started = resolve; failed = reject; });
  const startup = new Promise<void>(resolve => { loaded = resolve; });
  let models: ModelCatalog;
  function emit(event: RuntimeEvent) {
    if (event.type === "turn.started") {
      const turn = turns.get(event.threadId);
      if (turn) turn.turnId = event.turnId;
    }
    if (event.type === "turn.completed") turns.delete(event.threadId);
    for (const listener of listeners) listener(event);
  }
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    return worker.invoke(method, { handle, args } as ExecutorValue) as Promise<T>;
  }
  function receive(message: ProviderNotice) {
    switch (message.type) {
      case "ready":
        models = message.models;
        started(message);
        break;
      case "event": return emit(message.event);
      case "models":
        models = message.models;
        if (message.loaded) loaded();
        break;
      case "native": return appendNative(...message.args);
      case "budget": return noteToolBudget(...message.args);
      case "key": {
        const [url, accepted] = message.args;
        if (!key) return;
        return (accepted ? noteKeyAccepted : noteKeyRejected)(url, key);
      }
      case "handoff": return call<void>("reply", message.id, writeTurnHandoff(...message.args));
      case "decision": {
        const [tool, covered] = message.args;
        const full = turns.get(tool.threadId)?.mode() === "full";
        return call<void>("reply", message.id, { full, floored: full || covered ? floorBlockForToolCall(tool) : null });
      }
    }
  }
  const { PATH, OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS, OPENMAUS_OPENAI_COMPAT_PROBE_MS } = process.env;
  const lifetime = worker.invoke("open", {
    handle, driverKind, input, proxies: SPAWNED_PROXIES,
    env: { HOME: dataHome(), PATH, OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS, OPENMAUS_OPENAI_COMPAT_PROBE_MS },
  } as unknown as ExecutorValue, { onEvent: event => receive(event.value as unknown as ProviderNotice) }).catch(error => {
    failed(error);
    for (const [threadId, { turnId }] of turns) {
      if (!turnId) continue;
      const base = { threadId, turnId, provider: driverKind, createdAt: new Date().toISOString() };
      emit({ ...base, type: "runtime.error", terminal: true, message: String(error), eventId: newEventId() });
      emit({ ...base, type: "turn.completed", ok: false, eventId: newEventId() });
    }
  }).finally(() => { loaded(); return release(); });
  const info = await ready;
  return {
    instanceId: input.instanceId, driverKind, displayName: input.displayName, enabled: input.enabled,
    get models() { return models; },
    ...(info.loading ? { startupModelRefresh: startup } : {}),
    ...(info.refresh ? { refreshModels: () => call<void>("refreshModels") } : {}),
    ...(info.probe ? { probeTool: (model: string) => call<CompatToolProbe>("probeTool", model) } : {}),
    snapshot: () => call("snapshot"),
    generateText(prompt, { signal, onUsage, model, timeoutMs } = {}) {
      return worker.invoke("generateText", { handle, prompt, model, timeoutMs } as ExecutorValue, {
        signal, onEvent: event => onUsage?.(event.value as unknown as TextGenerationUsage),
      }) as Promise<string>;
    },
    adapter: {
      provider: driverKind, capabilities: info.capabilities,
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async sendTurn({ approvalModeNow, engineAdmission: _admit, hasTurnDelivery: _delivery, ...turn }) {
        if (turns.has(turn.threadId)) throw new Error("a turn is already running on this thread");
        turns.set(turn.threadId, { mode: () => approvalModeNow?.() ?? turn.approvalMode });
        try { return await call("sendTurn", turn); }
        catch (error) { turns.delete(turn.threadId); throw error; }
      },
      hasSession: thread => turns.has(thread),
      interruptTurn: (...args) => call("interruptTurn", ...args),
      respondToRequest: (...args) => call("respondToRequest", ...args),
      steer: (...args) => call("steer", ...args),
      clearTemporaryTools: (...args) => { void call("clearTemporaryTools", ...args).catch(() => {}); },
      stopAll: () => call("stopAll"),
    },
    async dispose() {
      try { await call("close"); }
      finally { await lifetime; listeners.clear(); }
    },
  };
}
