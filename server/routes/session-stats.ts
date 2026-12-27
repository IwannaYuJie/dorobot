import type { RequestAuth } from "../request-auth.ts";
import type { SessionStatsEngine, SessionStatsTarget } from "../session-stats.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SESSION_STATS_PATH = /^\/api\/threads\/([\w-]+)\/stats$/;
export const SESSION_STATS_RESET_PATH = /^\/api\/threads\/([\w-]+)\/stats\/reset$/;

export function isSessionStatsRequest(method: string, path: string) {
  return (method === "GET" && SESSION_STATS_PATH.test(path)) || (method === "POST" && SESSION_STATS_RESET_PATH.test(path));
}

export type SessionStatsOwner = { bot: string } | { group: string };

interface SessionStatsRoutesDeps {
  engine: Pick<SessionStatsEngine, "snapshot" | "emptySnapshot" | "resetBaseline">;
  owner(threadId: string): SessionStatsOwner | undefined;
  target(owner: SessionStatsOwner, threadId?: string): SessionStatsTarget | null;
  refusal(auth: RequestAuth, threadId: string): string | null;
  visible(auth: RequestAuth, owner: SessionStatsOwner): boolean;
}

export function createSessionStatsRoutes(deps: SessionStatsRoutesDeps): RouteHandler {
  return async ({ method, path, url, auth, json, res }) => {
    const getThreadId = method === "GET" ? SESSION_STATS_PATH.exec(path)?.[1] : undefined;
    const resetThreadId = method === "POST" ? SESSION_STATS_RESET_PATH.exec(path)?.[1] : undefined;
    const threadId = getThreadId ?? resetThreadId;
    if (!threadId) return PASS;
    const isReset = Boolean(resetThreadId);

    const forbidden = () => json(res, 403, { error: "forbidden: this conversation is outside your access" });
    const unknown = () => json(res, 404, { error: "no such thread" });
    const refused = deps.refusal(auth, threadId);
    if (refused) return forbidden();

    const owner = deps.owner(threadId);
    res.setHeader("cache-control", "no-store");
    if (owner) {
      if (!deps.visible(auth, owner)) return forbidden();
      const resolveTarget = () => deps.target(owner, threadId) ?? { botId: null, groupId: null };
      const stats = isReset
        ? await deps.engine.resetBaseline(threadId, resolveTarget)
        : await deps.engine.snapshot(threadId, resolveTarget);
      if (deps.refusal(auth, threadId) || !deps.visible(auth, owner)) return forbidden();
      const current = deps.owner(threadId);
      if (!current || ("bot" in owner ? !("bot" in current) || current.bot !== owner.bot : !("group" in current) || current.group !== owner.group)) return unknown();
      return json(res, 200, stats);
    }

    const groupId = url.searchParams.get("groupId");
    const botId = url.searchParams.get("botId");
    const hint = groupId ? { group: groupId } : botId ? { bot: botId } : null;
    if (!hint) return unknown();
    if (!deps.visible(auth, hint)) return forbidden();
    const target = deps.target(hint);
    if (!target) return unknown();
    if (isReset) {
      const stats = await deps.engine.resetBaseline(threadId, () => target);
      return json(res, 200, stats);
    }
    return json(res, 200, deps.engine.emptySnapshot(threadId, target));
  };
}
