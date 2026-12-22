import type { IncomingMessage, ServerResponse } from "node:http";

import type { RequestAuth } from "../request-auth.ts";
import { SelfUpdateError, type SelfUpdateService } from "../self-update.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface SelfUpdateRouteDeps {
  service: SelfUpdateService;
  refusal: (auth: RequestAuth) => string | null;
}

function isSameOriginPost(req: IncomingMessage): boolean {
  const fetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = String(req.headers.origin ?? "").trim();
  const host = String(req.headers.host ?? "").trim();
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host.toLowerCase() !== host.toLowerCase()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function createSelfUpdateRoutes(deps: SelfUpdateRouteDeps): RouteHandler {
  const { service, refusal } = deps;

  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (!path.startsWith("/api/self-update/")) return PASS;

    const denied = refusal(auth);
    if (denied) {
      return json(res, 403, { error: denied, code: "forbidden" });
    }

    const replyError = (r: ServerResponse, error: unknown) => {
      if (error instanceof SelfUpdateError) {
        return json(r, error.status, {
          error: error.message,
          code: error.code,
          ...(error.busyBots ? { busyBots: error.busyBots, busyCount: error.busyBots.length } : {}),
        });
      }
      return json(r, 500, { error: error instanceof Error ? error.message : "Internal error" });
    };

    if (method === "GET" && path === "/api/self-update/status") {
      res.setHeader("Cache-Control", "no-store");
      return json(res, 200, service.status());
    }

    if (method === "POST" && (path === "/api/self-update/check" || path === "/api/self-update/apply" || path === "/api/self-update/cancel")) {
      const mediaType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      if (!isSameOriginPost(req)) {
        return json(res, 403, { error: "Cross-origin self-update request rejected.", code: "cross_origin" });
      }

      res.setHeader("Cache-Control", "no-store");
      try {
        if (path === "/api/self-update/check") {
          const status = await service.check({ force: true });
          return json(res, 200, status);
        }
        if (path === "/api/self-update/cancel") {
          return json(res, 200, service.cancel());
        }
        const rawBody = await readBody(req).catch(() => ({})) as Record<string, unknown>;
        const rawMode = rawBody?.mode;
        const mode = rawMode === "when-idle" || rawMode === "force" ? rawMode : "now";
        const status = await service.apply({ mode });
        return json(res, 202, status);
      } catch (error) {
        return replyError(res, error);
      }
    }

    return PASS;
  };
}
