import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearCodexQuota } from "./codex-quota.ts";
import { clearPlanUsageCache, fileCredentialReader, loadCodexQuota, loadPlanUsage, planAccountsFromInstances, type PlanFetch } from "./plan-usage.ts";
import { createCodexQuotaRoutes } from "./routes/codex-quota.ts";
import type { RouteContext } from "./routes/table.ts";
import type { InstanceConfigMap, ProviderSnapshot } from "./contracts.ts";

const configs: InstanceConfigMap = {
  codex: { driver: "codex" }, chatgpt: { driver: "codex" }, claude: { driver: "claudeAgent" },
  cpa: { driver: "codex", config: { endpoint: { url: "https://example.invalid" } } },
  managed: { driver: "codex", config: { managed: {} } },
  hosted: { driver: "codex", config: { authMode: "chatgpt-plan" } },
};
const [codex, chatgpt] = planAccountsFromInstances(configs);
const windowOf = (used_percent: number, limit_window_seconds = 604800) => ({ used_percent, limit_window_seconds });
const response = (used = 2) => Response.json({
  plan_type: "prolite", rate_limit: { primary_window: windowOf(used) },
  account_id: "fixture-account", email: "private@example.invalid",
});
const login = (accountId = "fixture-account") => ({ token: "fixture-token", accountId, expired: false });
const NOW = Date.parse("2026-12-10T00:00:00Z");
let now = NOW;
const fetch = vi.fn<PlanFetch>();
const deps = { credentials: { read: () => login() }, fetch, now: () => now, env: { HOME: "/fixture" } };
beforeEach(() => {
  clearPlanUsageCache();
  now = NOW;
  fetch.mockReset().mockImplementation(async () => response());
});

