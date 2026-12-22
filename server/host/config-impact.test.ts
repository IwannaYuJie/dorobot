import { expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { configurationBusy } from "./config-impact.ts";

it("局部配置只检查受影响的专员与部门，全局操作和非主人仍检查全部", () => {
  const auth: RequestAuth = { kind: "session", via: "bearer", scopes: ["admin"], session: {
    id: "fixture", label: "fixture", tokenHash: "", scopes: ["admin"], createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 10000,
  } };
  const bots = [{ id: "busy", busy: true, section: "render" }, { id: "idle", section: "read" }];
  expect(configurationBusy(bots, auth, { botId: "idle" })).toBe(false);
  expect(configurationBusy(bots, auth, { botId: "idle" }, id => id === "idle")).toBe(true);
  expect(configurationBusy(bots, auth, { sections: ["render"] })).toBe(true);
  expect(configurationBusy(bots, auth, { global: true })).toBe(true);
  expect(configurationBusy(bots, { kind: "loopback", scopes: ["admin"] }, { botId: "idle" })).toBe(true);
  expect(configurationBusy(bots, { kind: "loopback", scopes: ["admin"] }, { botId: "busy" })).toBe(true);
  expect(configurationBusy(bots, { kind: "loopback", trust: "service", scopes: ["client"] }, { botId: "idle" })).toBe(true);
});
