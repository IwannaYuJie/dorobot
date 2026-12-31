import { runPhraseCommand, type PhraseExecutor } from "../boot/phrase-routes.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface QuickPhraseRouteDeps {
  dataDir: string;
  refusal?: (auth: RequestAuth) => string | null;
  broadcast: (event: { kind: "quick_phrases.updated"; at: number }) => void;
  execute?: PhraseExecutor;
}

const ITEM_RE = /^\/api\/quick-phrases\/([\w-]+)$/;
const MAX_BODY_BYTES = 64 * 1024;

const standalone: PhraseExecutor = async (method, input) => {
  const adapter = new URL("../host/phrase-document.ts", import.meta.url);
  const { invoke } = await import(adapter.href) as { invoke: PhraseExecutor };
  return invoke(method, input);
};

export function createQuickPhraseRoutes(deps: QuickPhraseRouteDeps): RouteHandler {
  const execute = deps.execute ?? standalone;
  return async ({ req, res, method, path, auth, json, readBody }) => {
    const base = path === "/api/quick-phrases";
    if (!base && !path.startsWith("/api/quick-phrases/")) return PASS;
    if (method === "GET" && base) res.setHeader("cache-control", "no-store");
    else {
      const denied = deps.refusal?.(auth);
      if (denied) return json(res, 403, { error: denied, code: "forbidden" });
    }
    const id = ITEM_RE.exec(path)?.[1];
    if (!(base && (method === "GET" || method === "POST"))
      && !(id === "reorder" && method === "PUT")
      && !(id && (method === "PATCH" || method === "DELETE"))) return PASS;
    let body: unknown;
    if (method !== "GET" && method !== "DELETE") {
      try {
        body = await readBody(req, MAX_BODY_BYTES);
      } catch {
        return json(res, 400, { error: "Invalid JSON body." });
      }
    }
    const reply = await runPhraseCommand(deps.dataDir, execute, method, body, id);
    if (reply.document) deps.broadcast({ kind: "quick_phrases.updated", at: Date.now() });
    return json(res, reply.status, reply.body);
  };
}
