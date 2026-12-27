import { expect, it, vi } from "vitest";
import { createBotDefaultsRoutes } from "./bot-defaults.ts";
import { createCalendarCallRoutes } from "./calendar-calls.ts";
import { internalCapabilityKind } from "./internal-capability-kind.ts";
import { createInternalToolResultRoutes } from "./internal-tool-results.ts";
import { isSessionStatsRequest } from "./session-stats.ts";
import { PASS, type RouteContext } from "./table.ts";
import { createTeamMapRoutes } from "./team-map.ts";
import { ToolResults } from "../tool-results.ts";
import { VisibleSet } from "../bot-visibility.ts";

function context(path: string, method = "GET", body?: unknown) {
  const reply = vi.fn();
  const ctx = { method, path, url: new URL(path, "http://fixture"), json: reply, res: {}, readBody: vi.fn(async () => body) };
  return { ctx: ctx as unknown as RouteContext, reply };
}

it("reads current defaults on each matching request only", async () => {
  const defaults = vi.fn(() => undefined);
  const route = createBotDefaultsRoutes({ defaults, defaultSelection: async () => ({ instanceId: "test", model: "test" }), names: () => [] });
  const miss = context("/elsewhere", "POST");
  expect(await route(miss.ctx)).toBe(PASS);
  expect(miss.ctx.readBody).not.toHaveBeenCalled();
  expect(defaults).not.toHaveBeenCalled();
  const { ctx, reply } = context("/api/bot-defaults");
  await route(ctx);
  await route(ctx);
  expect(defaults).toHaveBeenCalledTimes(2);
  expect(reply).toHaveBeenCalledWith(ctx.res, 200, expect.objectContaining({ defaults: expect.any(Object) }));
});

it("checks a scheduled call exists before reading a patch or opening a room", async () => {
  const room = vi.fn();
  const route = createCalendarCallRoutes({ calls: { get: () => null, list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
    conflict: () => null, room });
  for (const [path, method] of [["/api/calendar-calls/a", "PATCH"], ["/api/calendar-calls/a/room", "POST"]]) {
    const { ctx, reply } = context(path, method);
    await route(ctx);
    expect(ctx.readBody).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(ctx.res, 404, { error: "no such scheduled call" });
  }
  expect(room).not.toHaveBeenCalled();
});

it("keeps the internal reader behind the exact method and path", async () => {
  const read = vi.fn(async () => ({ text: "saved", truncated: 1 }));
  const route = createInternalToolResultRoutes(new ToolResults(), { botId: "b", threadId: "t" }, read);
  expect(await route(context("/api/internal/tool-result", "DELETE").ctx)).toBe(PASS);
  expect(read).not.toHaveBeenCalled();
  const { ctx, reply } = context("/api/internal/tool-result", "POST");
  await route(ctx);
  expect(read).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledWith(ctx.res, 400, expect.objectContaining({ error: expect.any(String) }));
});

it("resolves the viewer again for the next team map", async () => {
  const visible = vi.fn(() => new VisibleSet([], [], { kind: "all" }));
  const route = createTeamMapRoutes({ store: { bots: [], groups: [] }, visible, lastRowAt: vi.fn(), coordinator: { liveEdges: () => [] } });
  const { ctx, reply } = context("/api/team-map");
  await route(ctx);
  await route(ctx);
  expect(visible).toHaveBeenCalledTimes(2);
  expect(reply).toHaveBeenCalledWith(ctx.res, 200, { collaborations: [], running: [], queued: [] });
});

it("recognizes only the matching stats verb and path", () => {
  const path = "/api/threads/t-1/stats";
  expect(isSessionStatsRequest("GET", path)).toBe(true);
  expect(isSessionStatsRequest("POST", path)).toBe(false);
  expect(isSessionStatsRequest("POST", path + "/reset")).toBe(true);
  expect(isSessionStatsRequest("GET", path + "/reset")).toBe(false);
});

it.each([
  ["hook", "hooks"], ["browser/mcp", "browser"], ["data/mcp", "data"], ["email/mcp", "email"],
  ["device/mcp", "device"], ["temporary-tools/notes", "temporary"], ["lent/mcp/one", "lent"],
  ["phone/claim", "phone"], ["connectors/jobs", "connectors"], ["computer-control", "computer"],
  ["hook/extra", "agents"], ["tool-result", "agents"],
])("classifies %s before dispatch", (suffix, expected) => {
  expect(internalCapabilityKind("/api/internal/" + suffix)).toBe(expected);
});
