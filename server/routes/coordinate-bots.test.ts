import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import type { CoordinateBotsCall } from "../coordinator.ts";
import { coordinateMessageMax } from "../too-long.ts";
import { createCoordinateBotsRoutes } from "./coordinate-bots.ts";
import { PASS } from "./table.ts";

const path = "/api/internal/coordinate-bots";
const request = { botIds: ["worker"], message: "Check the report" };
const grant = { allow: ["native:read"], ttl_minutes: 10 };
const file = { kind: "file" as const, name: "report.txt", path: "stored/report.txt", mime: "text/plain", bytes: 42 };

function fixture(body: unknown) {
  const coordinateBots = vi.fn(async (_call: CoordinateBotsCall) => ({ status: 202, body: { queued: true } }));
  const ctx = {
    method: "POST", path, res: {} as ServerResponse, json: vi.fn(),
    readInternalBody: vi.fn(async () => body), senderId: "lead", saveOne: vi.fn(),
    coordinateBots, settled: vi.fn(),
  };
  const route = createCoordinateBotsRoutes({
    handoffFiles: { coordinate: ({ paths, send }) => send(paths?.[0] === file.name ? [file] : undefined) },
  });
  return { ctx, route };
}

it.each([["GET", path], ["POST", path + "/other"]])("passes through %s %s without reading the body", async (method, path) => {
  const { ctx, route } = fixture(request);
  expect(await route({ ...ctx, method, path })).toBe(PASS);
  expect(ctx.readInternalBody).not.toHaveBeenCalled();
});

it("rejects duplicate recipients before dispatch", async () => {
  const { ctx, route } = fixture({ ...request, botIds: ["worker", "worker"] });
  await route(ctx);
  expect(ctx.json).toHaveBeenCalledWith(ctx.res, 400, {
    error: expect.stringContaining(`Provide 1-4 distinct botIds and a message of 1-${coordinateMessageMax} characters`),
  });
  expect(ctx.coordinateBots).not.toHaveBeenCalled();
  expect(ctx.settled).not.toHaveBeenCalled();
});

it("forwards a new assignment with its grant, folder choice, completion criteria and saved files", async () => {
  const { ctx, route } = fixture({
    ...request, thread: "new", temporary_tool_grant: grant, inMyFolder: false, done_when: "Reviewed", files: [file.name],
  });
  await route(ctx);
  expect(ctx.coordinateBots).toHaveBeenCalledWith(expect.objectContaining({
    ...request, thread: "new", oneShot: true, temporary_tool_grant: grant, inMyFolder: false, doneWhen: "Reviewed", files: [file],
  }));
  expect(ctx.settled).toHaveBeenCalledWith(request.botIds, 202);
  expect(ctx.json).toHaveBeenCalledWith(ctx.res, 202, { queued: true });
});

it.each([false, true])("continues an existing thread without oneShot (rework=%s)", async (rework) => {
  const { ctx, route } = fixture({ ...request, thread: "existing", ...(rework ? { rework, temporary_tool_grant: grant } : {}) });
  await route(ctx);
  const [call] = ctx.coordinateBots.mock.calls[0];
  expect(call).toMatchObject({ ...request, thread: "existing", rework });
  expect(call.temporary_tool_grant).toEqual(rework ? grant : undefined);
  expect(call).not.toHaveProperty("oneShot");
});
