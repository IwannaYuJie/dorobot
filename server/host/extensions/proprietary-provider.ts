import { pathToFileURL } from "node:url";
import type { ExecutorRequest, ExecutorValue } from "../../../shared/plugin-api/executor.ts";
import {
  newEventId, TurnAuthenticationRefusedError, TurnUsageLimitRefusedError,
  type CacheWarmPingResult, type IdleCompactResult, type AnyProviderDriver, type DriverCreateInput, type ProviderAdapter, type ProviderInstance,
  type RuntimeEvent, type RuntimeEventListener, type TextGenerationUsage, type TurnStartResult,
} from "../../contracts.ts";
import { dataHome } from "../../data-dir.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { startExecutor } from "./process.ts";
import type { ProviderNotice } from "./provider.ts";

type Kind = "claudeAgent" | "piAgent" | "museCode";
type Open = {
  driverKind: Kind;
  input: DriverCreateInput<unknown>;
  env: NodeJS.ProcessEnv;
  proxies: typeof SPAWNED_PROXIES;
  cwd: string;
};
type Ready = Extract<ProviderNotice, { type: "ready" }>;
type Notice = Ready | Extract<ProviderNotice, { type: "models" }>
  | { type: "event"; event: RuntimeEvent; session: boolean; pid?: number }
  | { type: "capabilities"; capabilities: ProviderAdapter["capabilities"] };
type Refusal = {
  refusal: "auth" | "limit"; message: string; turnId: string; known: boolean;
  scope?: TurnUsageLimitRefusedError["scope"]; resetsAt?: number;
};

type HostModules = {
  procs: typeof import("../../procs.ts");
  homes: typeof import("../../engine-homes/engine-homes.ts");
  contracts: typeof import("../../contracts.ts");
  manifest: typeof import("../../model-manifest/manifest.ts");
  native: typeof import("../../drivers/native.ts");
};

export let hostModules: HostModules | undefined;

