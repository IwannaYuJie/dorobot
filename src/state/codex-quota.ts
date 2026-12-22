import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { quotaResets, type CodexQuotaSnapshot } from "../../shared/codex-quota";
import type { InstanceInfo } from "./store";
import { useCodexCredits } from "./codex-credits";
import { api, ApiError } from "./api";

function isSubscription(instance?: InstanceInfo | null): instance is InstanceInfo {
  if (!instance || instance.driverKind !== "codex" || instance.codexEndpoint || instance.managed
    || instance.instanceId.startsWith("codex-endpoint-") || instance.access === "api" || instance.access === "custom") return false;
  const { snapshot } = instance;
  return snapshot?.state === "available" && snapshot.authenticated === true && snapshot.billing === "subscription"
    && !snapshot.chatgptPlan && snapshot.account?.method !== "api-key";
}

function supportsCodexQuota(instance?: InstanceInfo | null, model?: string | null): boolean {
  if (!isSubscription(instance)) return false;
  const { models } = instance;
  if (!models?.options) return false;
  const selected = model || models.default;
  return Boolean(selected) && !selected.includes("::") && models.options.some(option => option.id === selected && !option.custom);
}

interface Entry {
  login: string;
  loading: boolean;
  snapshot?: CodexQuotaSnapshot;
  failed?: boolean;
  lastReset?: number;
  retry?: number;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(id: string, entry?: Entry) {
  if (entry) entries.set(id, entry);
  else entries.delete(id);
  for (const listener of listeners) listener();
}

export function resetCodexQuotaCache() {
  entries.clear();
  for (const listener of listeners) listener();
}

async function load(id: string, login: string, reason: "auto" | "manual" | "reset", reset?: number) {
  const prior = entries.get(id);
  const current = prior?.login === login ? prior : undefined;
  const now = Date.now();
  const manual = reason === "manual";
  if (current?.loading || (current?.retry ?? 0) > now) return;
  if (manual && (current?.snapshot?.nextRefreshAt ?? 0) > now) return;
  if (reason === "auto" && !current?.failed && (current?.snapshot?.expiresAt ?? 0) > now) return;
  if (reset && reset <= (current?.lastReset ?? 0)) return;
  const pending: Entry = { ...current, login, loading: true, lastReset: reset ?? current?.lastReset };
  publish(id, pending);
  try {
    const snapshot = manual
      ? await api<CodexQuotaSnapshot>("/api/codex/quota/refresh", { method: "POST", body: JSON.stringify({ instanceId: id }) })
      : await api<CodexQuotaSnapshot>(`/api/codex/quota?instanceId=${encodeURIComponent(id)}`, { background: true });
    if (entries.get(id) !== pending) return;
    if (snapshot.instanceId !== id) throw new Error("Quota instance mismatch");
    publish(id, { login, snapshot, loading: false, lastReset: pending.lastReset });
  } catch (error) {
    if (entries.get(id) !== pending) return;
    const discard = error instanceof ApiError && [401, 403, 404].includes(error.status);
    publish(id, { ...pending, snapshot: discard ? undefined : pending.snapshot, loading: false, failed: true, retry: Date.now() + 30_000 });
  }
}

export function useCodexQuota(instance: InstanceInfo | null | undefined, model: string | null | undefined, busy: boolean, open: boolean) {
  const id = instance?.instanceId;
  const enabled = supportsCodexQuota(instance, model);
  const login = JSON.stringify([instance?.snapshot?.account?.email, instance?.snapshot?.account?.organization, instance?.cli]);
  const entry = useSyncExternalStore(subscribe, () => {
    const value = enabled && id ? entries.get(id) : undefined;
    return value?.login === login ? value : undefined;
  }, () => undefined);
  const [now, setNow] = useState(Date.now);
  const wasBusy = useRef(false);
  const snapshot = entry?.snapshot;
  const eligible = isSubscription(instance);
  const credits = useCodexCredits(enabled && snapshot?.creditsAvailable ? id : undefined, login, open, () => {
    if (id && enabled) {
      const aliases = [...entries].filter(([, value]) => value.login === login);
      for (const [other] of aliases) {
        publish(other);
        void load(other, login, "auto");
      }
      if (!entries.has(id)) void load(id, login, "auto");
    }
  });
  const expiry = credits.data ? credits.data.next?.expiresAt : snapshot?.creditExpiresAt;
  useEffect(() => {
    if (!enabled || open || !expiry) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [enabled, open, expiry]);
  useEffect(() => {
    if (id && !eligible && entries.has(id)) publish(id);
  }, [id, eligible]);
  useEffect(() => {
    if (!enabled || !id) return;
    setNow(Date.now());
    void load(id, login, "auto");
  }, [enabled, id, login]);
  useEffect(() => {
    if (enabled && id && wasBusy.current && !busy) void load(id, login, "auto");
    wasBusy.current = busy;
  }, [busy, enabled, id, login]);
  useEffect(() => {
    if (!enabled || !open || !id) return;
    setNow(Date.now());
    void load(id, login, "auto");
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [enabled, open, id, login]);
  useEffect(() => {
    if (!id || !snapshot?.usage || entry?.loading || entry?.failed || snapshot.stale) return;
    const after = Math.max(entry?.lastReset ?? 0, Date.parse(snapshot.fetchedAt ?? "") || 0);
    const reset = Math.min(...quotaResets(snapshot.usage).filter(at => at > after));
    if (!Number.isFinite(reset)) return;
    let timer: number;
    const schedule = () => {
      const delay = Math.min(2_147_483_647, Math.max(0, reset - Date.now() + 250));
      timer = window.setTimeout(() => {
        if (entries.get(id) !== entry) return;
        if (Date.now() < reset) schedule();
        else void load(id, login, "reset", reset);
      }, delay);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [id, login, entry, snapshot]);

  return {
    visible: enabled && snapshot?.status !== "unsupported",
    snapshot, now, loading: Boolean(entry?.loading), failed: Boolean(entry?.failed),
    cooldownRemainingMs: Math.max(0, (entry?.retry ?? snapshot?.nextRefreshAt ?? 0) - now),
    credits, expiring: Boolean(expiry && expiry > now && expiry - now <= 86_400_000),
    refresh: () => { if (id && enabled) { void load(id, login, "manual"); void credits.request("refresh"); } },
  };
}
