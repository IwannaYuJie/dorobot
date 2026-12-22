import type { RequestAuth } from "../request-auth.ts";
import { clearCodexQuota, emptyQuota } from "../codex-quota.ts";
import type { InstanceConfigMap, ProviderSnapshot } from "../contracts.ts";
import { loadCodexQuota, planAccountsFromInstances } from "../plan-usage.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createCodexQuotaRoutes(deps: {
  configs: () => InstanceConfigMap;
  snapshot: (id: string) => ProviderSnapshot | undefined;
  refusal: (auth: RequestAuth) => string | null;
  load?: typeof loadCodexQuota;
  desktopManaged?: boolean;
}): RouteHandler {
  return async ({ method, path, url, req, res, json, readBody, auth }) => {
    const refresh = method === "POST" && path === "/api/codex/quota/refresh";
    if (!refresh && !(method === "GET" && path === "/api/codex/quota")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin scope required" });
    const refused = deps.refusal(auth);
    if (refused) return json(res, 403, { error: refused });
    const body = method === "POST" ? await readBody(req, 4096) : null;
    const raw = method === "POST" ? body?.instanceId : url.searchParams.get("instanceId");
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id) return json(res, 400, { error: "instanceId required" });
    const configs = deps.configs();
    if (!Object.hasOwn(configs, id)) return json(res, 404, { error: "Unknown instance" });
    const [account] = planAccountsFromInstances({ [id]: configs[id] });
    const snapshot = deps.snapshot(id);
    if (account?.driver !== "codex" || account.noUsage || snapshot?.chatgptPlan
      || snapshot?.billing === "metered" || snapshot?.account?.method === "api-key") {
      clearCodexQuota(id);
      return json(res, 200, emptyQuota(id, "unsupported"));
    }
    if (snapshot?.state !== "available" || snapshot.authenticated !== true || snapshot.billing !== "subscription") {
      clearCodexQuota(id);
      return json(res, 200, emptyQuota(id, "unauthenticated"));
    }
    const result = await (deps.load ?? loadCodexQuota)(account, { refresh });
    return json(res, 200, { ...result, creditsAvailable: false });
  };
}
