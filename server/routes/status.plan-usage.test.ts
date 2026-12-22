import { expect, it, vi } from "vitest";
import { createStatusRoutes, type StatusRouteDeps } from "./status.ts";
import type { RouteContext } from "./table.ts";
import { loadPlanUsage } from "../plan-usage.ts";

vi.mock("../plan-usage.ts", async original => ({
  ...await original<typeof import("../plan-usage.ts")>(),
  loadPlanUsage: vi.fn(async () => ({ providers: [], fetchedAt: new Date().toISOString() })),
}));

it("checks effective CLI sign-in before the Settings refresh reads usage", async () => {
  const route = createStatusRoutes({
    cfg: { instances: { key: { driver: "codex" }, personal: { driver: "codex" }, cpa: { driver: "codex", config: { endpoint: {} } } } },
    planStatus: (id: string) => ({
      state: "available", authenticated: true, billing: "subscription", account: { method: id === "key" ? "api-key" : "login" },
    }),
  } as unknown as StatusRouteDeps);
  const setHeader = vi.fn();
  const url = new URL("http://fixture/api/plan-usage?refresh=1");
  await route({ method: "GET", path: url.pathname, url, res: { setHeader }, json: vi.fn() } as unknown as RouteContext);
  expect(setHeader).toHaveBeenCalledWith("cache-control", "no-store");
  const [input] = vi.mocked(loadPlanUsage).mock.calls[0];
  expect(input.refresh).toBe(true);
  expect(input.accounts.filter(account => !account.noUsage).map(account => account.id)).toEqual(["personal"]);
});