export function serveProprietary(kind: Kind, load: () => Promise<AnyProviderDriver>) {
  const check = async () => (await load()).driverKind === kind;
  const jobs = new Map<string, AbortController>();
  let instance: ProviderInstance;
  let notify: (notice: Notice) => void;
  let close: () => void;

  async function open({ driverKind, input, env, proxies, cwd }: Open, send: typeof notify) {
    if (driverKind !== kind) throw new Error("Unexpected driver: " + driverKind);
    process.chdir(cwd);
    Object.assign(process.env, env);
    Object.assign(SPAWNED_PROXIES, proxies);
    const driver = await load();
    instance = await driver.create({ ...input, config: driver.decodeConfig(input.config) });
    const { adapter } = instance;
    notify = send;
    const lifetime = new Promise<void>(resolve => { close = resolve; });
    adapter.onEvent(event => {
      if (event.type === "turn.started") send({ type: "capabilities", capabilities: adapter.capabilities });
      send({ type: "event", event, session: adapter.hasSession(event.threadId), pid: adapter.enginePid?.(event.threadId) });
      if (event.type === "turn.completed") send({ type: "models", models: instance.models });
    });
    send({ type: "ready", models: instance.models, capabilities: adapter.capabilities,
      refresh: !!instance.refreshModels, probe: false, loading: !!instance.startupModelRefresh });
    void instance.startupModelRefresh?.then(() => send({ type: "models", models: instance.models, loaded: true }));
    return lifetime;
  }

  async function invoke({ method, requestId, input }: Extract<ExecutorRequest, { type: "invoke" }>) {
    const send = (value: unknown) => process.send?.({ type: "event", requestId, value });
    if (method === "check") return check();
    if (method === "open") return open(input as unknown as Open, send);
    const { adapter } = instance;
    const args = input as ExecutorValue[];
    const first = args[0] as string;
    switch (method) {
      case "snapshot": {
        const snapshot = await instance.snapshot();
        notify({ type: "capabilities", capabilities: adapter.capabilities });
        notify({ type: "models", models: instance.models });
        return snapshot;
      }
      case "refreshModels":
        await instance.refreshModels!();
        return notify({ type: "models", models: instance.models });
      case "sendTurn":
        try { return await adapter.sendTurn(...args as unknown as Parameters<ProviderAdapter["sendTurn"]>); }
        catch (error) {
          if (error instanceof TurnAuthenticationRefusedError || error instanceof TurnUsageLimitRefusedError) {
            return { ...error, message: error.message,
              refusal: error instanceof TurnAuthenticationRefusedError ? "auth" : "limit" } satisfies Refusal;
          }
          throw error;
        }
      case "interruptTurn": return adapter.interruptTurn(...args as Parameters<ProviderAdapter["interruptTurn"]>);
      case "respondToRequest": return adapter.respondToRequest(...args as Parameters<ProviderAdapter["respondToRequest"]>);
      case "steer": return adapter.steer!(...args as unknown as Parameters<NonNullable<ProviderAdapter["steer"]>>);
      case "clearTemporaryTools": return adapter.clearTemporaryTools!(first, String(args[1]));
      case "stopAll": return adapter.stopAll();
      case "startAuthentication": return instance.startAuthentication!();
      case "getAuthentication": return instance.getAuthentication!(first);
      case "completeAuthentication": return instance.completeAuthentication!(first, String(args[1]));
      case "cancelAuthentication": return instance.cancelAuthentication!();
      case "signOut": return instance.signOut!();
      case "hold": return adapter.cacheKeepWarm!.hold(first, args[1] as number | null);
      case "ping":
      case "compact":
      case "generateText":
      case "reviewPermission": {
        const controller = new AbortController();
        jobs.set(requestId, controller);
        const { signal } = controller;
        try {
          if (method === "ping") return await adapter.cacheKeepWarm!.ping(first, { signal });
          if (method === "compact") return await adapter.cacheKeepWarm!.compact!(first, {
            ...args[1] as { instructions: string; session?: string }, signal,
          });
          if (method === "reviewPermission") return await instance.reviewPermission!(first, signal);
          return await instance.generateText!(first, { ...args[1] as object, signal, onUsage: args[2] ? send : undefined });
        } finally { jobs.delete(requestId); }
      }
      case "close":
        try { await instance.dispose(); }
        finally { close(); }
        return;
      default: throw new Error("Unknown provider method " + method);
    }
  }

  if (process.send && import.meta.main) process.on("message", async (request: ExecutorRequest) => {
    const { type, requestId } = request;
    const reply = (result: object) => process.send?.({ type: "result", requestId, ...result });
    if (type === "cancel") jobs.get(requestId)?.abort();
    if (type === "dispose") {
      reply({ ok: true, value: true });
      process.disconnect?.();
    }
    if (type === "invoke") {
      try { reply({ ok: true, value: await invoke(request) ?? null }); }
      catch (error) { reply({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    }
  });
  return Object.assign(check, {
    driver(host: HostModules, proxies: typeof SPAWNED_PROXIES) {
      hostModules = host;
      Object.assign(SPAWNED_PROXIES, proxies);
      return load();
    },
  });
}

export async function openProprietary(entry: string, driverKind: Kind, input: DriverCreateInput<unknown>, dataDir: string): Promise<ProviderInstance> {
  const homes = await import("../../engine-homes/engine-homes.ts");
  const { engineMemory } = await import("../../engine-memory.ts");
  const { botBox } = await import("../../bot-box/box.ts");
  const { engineRunTag } = await import("../../engine-records.ts");
  // AsyncLocalStorage, box descriptors and child-process accounting belong to the process launching the CLI.
  if (entry.endsWith(".ts") || homes.engineHomes.active() || engineMemory.enabled || botBox.startOptions() || engineRunTag()) {
    const extension: { check: ReturnType<typeof serveProprietary> } = await import(pathToFileURL(entry).href);
    const driver = await extension.check.driver({
      homes, procs: await import("../../procs.ts"), contracts: await import("../../contracts.ts"),
      manifest: await import("../../model-manifest/manifest.ts"), native: await import("../../drivers/native.ts"),
    }, SPAWNED_PROXIES);
    if (driver.driverKind !== driverKind) throw new Error("Unexpected driver: " + driver.driverKind);
    return driver.create(input);
  }
  const worker = startExecutor(entry);
  const listeners = new Set<RuntimeEventListener>();
  const sessions = new Set<string>();
  const engines = new Map<string, number>();
  const turns = new Map<string, string>();
  let started!: (info: Ready) => void;
  let failed!: (reason: Error) => void;
  let loaded!: () => void;
  const ready = new Promise<Ready>((resolve, reject) => { started = resolve; failed = reject; });
  const startup = new Promise<void>(resolve => { loaded = resolve; });
  let models: ProviderInstance["models"];
  let capabilities: ProviderAdapter["capabilities"];
  const emit = (event: RuntimeEvent) => { for (const listener of listeners) listener(event); };
  const receive = (notice: Notice) => {
    switch (notice.type) {
      case "ready":
        models = notice.models;
        capabilities = notice.capabilities;
        return started(notice);
      case "capabilities": return Object.assign(capabilities, notice.capabilities);
      case "models":
        models = notice.models;
        if (notice.loaded) loaded();
        return;
      case "event": {
        const { event, session, pid } = notice;
        const { threadId, turnId } = event;
        if (session) sessions.add(threadId);
        else sessions.delete(threadId);
        if (pid) engines.set(threadId, pid);
        if (event.type === "turn.started" && turnId) turns.set(threadId, turnId);
        if (event.type === "turn.completed") {
          turns.delete(threadId);
          if (!event.ok) engines.delete(threadId);
        }
        emit(event);
      }
    }
  };
  const {
    PATH, TMPDIR, TEMP, TMP, LANG, TZ, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, ComSpec, SystemRoot, PATHEXT, APPDATA, LOCALAPPDATA,
    OMB_DISABLE_MODEL_MANIFEST_FETCH, OPENMAUSBOT_PROBE_LOCAL_INJECT, NODE_EXTRA_CA_CERTS, HTTP_PROXY, HTTPS_PROXY, NO_PROXY,
    CLAUDE_CONFIG_DIR, OMB_CLAUDE_AUTOCOMPACT, OMB_CLAUDE_INHERIT_USER_CONFIG, OMB_CLAUDE_SESSION_IDLE_MS, OMB_CLAUDE_SESSION_IDLE_MIN_MS,
    OMB_SESSION_IDLE_MS, OMB_SESSION_IDLE_MIN_MS, PI_CODING_AGENT_DIR,
  } = process.env;
  const environment = {
    HOME: dataHome(), USERPROFILE: dataHome(), OMB_DATA_DIR: dataDir, PATH, TMPDIR, TEMP, TMP,
    LANG, TZ, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, ComSpec, SystemRoot, PATHEXT, APPDATA, LOCALAPPDATA,
    OMB_DISABLE_MODEL_MANIFEST_FETCH, OPENMAUSBOT_PROBE_LOCAL_INJECT, NODE_EXTRA_CA_CERTS, HTTP_PROXY, HTTPS_PROXY, NO_PROXY,
    ...(driverKind === "piAgent" ? { PI_CODING_AGENT_DIR } : {}),
    ...(driverKind === "claudeAgent" ? {
      CLAUDE_CONFIG_DIR, OMB_CLAUDE_AUTOCOMPACT, OMB_CLAUDE_INHERIT_USER_CONFIG, OMB_CLAUDE_SESSION_IDLE_MS, OMB_CLAUDE_SESSION_IDLE_MIN_MS,
      OMB_SESSION_IDLE_MS, OMB_SESSION_IDLE_MIN_MS,
    } : {}),
  };
  const env = Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== undefined));
  const open: Open = { driverKind, input, env, proxies: SPAWNED_PROXIES, cwd: process.cwd() };
  const lifetime = worker.invoke("open", open as unknown as ExecutorValue, {
    onEvent: event => { receive(event.value as unknown as Notice); },
  }).catch(error => {
    failed(error);
    sessions.clear();
    engines.clear();
    for (const [threadId, turnId] of turns) {
      const base = { threadId, turnId, provider: driverKind, providerInstanceId: input.instanceId, createdAt: new Date().toISOString() };
      emit({ ...base, type: "runtime.error", terminal: true, message: String(error), eventId: newEventId() });
      emit({ ...base, type: "turn.completed", ok: false, eventId: newEventId() });
    }
    turns.clear();
  }).finally(() => loaded());
  const info = await ready.catch(async error => { await worker.dispose(); throw error; });
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    return worker.invoke(method, args as ExecutorValue[]) as Promise<T>;
  }
  const claude = driverKind === "claudeAgent";
  return {
    instanceId: input.instanceId, driverKind, displayName: input.displayName, enabled: input.enabled,
    get models() { return models; },
    ...(info.loading ? { startupModelRefresh: startup } : {}),
    refreshModels: () => call<void>("refreshModels"),
    snapshot: () => call("snapshot"),
    ...(claude ? {
      startAuthentication: () => call("startAuthentication"),
      getAuthentication: id => call("getAuthentication", id),
      completeAuthentication: (id, code) => call("completeAuthentication", id, code),
      cancelAuthentication: () => call("cancelAuthentication"),
      signOut: () => call("signOut"),
      generateText(prompt, { signal, onUsage, model, timeoutMs } = {}) {
        return worker.invoke("generateText", [prompt, { model, timeoutMs }, !!onUsage] as ExecutorValue, {
          signal, onEvent: event => onUsage?.(event.value as unknown as TextGenerationUsage),
        }) as Promise<string>;
      },
      reviewPermission: (prompt, signal) => worker.invoke("reviewPermission", [prompt], { signal }) as Promise<string>,
    } satisfies Partial<ProviderInstance> : {}),
    adapter: {
      provider: driverKind, capabilities: info.capabilities,
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async sendTurn({ approvalModeNow: _now, engineAdmission: _admit, hasTurnDelivery: _delivery, ...turn }) {
        const result = await call<TurnStartResult | Refusal>("sendTurn", turn);
        if (!("refusal" in result)) return result;
        turns.delete(turn.threadId);
        sessions.delete(turn.threadId);
        engines.delete(turn.threadId);
        const { turnId, message, known, scope, resetsAt } = result;
        if (result.refusal === "auth") throw new TurnAuthenticationRefusedError(turnId, message, known);
        throw new TurnUsageLimitRefusedError(turnId, message, resetsAt, scope, known);
      },
      hasSession: thread => sessions.has(thread),
      interruptTurn: (...args) => call("interruptTurn", ...args),
      respondToRequest: (...args) => call("respondToRequest", ...args),
      steer: (...args) => call("steer", ...args),
      ...(claude ? {
        enginePid: thread => sessions.has(thread) ? engines.get(thread) : undefined,
        clearTemporaryTools(thread, bot) {
          engines.delete(thread);
          void call("clearTemporaryTools", thread, bot).catch(() => {});
        },
        cacheKeepWarm: {
          hold(thread, until) {
            void call<boolean>("hold", thread, until).then(live => { if (!live) engines.delete(thread); }).catch(() => {});
            return engines.has(thread);
          },
          ping: (thread, options) => worker.invoke("ping", [thread], { signal: options?.signal }) as Promise<CacheWarmPingResult>,
          async compact(thread, { signal, instructions, session }) {
            const result = await worker.invoke("compact", [thread, { instructions, session }] as ExecutorValue, { signal }) as IdleCompactResult;
            if (result.ok) engines.delete(thread);
            return result;
          },
        },
      } satisfies Partial<ProviderAdapter> : {}),
      async stopAll() {
        await call("stopAll");
        engines.clear();
      },
    },
    async dispose() {
      try { await call("close"); }
      finally {
        await worker.dispose();
        await lifetime;
        listeners.clear();
        sessions.clear();
        engines.clear();
        turns.clear();
      }
    },
  };
}
