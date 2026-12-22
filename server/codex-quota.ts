import { createHash } from "node:crypto";
import { quotaResets, type CodexQuotaSnapshot, type PlanWindows } from "../shared/codex-quota.ts";
import { codexHome } from "./drivers/codex-identity.ts";
import type { PlanAccount, PlanCredential, PlanUsageDeps } from "./plan-usage.ts";

export type CodexReply =
  | { status: "ok"; usage: PlanWindows }
  | { status: "unauthenticated" }
  | { status: "unavailable"; retryAfter?: string | null };

const TTL = 300_000;
const COOLDOWN = 30_000;

interface Entry {
  identity: string;
  sample?: { usage: PlanWindows; at: number; expires: number };
  pending?: Promise<void>;
  rejected: boolean;
  failures: number;
  retry: number;
  manual: number;
}

const entries = new Map<string, Entry>();
const sources = new Map<string, string>();
const retryAfter = new Map<string, number>();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (login: PlanCredential) => hash(JSON.stringify([login.accountId, login.token]));

export function clearCodexQuota(instanceId?: string): void {
  if (instanceId === undefined) {
    entries.clear();
    sources.clear();
    retryAfter.clear();
    return;
  }
  const source = sources.get(instanceId);
  if (source) entries.delete(source);
  sources.delete(instanceId);
}

export function emptyQuota(instanceId: string, status: "unsupported" | "unauthenticated"): CodexQuotaSnapshot {
  return { instanceId, status, usage: null, stale: false, fetchedAt: null, expiresAt: 0, nextRefreshAt: 0 };
}

function retryTime(value: string, now: number): number {
  const at = /^\d+$/.test(value.trim()) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) && at > now ? at : 0;
}

export async function readCodexQuota(
  account: PlanAccount,
  deps: PlanUsageDeps,
  fetchUsage: (token: string, id: string | null, deps: PlanUsageDeps) => Promise<CodexReply>,
): Promise<CodexQuotaSnapshot> {
  const { id } = account;
  if (account.driver !== "codex" || account.noUsage) {
    clearCodexQuota(id);
    return emptyQuota(id, "unsupported");
  }
  const home = codexHome({ ...(deps.env ?? process.env), ...account.environment });
  const source = home && hash(home);
  if (sources.get(id) !== source) clearCodexQuota(id);
  if (!source) return emptyQuota(id, "unauthenticated");
  sources.set(id, source);
  let login: PlanCredential | undefined;
  try { login = await deps.credentials.read(account); } catch { login = undefined; }
  if (sources.get(id) !== source) return emptyQuota(id, "unauthenticated");
  if (!login?.token || login.expired || login.unsupported) {
    entries.delete(source);
    return emptyQuota(id, login?.unsupported ? "unsupported" : "unauthenticated");
  }

  const clock = deps.now ?? Date.now;
  const now = clock();
  const identity = fingerprint(login);
  const rateKey = login.accountId ? hash(login.accountId) : source;
  for (const [key, until] of retryAfter) if (until <= now) retryAfter.delete(key);
  const previous = entries.get(source);
  const entry: Entry = previous?.identity === identity ? previous : {
    identity, rejected: false, failures: 0, retry: 0, manual: 0,
  };
  entries.set(source, entry);
  const blockedUntil = Math.max(entry.retry, retryAfter.get(rateKey) ?? 0);
  const expired = !entry.sample || now >= entry.sample.expires || entry.failures > 0
    || (deps.forLimits && now - entry.sample.at >= 45_000);
  const due = deps.refresh ? deps.forLimits || now >= entry.manual : expired;
  if (!entry.pending && due && now >= blockedUntil) {
    const started = now;
    entry.pending = fetchUsage(login.token, login.accountId, deps).then(reply => {
      const at = clock();
      if (reply.status === "unavailable" && reply.retryAfter) {
        const until = retryTime(reply.retryAfter, at);
        if (until) retryAfter.set(rateKey, Math.max(until, retryAfter.get(rateKey) ?? 0));
      }
      if (entries.get(source) !== entry) return;
      entry.manual = at + COOLDOWN;
      entry.rejected = reply.status === "unauthenticated";
      if (reply.status === "ok") {
        const resets = quotaResets(reply.usage).filter(reset => reset > started);
        entry.sample = { usage: reply.usage, at: started, expires: Math.min(started + TTL, ...resets) };
        entry.failures = entry.retry = 0;
      } else {
        if (entry.rejected) entry.sample = undefined;
        entry.retry = at + Math.min(600_000, COOLDOWN * 2 ** entry.failures++);
      }
    }).finally(() => { entry.pending = undefined; });
  }
  const pending = entry.pending;
  if (pending) await pending;
  // A replaced login must not receive a response started by the previous one.
  if (entries.get(source) !== entry || sources.get(id) !== source) return emptyQuota(id, "unauthenticated");
  if (pending && deps.credentials.currentCodex && fingerprint(deps.credentials.currentCodex(account)) !== identity) {
    entries.delete(source);
    return emptyQuota(id, "unauthenticated");
  }
  const nextRefreshAt = Math.max(entry.manual, entry.retry, retryAfter.get(rateKey) ?? 0);
  return {
    instanceId: id,
    status: entry.rejected ? "unauthenticated" : entry.failures || !entry.sample ? "unavailable" : "ok",
    usage: entry.sample?.usage ?? null,
    stale: Boolean(entry.sample && entry.failures),
    fetchedAt: entry.sample ? new Date(entry.sample.at).toISOString() : null,
    expiresAt: entry.failures || !entry.sample ? nextRefreshAt : entry.sample.expires,
    nextRefreshAt,
  };
}

export function seedCodexQuota(account: PlanAccount, login: PlanCredential, usage: PlanWindows, at: number): void {
  const home = codexHome({ ...process.env, ...account.environment });
  if (!home) return;
  const source = hash(home);
  sources.set(account.id, source);
  entries.set(source, {
    identity: fingerprint(login), rejected: false, failures: 0, retry: 0, manual: at + COOLDOWN,
    sample: { usage, at, expires: Math.min(at + TTL, ...quotaResets(usage).filter(reset => reset > at)) },
  });
}
