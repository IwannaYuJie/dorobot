import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { EVENTS_DIR } from "../config.ts";
import { createStatusRoutes, type StatusRouteDeps } from "./status.ts";
import type { RouteContext } from "./table.ts";

it("checks visibility in activity order and stops when the newest visible thread fills the page", async () => {
  const tasks = [
    { threadId: "old", createdAt: 1 },
    { threadId: "hidden", createdAt: 4 },
    { threadId: "recent", createdAt: 2, updatedAt: 3 },
  ];
  const shown = vi.fn((id: string) => id !== "hidden");
  const route = createStatusRoutes({
    store: { bot: () => ({ id: "b", threadId: "old" }), tasks: () => tasks },
    threadShown: () => shown,
  } as unknown as StatusRouteDeps);
  mkdirSync(EVENTS_DIR, { recursive: true });
  writeFileSync(join(EVENTS_DIR, "recent.ndjson"), JSON.stringify({
    provider: "test", threadId: "recent", eventId: "one", createdAt: "3", type: "item.started", itemType: "tool", title: "Read",
  }));
  const url = new URL("http://fixture/api/bots/b/activity?limit=1");
  const json = vi.fn();
  await route({ method: "GET", path: url.pathname, url, json } as unknown as RouteContext);
  expect(shown.mock.calls).toEqual([["hidden"], ["recent"]]);
  expect(json.mock.calls[0]![2].rows).toMatchObject([{ threadId: "recent", tool: "Read" }]);
  expect(tasks[0]!.threadId).toBe("old");
});

it("reads newer main chat activity before an older task can fill the page", async () => {
  const shown = vi.fn(() => true);
  const route = createStatusRoutes({
    store: { bot: () => ({ id: "b", threadId: "main" }), tasks: () => [{ threadId: "task", createdAt: 1 }] },
    threadShown: () => shown,
  } as unknown as StatusRouteDeps);
  mkdirSync(EVENTS_DIR, { recursive: true });
  for (const [threadId, createdAt] of [["task", "1"], ["main", "2"]]) {
    writeFileSync(join(EVENTS_DIR, `${threadId}.ndjson`), JSON.stringify({
      provider: "test", threadId, eventId: threadId, createdAt, type: "item.started", itemType: "tool", title: "Read",
    }));
  }
  const url = new URL("http://fixture/api/bots/b/activity?limit=1");
  const json = vi.fn();
  await route({ method: "GET", path: url.pathname, url, json } as unknown as RouteContext);
  expect(json.mock.calls[0]![2].rows).toMatchObject([{ threadId: "main", tool: "Read" }]);
  expect(shown.mock.calls).toEqual([["main"]]);
});
