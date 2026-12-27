import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readAccess, turnAccess } from "../host/turn-access.ts";
import { grantFixture } from "./turn-access-fixture.ts";

it("restores each subject independently and keeps external turns empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "access-fixture-"));
  const read = () => readAccess(join(dir, "turn-access.json"));
  try {
    const bot = { botId: "worker" }, job = { routineId: "worker" };
    const shared = { allow: ["shared_computer"], targets: ["lab"], directories: [{ alias: "lab", root: "/tmp/lab" }] };
    const clear = grantFixture(dir, bot, shared);
    const restore = grantFixture(dir, bot, ["native:read"]);
    const end = grantFixture(dir, job, ["mcp:agents:trigger_info"]);
    expect(read().bot_id.worker).toEqual({ allow: ["native:read"] });
    restore();
    expect(read().bot_id.worker).toEqual(shared);
    expect(read().routine_id.worker).toEqual({ allow: ["mcp:agents:trigger_info"] });
    expect(turnAccess(read(), { ...bot, ...job, chief: false, main: true, ownerRequest: false, external: true }))
      .toMatchObject({ root: false, allow: [], targets: [], directories: [] });
    expect(() => grantFixture(dir, bot, ["shared_computer"])).toThrow("Missing targets");
    expect(read().bot_id.worker).toEqual(shared);
    end();
    clear();
    expect(read()).toMatchObject({ bot_id: {}, routine_id: {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("rejects reserved integrations and Chief-only actions without leaving a routine entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "access-fixture-"));
  try {
    const job = { routineId: "daily" };
    const read = () => readAccess(join(dir, "turn-access.json"));
    for (const selector of ["mcp:computer:computer", "mcp:composio:search", "mcp:agents:create_bot"]) {
      expect(() => grantFixture(dir, job, [selector])).toThrow();
      expect(read().routine_id).toEqual({});
    }
    const restore = grantFixture(dir, job, { allow: ["shared_computer"], targets: ["lab"] });
    try {
      const context = { botId: "chief", chief: true, main: true, ownerRequest: true };
      expect(turnAccess(read(), context).root).toBe(true);
      expect(turnAccess(read(), { ...context, ...job })).toMatchObject({
        root: false, targets: ["lab"], scope: { allow: ["mcp:agents:list_shared_computers", "mcp:agents:shared_computer"] },
      });
    } finally { restore(); }
    expect(read().routine_id).toEqual({});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