describe("Codex quota", () => {
  it("shares one upstream read across both ids and a full report without evicting other providers", async () => {
    const full = () => loadPlanUsage({ ...deps, accounts: planAccountsFromInstances(configs), now });
    const [one, two, report] = await Promise.all([loadCodexQuota(codex, deps), loadCodexQuota(chatgpt, deps), full()]);
    expect(one).toMatchObject({ instanceId: "codex", usage: { plan: "prolite", weekly: { remainingPercent: 98 }, fiveHour: { available: false } } });
    expect(two).toEqual({ ...one, instanceId: "chatgpt" });
    expect(JSON.stringify(one)).not.toMatch(/fixture|private|token|account_id|auth.json/);
    expect(report.providers.map(row => row.id)).toEqual(["codex", "chatgpt", "claude"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    now += 31_000;
    await loadCodexQuota(chatgpt, { ...deps, refresh: true });
    await full();
    expect(fetch.mock.calls.filter(([url]) => url.includes("anthropic"))).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("enforces cooldown, 5 minute TTL and one read when a future reset passes", async () => {
    fetch.mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { ...windowOf(100), reset_at: NOW + 60_000 } } }));
    const first = await loadCodexQuota(codex, deps);
    expect(first.usage?.weekly.remainingPercent).toBe(0);
    expect(first.nextRefreshAt).toBe(NOW + 30_000);
    now += 29_999;
    await loadCodexQuota(chatgpt, { ...deps, refresh: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    now = NOW + 60_000;
    await loadCodexQuota(codex, deps);
    now += 299_999;
    await loadCodexQuota(chatgpt, deps);
    expect(fetch).toHaveBeenCalledTimes(2);
    now++;
    await loadCodexQuota(codex, deps);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["900", new Date(NOW + 930_000).toUTCString()])("honors Retry-After %s across manual refresh, aliases and limits", async value => {
    await loadCodexQuota(codex, deps);
    now += 30_000;
    fetch.mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": value } }));
    const refresh = { ...deps, refresh: true };
    const stale = await loadCodexQuota(codex, refresh);
    expect(stale).toMatchObject({ stale: true, status: "unavailable", nextRefreshAt: NOW + 930_000, usage: { weekly: { remainingPercent: 98 } } });
    now += 899_999;
    await loadCodexQuota(chatgpt, refresh);
    const report = await loadPlanUsage({ ...refresh, forLimits: true, accounts: [codex], now });
    expect(report.providers[0].ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    now++;
    expect((await loadCodexQuota(chatgpt, refresh)).stale).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("backs off to ten minutes, drops stale data on 401 and never turns errors into 0%", async () => {
    await loadCodexQuota(codex, deps);
    now += 300_000;
    fetch.mockRejectedValue(new Error("/fixture/auth.json"));
    for (const seconds of [30, 60, 120, 240, 480, 600, 600]) {
      const result = await loadCodexQuota(codex, deps);
      expect(result.nextRefreshAt).toBe(now + seconds * 1000);
      expect(result.stale).toBe(true);
      now = result.nextRefreshAt;
    }
    fetch.mockResolvedValueOnce(new Response("", { status: 401 }));
    expect(await loadCodexQuota(codex, deps)).toMatchObject({ status: "unauthenticated", usage: null, stale: false });
  });

  it("rejects late replies after account changes, logout and configuration replacement", async () => {
    let identity = "one";
    const options = { ...deps, credentials: { read: () => identity ? login(identity) : { ...login(), token: null } } };
    let resolve!: (value: Response) => void;
    const late = new Promise<Response>(done => { resolve = done; });
    fetch.mockImplementationOnce(() => late);
    const old = loadCodexQuota(codex, options);
    await Promise.resolve();
    identity = "two";
    const fresh = await loadCodexQuota(codex, options);
    resolve(response(99));
    expect((await old).usage).toBeNull();
    expect(await loadCodexQuota(codex, options)).toEqual(fresh);
    identity = "";
    expect((await loadCodexQuota(codex, options)).usage).toBeNull();
    identity = "two";
    await loadCodexQuota(codex, options);
    clearCodexQuota("codex");
    await loadCodexQuota(codex, options);
    await loadCodexQuota({ ...codex, environment: { CODEX_HOME: "/different" } }, options);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("does not replay the full-report cache for an API key or a changed login", async () => {
    let contents = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "fixture-token" } });
    const credentials = fileCredentialReader({ env: deps.env, readText: () => contents });
    const full = () => loadPlanUsage({ accounts: [codex], fetch, credentials, now });
    expect((await full()).providers[0].ok).toBe(true);
    contents = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture-key", access_token: "fixture-token" });
    expect((await full()).providers).toEqual([]);
    expect((await loadCodexQuota(codex, { ...deps, credentials })).status).toBe("unsupported");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps labels private and treats a malformed window as unavailable", async () => {
    fetch.mockResolvedValueOnce(Response.json({ plan_type: "fixture-account", additional_rate_limits: [
      { limit_name: "fixture-token", rate_limit: windowOf(50) }, { limit_name: "/fixture/auth.json", rate_limit: windowOf(30) },
      { limit_name: "Review", rate_limit: windowOf(30) }, { rate_limit: windowOf(20, 86400) },
    ] }));
    const data = await loadCodexQuota(codex, deps);
    expect(JSON.stringify(data)).not.toContain("fixture");
    expect(data.usage?.models.map(model => model.name)).toEqual(["Review"]);
    expect(data.usage?.extra[0].remainingPercent).toBe(80);
    clearPlanUsageCache();
    fetch.mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 5 } } }));
    expect(await loadCodexQuota(codex, deps)).toMatchObject({ status: "unavailable", usage: null });
  });

  it("guards both routes, never falls back, and excludes non-subscriptions before reading credentials", async () => {
    const load = vi.fn<typeof loadCodexQuota>(async (account, options) => loadCodexQuota(account, { ...deps, ...options }));
    let snapshot: ProviderSnapshot = { state: "available", billing: "subscription", authenticated: true };
    let refusal: string | null = null;
    const route = createCodexQuotaRoutes({ configs: () => configs, snapshot: () => snapshot, refusal: () => refusal, load });
    async function call(id: string, method = "GET", scopes = ["admin"]) {
      const json = vi.fn(), setHeader = vi.fn();
      const path = "/api/codex/quota" + (method === "POST" ? "/refresh" : "");
      await route({ method, path, url: new URL("http://fixture" + path + "?instanceId=" + (method === "POST" ? "chatgpt" : id)),
        auth: { scopes }, res: { setHeader }, json, readBody: async () => ({ instanceId: id }) } as unknown as RouteContext);
      expect(setHeader).toHaveBeenCalledWith("cache-control", "no-store");
      return json.mock.calls[0].slice(1);
    }
    expect((await call("codex", "GET", []))[0]).toBe(403);
    refusal = "owner";
    expect((await call("codex", "POST"))[0]).toBe(403);
    refusal = null;
    expect((await call(""))[0]).toBe(400);
    expect((await call("", "POST"))[0]).toBe(400);
    expect((await call("unknown"))[0]).toBe(404);
    for (const id of ["cpa", "managed", "hosted", "claude"]) expect((await call(id))[1].status).toBe("unsupported");
    snapshot.account = { method: "api-key" };
    expect((await call("codex"))[1].status).toBe("unsupported");
    expect(load).not.toHaveBeenCalled();
    snapshot.account = { method: "login" };
    expect((await call("codex", "POST"))[1].instanceId).toBe("codex");
    expect(load).toHaveBeenCalledWith(codex, { refresh: true });
  });
});
