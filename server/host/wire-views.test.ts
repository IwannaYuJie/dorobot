import { expect, it, vi } from "vitest";
import type { BotRecord, TaskRecord } from "../store.ts";
import { createWireViews } from "./wire-views.ts";
import { statusRoutes } from "../boot/status-routes.ts";
import { createStatusRoutes, type StatusRouteDeps } from "../routes/status.ts";
import { dispatchRoutes, PASS, type RouteContext } from "../routes/table.ts";

const model = { instanceId: "engine", model: "local" };
const task: TaskRecord = {
  threadId: "t", title: "Task", createdAt: 1, resumeCursors: { hidden: "id" }, askedAt: 2,
  lastInstanceId: "hidden", snoozedUntil: 0, handedMessages: {}, contextFloor: 1,
};
const bot = {
  id: "b", threadId: "t", name: "Bot", modelSelection: model, approvalMode: "full", autoApprove: true,
  approvalGrant: { phase: "prepared", requestId: "secret", mode: "full" }, resumeCursors: {}, tasks: [task],
  box: "off", boxHome: "hidden", assignedSkills: ["hidden"], mainThreadChoice: "hidden",
  browserDenyHosts: ["hidden"], lastProfileRequestId: "hidden", packageBase: {},
} as unknown as BotRecord;

function views(silent = false) {
  return createWireViews({
    threadsAwaitingTeammates: () => new Set(["t"]),
    isSilentProactiveThread: () => silent, isSilentProactiveWaiting: () => false,
    ownTurn: (id) => id === "t", inbox: (id) => id === "t" ? { inbox: true, openAsks: 2 } : {},
    cacheKeepWarmStatus: (id) => id === "t" ? { state: "warm" } : undefined, askedBy: () => ({}),
    threadBusy: () => false, botMainThread: () => undefined,
  });
}

const visibleTask = {
  threadId: "t", title: "Task", createdAt: 1, modelSelection: model, followsBotModel: true,
  waitingForTeammates: true, private: true, inbox: true, openAsks: 2, cacheKeepWarm: { state: "warm" }, snoozedUntil: 0,
};

it("projects every visible field and withholds pending approval outside the desktop reply", () => {
  const expected = { id: "b", threadId: "t", name: "Bot", modelSelection: model, mainThreadId: undefined,
    avatarUrl: null, tasks: [visibleTask] };
  expect(views().wireBot(bot)).toStrictEqual({ ...expected, approvalMode: "ask", autoApprove: false, waitingForTeammates: true });
  expect(views().wireTrustedApprovalBot(bot)).toStrictEqual({ ...expected, approvalMode: "full", autoApprove: true });
  const silent = views(true).wireBot(bot);
  expect(silent).toMatchObject({ busy: false, activity: "idle", waitingForTeammates: false });
  expect(silent.tasks).toStrictEqual([{ ...visibleTask, busy: false, activity: "idle", waitingForTeammates: false }]);
});

it("drops expired grants and snoozes on read, including threads without a current owner", () => {
  const temporaryToolGrant = { grantId: "g", issuerBotId: "b", issuerThreadId: "t", rootId: "r", assignmentId: "a",
    allow: ["read"], targets: ["local"], issuedAt: 1, expiresAt: Date.now() + 60_000, policyFingerprint: "private" };
  const read = views().wireTask;
  expect(read({ ...task, temporaryToolGrant }, model)).toStrictEqual({ ...visibleTask,
    toolGrant: { allow: ["read"], targets: ["local"], expiresAt: temporaryToolGrant.expiresAt } });
  temporaryToolGrant.expiresAt = 2;
  expect(read({ ...task, threadId: "missing", snoozedUntil: 1, temporaryToolGrant }, model)).toStrictEqual({
    title: "Task", threadId: "missing", createdAt: 1, modelSelection: model, followsBotModel: true, waitingForTeammates: false,
  });
});

it.each([true, false])("matches existing status visibility and headers, full access %s", async (full) => {
  const reads = { staticDir: "/ui", sharedWorkspaceFullAccessEnabled: () => full, threadShown: () => () => full };
  const original = createStatusRoutes({ ...reads, boxOn: () => full } as unknown as StatusRouteDeps);
  const wired = statusRoutes({ ...reads, botBox: { enabled: () => full } } as unknown as Parameters<typeof statusRoutes>[0]);
  async function response(route: typeof original) {
    const json = vi.fn();
    const setHeader = vi.fn();
    const ctx = { method: "GET", path: "/api/health", res: { setHeader }, json } as unknown as RouteContext;
    expect(await dispatchRoutes([route], ctx)).toBe(true);
    expect(json).toHaveBeenCalledWith(ctx.res, 200, expect.objectContaining({ box: full ? "on" : "off" }));
    expect(await route({ ...ctx, path: "/missing" })).toBe(PASS);
    return [json.mock.calls.map(call => call.slice(1)), setHeader.mock.calls];
  }
  expect(await response(wired)).toStrictEqual(await response(original));
  const next = vi.fn(async (): Promise<typeof PASS> => PASS);
  expect(await dispatchRoutes([wired, next], { method: "GET", path: "/missing", res: { headersSent: true } } as RouteContext)).toBe(true);
  expect(next).not.toHaveBeenCalled();
});
