import type { createExtensionHost } from "../boot/extensions.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createExtensionRoutes(
  host: ReturnType<typeof createExtensionHost>,
  ownerAdminRefusal: (auth: RequestAuth) => string | null,
): RouteHandler {
  return async ({ req, res, method, path, auth, json, readBody }) => {
    const match = method === "POST" && /^\/api\/extensions\/([\w.-]+)\/([a-z]+)$/.exec(path);
    if (!match && !(method === "GET" && path === "/api/extensions")) return PASS;
    const denied = ownerAdminRefusal(auth);
    if (denied) return json(res, 403, { error: denied, code: "forbidden" });
    res.setHeader("cache-control", "no-store");
    if (match) {
      const [, id, action] = match;
      const body = await readBody(req).catch(() => null);
      const kind = body?.kind ?? "executor";
      const row = host.list().find(r => r.kind === kind && r.id === id && r.version === body?.version);
      if (!row || row.archived !== (action === "restore")) {
        return json(res, 404, { error: "Local extension version not found" });
      }
      try {
        await host.change(action, { kind: row.kind, id, version: row.version });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : "Extension change failed" });
      }
    }
    return json(res, 200, { extensions: host.list() });
  };
}
