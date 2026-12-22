import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";

import { IMPRESSION_CATEGORIES } from "../../shared/impression-profile.ts";
import { json } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { ImpressionProfileError, type ImpressionProfileService } from "../impression-profile.ts";
import { PASS, type RouteHandler } from "./table.ts";

const settingsPatchSchema = z.object({
  enabled: z.boolean(),
});

const addItemSchema = z.object({
  category: z.enum(IMPRESSION_CATEGORIES),
  text: z.string().trim().min(1).max(300),
  locked: z.boolean().optional(),
});

const patchItemSchema = z.object({
  text: z.string().trim().min(1).max(300).optional(),
  locked: z.boolean().optional(),
}).refine((val) => val.text !== undefined || val.locked !== undefined, {
  message: "At least one of text or locked is required",
});

const restoreExcludedSchema = z.object({
  restoreItem: z.boolean().optional(),
}).optional();

function replyError(res: ServerResponse, error: unknown) {
  if (error instanceof ImpressionProfileError) {
    return json(res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    });
  }
  const message = error instanceof Error ? error.message : "Internal error";
  return json(res, 500, { error: message });
}

async function readJsonBody(readBody: (req: IncomingMessage) => Promise<unknown>, req: IncomingMessage): Promise<unknown> {
  let raw: unknown;
  try {
    raw = await readBody(req);
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 400;
    const message = error instanceof Error ? error.message : "Invalid JSON body";
    throw new ImpressionProfileError("validation", status, message);
  }
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new ImpressionProfileError("validation", 400, "Invalid JSON body");
    }
  }
  return raw;
}

export interface ImpressionProfileRoutesOptions {
  refusal?: (auth: RequestAuth) => string | null;
}

export function createImpressionProfileRoutes(
  service: ImpressionProfileService,
  options?: ImpressionProfileRoutesOptions,
): RouteHandler {
  return async ({ req, res, url, path, method, readBody, auth }) => {
    if (!path.startsWith("/api/impression-profile")) return PASS;
    if (!auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Admin scope required", code: "forbidden" });
    }
    const refused = options?.refusal?.(auth);
    if (refused) {
      return json(res, 403, { error: refused, code: "forbidden" });
    }

    try {
      if (path === "/api/impression-profile" && method === "GET") {
        return json(res, 200, service.getState());
      }

      if (path === "/api/impression-profile/settings" && method === "PATCH") {
        const body = await readJsonBody(readBody, req);
        const parsed = settingsPatchSchema.safeParse(body);
        if (!parsed.success) {
          return json(res, 400, { error: "Invalid settings payload", code: "validation" });
        }
        return json(res, 200, service.setEnabled(parsed.data.enabled));
      }

      if (path === "/api/impression-profile/refresh" && method === "POST") {
        const result = await service.refresh("manual");
        return json(res, 200, result);
      }

      if (path === "/api/impression-profile/items" && method === "POST") {
        const body = await readJsonBody(readBody, req);
        const parsed = addItemSchema.safeParse(body);
        if (!parsed.success) {
          return json(res, 400, { error: "Invalid item payload", code: "validation" });
        }
        return json(res, 200, service.addItem(parsed.data));
      }

      const itemMatch = path.match(/^\/api\/impression-profile\/items\/([^/]+)$/);
      if (itemMatch) {
        const itemId = decodeURIComponent(itemMatch[1]!);
        if (method === "PATCH") {
          const body = await readJsonBody(readBody, req);
          const parsed = patchItemSchema.safeParse(body);
          if (!parsed.success) {
            return json(res, 400, { error: "Invalid item patch payload", code: "validation" });
          }
          return json(res, 200, service.updateItem(itemId, parsed.data));
        }
        if (method === "DELETE") {
          const exclude = url.searchParams.get("exclude") === "true";
          return json(res, 200, service.deleteItem(itemId, { exclude }));
        }
      }

      const resurrectMatch = path.match(/^\/api\/impression-profile\/items\/([^/]+)\/resurrect$/);
      if (resurrectMatch && method === "POST") {
        const itemId = decodeURIComponent(resurrectMatch[1]!);
        return json(res, 200, service.resurrectItem(itemId));
      }

      const restoreMatch = path.match(/^\/api\/impression-profile\/excluded\/([^/]+)\/restore$/);
      if (restoreMatch && method === "POST") {
        const excludedId = decodeURIComponent(restoreMatch[1]!);
        const body = await readJsonBody(readBody, req);
        const parsed = restoreExcludedSchema.safeParse(body);
        if (!parsed.success) {
          return json(res, 400, { error: "Invalid restore payload", code: "validation" });
        }
        return json(res, 200, service.restoreExcluded(excludedId, { restoreItem: parsed.data?.restoreItem }));
      }

      const excludedMatch = path.match(/^\/api\/impression-profile\/excluded\/([^/]+)$/);
      if (excludedMatch && method === "DELETE") {
        const excludedId = decodeURIComponent(excludedMatch[1]!);
        return json(res, 200, service.removeExcluded(excludedId));
      }

      return PASS;
    } catch (error) {
      return replyError(res, error);
    }
  };
}
