import { QUICK_PHRASES_MAX } from "../../shared/quick-phrases.ts";
import {
  QuickPhraseError,
  createQuickPhrase,
  deleteQuickPhrase,
  listQuickPhrases,
  reorderQuickPhrases,
  updateQuickPhrase,
} from "../quick-phrases-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface QuickPhraseRouteDeps {
  dataDir: string;
  refusal?: (auth: RequestAuth) => string | null;
  broadcast: (event: { kind: "quick_phrases.updated"; at: number }) => void;
}

const ITEM_RE = /^\/api\/quick-phrases\/([\w-]+)$/;
const MAX_BODY_BYTES = 64 * 1024;

function parseObject(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

/**
 * Zero-token server-synced quick phrases (max 50).
 * Never calls any model or AI helper; pure deterministic CRUD + live broadcast.
 */
export function createQuickPhraseRoutes(deps: QuickPhraseRouteDeps): RouteHandler {
  return async ({ req, res, method, path, auth, json, readBody }) => {
    if (path !== "/api/quick-phrases" && !path.startsWith("/api/quick-phrases/")) {
      return PASS;
    }

    if (method === "GET" && path === "/api/quick-phrases") {
      const phrases = await listQuickPhrases(deps.dataDir);
      res.setHeader("cache-control", "no-store");
      return json(res, 200, { phrases, max: QUICK_PHRASES_MAX });
    }

    const denied = deps.refusal?.(auth);
    if (denied) return json(res, 403, { error: denied, code: "forbidden" });

    try {
      if (method === "POST" && path === "/api/quick-phrases") {
        let body: unknown;
        try {
          body = await readBody(req, MAX_BODY_BYTES);
        } catch {
          return json(res, 400, { error: "Invalid JSON body." });
        }
        const obj = parseObject(body);
        if (!obj) return json(res, 400, { error: "JSON object required." });
        const result = await createQuickPhrase(deps.dataDir, { title: obj.title, content: obj.content });
        deps.broadcast({ kind: "quick_phrases.updated", at: Date.now() });
        return json(res, 201, { ...result, max: QUICK_PHRASES_MAX });
      }

      if (method === "PUT" && path === "/api/quick-phrases/reorder") {
        let body: unknown;
        try {
          body = await readBody(req, MAX_BODY_BYTES);
        } catch {
          return json(res, 400, { error: "Invalid JSON body." });
        }
        const obj = parseObject(body);
        if (!obj) return json(res, 400, { error: "JSON object required." });
        const phrases = await reorderQuickPhrases(deps.dataDir, obj.ids);
        deps.broadcast({ kind: "quick_phrases.updated", at: Date.now() });
        return json(res, 200, { phrases, max: QUICK_PHRASES_MAX });
      }

      const itemMatch = ITEM_RE.exec(path);
      if (itemMatch) {
        const id = itemMatch[1]!;
        if (method === "PATCH") {
          let body: unknown;
          try {
            body = await readBody(req, MAX_BODY_BYTES);
          } catch {
            return json(res, 400, { error: "Invalid JSON body." });
          }
          const obj = parseObject(body);
          if (!obj) return json(res, 400, { error: "JSON object required." });
          const result = await updateQuickPhrase(deps.dataDir, id, { title: obj.title, content: obj.content });
          deps.broadcast({ kind: "quick_phrases.updated", at: Date.now() });
          return json(res, 200, { ...result, max: QUICK_PHRASES_MAX });
        }
        if (method === "DELETE") {
          const phrases = await deleteQuickPhrase(deps.dataDir, id);
          deps.broadcast({ kind: "quick_phrases.updated", at: Date.now() });
          return json(res, 200, { ok: true, phrases, max: QUICK_PHRASES_MAX });
        }
      }
    } catch (error) {
      if (error instanceof QuickPhraseError) {
        return json(res, error.status, { error: error.message, code: error.code });
      }
      throw error;
    }

    return PASS;
  };
}
