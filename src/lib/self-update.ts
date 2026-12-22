import { useEffect, useSyncExternalStore } from "react";

import type { SelfUpdateBusyBot, SelfUpdateStatus } from "../../shared/self-update";
import { ApiError, api } from "@/state/api";

export interface SelfUpdateStoreState {
  status: SelfUpdateStatus | null;
  loading: boolean;
  checking: boolean;
  applying: boolean;
  error: string | null;
  busyPrompt: { count: number; bots: SelfUpdateBusyBot[] } | null;
}

const listeners = new Set<() => void>();

let snapshot: SelfUpdateStoreState = {
  status: null,
  loading: false,
  checking: false,
  applying: false,
  error: null,
  busyPrompt: null,
};

let fetchedOnce = false;
let reloadPoller: ReturnType<typeof setInterval> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function setSnapshot(patch: Partial<SelfUpdateStoreState>): void {
  snapshot = { ...snapshot, ...patch };
  emit();
}

function stopReloadPoller(): void {
  if (reloadPoller) {
    clearInterval(reloadPoller);
    reloadPoller = null;
  }
}

function startReloadPoller(fromVersion: string, fromBuild: number): void {
  if (typeof window === "undefined" || reloadPoller) return;
  let sawDisconnect = false;
  let attempts = 0;
  reloadPoller = setInterval(() => {
    attempts++;
    if (attempts > 80) {
      stopReloadPoller();
      return;
    }
    void fetch("/api/health", { cache: "no-store", headers: { "cache-control": "no-cache" } })
      .then(async (res) => {
        if (!res.ok) {
          sawDisconnect = true;
          return;
        }
        const data = await res.json().catch(() => null) as { app?: string; version?: string; build?: number } | null;
        if (!data || data.app !== "openmausbot") return;
        const versionChanged = Boolean(data.version && data.version !== fromVersion);
        const buildChanged = typeof data.build === "number" && data.build > fromBuild;
        if (versionChanged || buildChanged || (sawDisconnect && attempts >= 2)) {
          stopReloadPoller();
          window.location.reload();
        }
      })
      .catch(() => {
        sawDisconnect = true;
      });
  }, 1_500);
}

export function applySelfUpdateFrame(frame: Record<string, unknown>): void {
  const incoming = frame.status as SelfUpdateStatus | undefined;
  if (!incoming || typeof incoming !== "object" || typeof incoming.currentVersion !== "string") return;
  const activePhases = new Set(["waiting-idle", "downloading", "verifying", "extracting", "installing-deps", "restarting"]);
  setSnapshot({
    status: incoming,
    loading: false,
    checking: incoming.phase === "checking",
    applying: activePhases.has(incoming.phase),
    error: incoming.phase === "error" ? (incoming.error ?? null) : null,
    ...(incoming.phase !== "idle" && incoming.phase !== "available" ? { busyPrompt: null } : {}),
  });
  if (incoming.phase === "restarting") {
    startReloadPoller(incoming.currentVersion, incoming.currentBuild);
  }
}

export async function loadSelfUpdateStatus(options: { background?: boolean } = {}): Promise<SelfUpdateStatus | null> {
  if (typeof window === "undefined") return null;
  if (!options.background) setSnapshot({ loading: true });
  try {
    const status = await api<SelfUpdateStatus>("/api/self-update/status", {
      method: "GET",
      background: options.background,
    });
    const activePhases = new Set(["waiting-idle", "downloading", "verifying", "extracting", "installing-deps", "restarting"]);
    setSnapshot({
      status,
      loading: false,
      checking: status.phase === "checking",
      applying: activePhases.has(status.phase),
      error: status.phase === "error" ? (status.error ?? null) : null,
    });
    if (status.phase === "restarting") {
      startReloadPoller(status.currentVersion, status.currentBuild);
    }
    return status;
  } catch (error) {
    // Non-admin members or unauthenticated views simply hide update controls quietly.
    if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      setSnapshot({ loading: false });
      return null;
    }
    setSnapshot({ loading: false });
    return null;
  }
}

export async function checkSelfUpdate(): Promise<SelfUpdateStatus | null> {
  setSnapshot({ checking: true, error: null, busyPrompt: null });
  try {
    const status = await api<SelfUpdateStatus>("/api/self-update/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    setSnapshot({
      status,
      checking: false,
      error: status.phase === "error" ? (status.error ?? null) : null,
    });
    return status;
  } catch (error) {
    const message = error instanceof Error ? error.message : "检查更新失败";
    setSnapshot({ checking: false, error: message });
    return null;
  }
}

export async function applySelfUpdate(mode: "now" | "when-idle" | "force" = "now"): Promise<SelfUpdateStatus | null> {
  setSnapshot({ applying: true, error: null, busyPrompt: null });
  try {
    const status = await api<SelfUpdateStatus>("/api/self-update/apply", {
      method: "POST",
      body: JSON.stringify({ mode }),
    });
    setSnapshot({
      status,
      applying: true,
      error: null,
      busyPrompt: null,
    });
    if (status.phase === "restarting") {
      startReloadPoller(status.currentVersion, status.currentBuild);
    }
    return status;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.body?.code === "bots_busy") {
      const bots = Array.isArray(error.body.busyBots) ? (error.body.busyBots as SelfUpdateBusyBot[]) : [];
      const count = typeof error.body.busyCount === "number" ? error.body.busyCount : bots.length;
      setSnapshot({
        applying: false,
        error: null,
        busyPrompt: { count: Math.max(1, count), bots },
      });
      return null;
    }
    const message = error instanceof Error ? error.message : "启动更新失败";
    setSnapshot({ applying: false, error: message });
    return null;
  }
}

export async function cancelSelfUpdate(): Promise<SelfUpdateStatus | null> {
  setSnapshot({ busyPrompt: null });
  try {
    const status = await api<SelfUpdateStatus>("/api/self-update/cancel", {
      method: "POST",
      body: JSON.stringify({}),
    });
    setSnapshot({ status, applying: false, error: null, busyPrompt: null });
    return status;
  } catch (error) {
    const message = error instanceof Error ? error.message : "取消更新失败";
    setSnapshot({ error: message });
    return null;
  }
}

export function dismissBusyPrompt(): void {
  setSnapshot({ busyPrompt: null });
}

export function resetSelfUpdateStoreForTests(next?: Partial<SelfUpdateStoreState>): void {
  stopReloadPoller();
  fetchedOnce = false;
  snapshot = {
    status: null,
    loading: false,
    checking: false,
    applying: false,
    error: null,
    busyPrompt: null,
    ...next,
  };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): SelfUpdateStoreState {
  return snapshot;
}

export function useSelfUpdate(options: { autoLoad?: boolean } = {}): SelfUpdateStoreState {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (options.autoLoad === false || fetchedOnce) return;
    fetchedOnce = true;
    void loadSelfUpdateStatus({ background: true });
  }, [options.autoLoad]);
  return state;
}
