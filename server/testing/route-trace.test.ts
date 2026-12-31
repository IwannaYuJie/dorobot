import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";

import baseline from "./fixtures/doro-routes.json" with { type: "json" };
import { collectRouteTrace } from "./route-trace.ts";

let observed: Awaited<ReturnType<typeof collectRouteTrace>>;

beforeAll(async () => {
  observed = await collectRouteTrace();
  expect(Object.keys(observed)).toEqual(Object.keys(baseline));
}, 60_000);

it("keeps the two prepend registrations and the inline branches in entry order", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  let previous = -1;
  for (const marker of [
    "ROUTES.unshift(createMoveFreezeRoutes(", "ROUTES.unshift(teamMoveIn.guard)",
    "ROUTES.push(createQuickPhraseRoutes(", "ROUTES.push(createCodexQuotaRoutes(",
    "ROUTES.push(createSessionStatsRoutes(",
    "const handleRequest = async", "serveStatic(res, path,", 'path === "/.well-known/openmausbot/environment"',
    "const gate = resolveRequestAuth(", 'path === "/api/internal/busy-bots"', "if (!gate.auth)",
    "await dispatchRoutes(ROUTES,", 'if (path.startsWith("/api/internal/"))',
    'if (method === "GET" && path === "/api/events")', "no route: ${method} ${path}",
  ]) {
    const position = source.indexOf(marker, previous + 1);
    expect(position, marker).toBeGreaterThan(previous);
    previous = position;
  }
});

it.each(Object.entries(baseline))("matches the handler, stages and response for %s", (name, expected) => {
  expect(observed[name]).toStrictEqual(expected);
});
