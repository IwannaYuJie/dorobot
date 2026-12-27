import type { CalendarCallManager, CalendarCall } from "../calendar-calls.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createCalendarCallRoutes(deps: {
  calls: Pick<CalendarCallManager, "list" | "get" | "create" | "update" | "remove">;
  conflict(body: unknown): string | null;
  room(call: CalendarCall, auth: RequestAuth): unknown;
}): RouteHandler {
  return async ({ method, path, json, res, req, auth, readBody }) => {
    if (path === "/api/calendar-calls" && method === "GET") {
      return json(res, 200, { calls: deps.calls.list() });
    }
    if (path === "/api/calendar-calls" && method === "POST") {
      try {
        const body = await readBody(req);
        const conflict = deps.conflict(body);
        if (conflict) return json(res, 400, { error: conflict });
        return json(res, 201, { call: deps.calls.create(body) });
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400 });
      }
    }
    const calendarCallRoomMatch = path.match(/^\/api\/calendar-calls\/([\w-]+)\/room$/);
    if (calendarCallRoomMatch && method === "POST") {
      const call = deps.calls.get(calendarCallRoomMatch[1]);
      if (!call) return json(res, 404, { error: "no such scheduled call" });
      if (call.botIds.length < 2) {
        return json(res, 400, { error: "single-bot events open that bot's chat directly" });
      }
      return json(res, 200, { group: deps.room(call, auth) });
    }
    const calendarCallMatch = path.match(/^\/api\/calendar-calls\/([\w-]+)$/);
    if (calendarCallMatch && method === "PATCH") {
      if (!deps.calls.get(calendarCallMatch[1])) return json(res, 404, { error: "no such scheduled call" });
      try {
        const body = await readBody(req);
        const conflict = deps.conflict(body);
        if (conflict) return json(res, 400, { error: conflict });
        return json(res, 200, { call: deps.calls.update(calendarCallMatch[1], body) });
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400 });
      }
    }
    if (calendarCallMatch && method === "DELETE") {
      return deps.calls.remove(calendarCallMatch[1])
        ? json(res, 200, { ok: true })
        : json(res, 404, { error: "no such scheduled call" });
    }
    return PASS;
  };
}
