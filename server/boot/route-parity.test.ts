import { mkdtempSync, readFileSync } from "node:fs";
import { type IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { json } from "../harness/http.ts";
import { createCodexQuotaRoutes } from "../routes/codex-quota.ts";
import { createQuickPhraseRoutes } from "../routes/quick-phrases.ts";
import { createSessionStatsRoutes } from "../routes/session-stats.ts";
import { dispatchRoutes, PASS, type RouteHandler } from "../routes/table.ts";
import { SessionStatsEngine } from "../session-stats.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPhraseRouteDeps } from "./phrase-routes.ts";
import { createStatsRouteDeps } from "./stats-routes.ts";

const now = Date.parse("2026-12-30T00:00:00Z");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "route-parity-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

function client(routes: RouteHandler[]) {
  return async (method: string, path: string, status: number, body?: unknown) => {
    const req = { method } as IncomingMessage;
    const res = new ServerResponse(req);
    const url = new URL(path, "http://127.0.0.1");
    const replies: unknown[] = [];
    const tail: RouteHandler = async () => { throw new Error("unexpected fallthrough: " + path); };
    const handled = await dispatchRoutes([...routes, tail], {
      req, res, method, url, path: url.pathname, auth: { kind: "loopback", scopes: ["admin", "client"] },
      readBody: async () => body,
      json(response, code, payload) {
        replies.push(payload);
        json(response, code, payload);
      },
    });
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(status);
    expect(res.writableEnded).toBe(true);
    expect(replies).toHaveLength(1);
    return { status, cache: res.getHeader("cache-control"), body: JSON.parse(JSON.stringify(replies[0])) };
  };
}

it("keeps both runs of registrations adjacent in the actual entry point", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const calls = [...source.matchAll(/ROUTES\.(?:push|unshift)\((\w+)/g)].map(m => m[1]);
  for (const run of [
    ["createStickerRoutes", "createQuickPhraseRoutes", "createMessageMutationRoutes"],
    ["createComputerRoutes", "createCodexQuotaRoutes",
      "createSessionStatsRoutes", "createSelfUpdateRoutes"],
  ]) {
    const start = calls.indexOf(run[0]);
    expect(calls.slice(start, start + run.length)).toEqual(run);
    for (const name of run) expect(calls.filter(call => call === name)).toHaveLength(1);
  }
});

it("matches the original phrase responses and emits just one update per successful write", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  async function exercise(boot: boolean) {
    const dataDir = tempDir();
    const broadcast = vi.fn();
    const deps = boot ? createPhraseRouteDeps(dataDir, broadcast) : { dataDir, broadcast };
    expect(deps).toStrictEqual({ dataDir, broadcast });
    const call = client([createQuickPhraseRoutes(deps)]);
    const results: unknown[] = [];
    const base = "/api/quick-phrases";
    async function request(method: string, suffix: string, status: number, body?: unknown) {
      broadcast.mockClear();
      const reply = await call(method, base + suffix, status, body);
      const writes = method !== "GET" && status < 300;
      expect(broadcast.mock.calls).toEqual(writes ? [[{ kind: "quick_phrases.updated", at: now }]] : []);
      results.push(reply);
      return reply.body;
    }
    const a = (await request("POST", "", 201, { content: "one" })).phrase.id;
    const b = (await request("POST", "", 201, { content: "two" })).phrase.id;
    expect(a).not.toBe(b);
    await request("PUT", "/reorder", 200, { ids: [b, a] });
    await request("PATCH", "/" + a, 200, { content: "edited" });
    await request("DELETE", "/" + b, 200);
    await request("DELETE", "/" + b, 404);
    expect((await request("GET", "", 200)).phrases).toMatchObject([{ id: a, content: "edited" }]);
    // Only the generated UUIDs differ across the two isolated stores.
    return JSON.stringify(results).replaceAll(a, "<a>").replaceAll(b, "<b>");
  }
  expect(await exercise(true)).toBe(await exercise(false));
});

function statsRoutes(boot: boolean, quotaRefusal: string | null = null) {
  const host: Parameters<typeof createStatsRouteDeps>[0] = {
    desktopManaged: false,
    configs: () => ({ local: { driver: "codex" } }),
    snapshot: () => ({ state: "available", billing: "metered" }),
    ownerAdminRefusal: () => quotaRefusal,
    sessionStats: new SessionStatsEngine({ dataDir: tempDir(), now: () => now }),
    threadOwner: id => id.startsWith("room") ? { group: id } : { bot: id },
    sessionStatsTarget: owner => "bot" in owner
      ? { botId: owner.bot, groupId: null } : { botId: null, groupId: owner.group },
    sessionStatsRefusal: (_, id) => id === "denied" ? "denied" : null,
    viewerFor: () => ({ kind: "member" }),
    visibleTo: viewer => ({
      bot: id => viewer.kind === "member" && (id === "bot" || id === "denied"),
      group: id => viewer.kind === "member" && id === "room",
    }),
  };
  if (boot) {
    const deps = createStatsRouteDeps(host);
    return [createCodexQuotaRoutes(deps.codex),
      createSessionStatsRoutes(deps.session)];
  }
  return [
    createCodexQuotaRoutes({
      desktopManaged: host.desktopManaged, configs: host.configs,
      snapshot: host.snapshot, refusal: host.ownerAdminRefusal,
    }),
    createSessionStatsRoutes({
      engine: host.sessionStats, owner: host.threadOwner, target: host.sessionStatsTarget, refusal: host.sessionStatsRefusal,
      visible(auth, owner) {
        const visible = host.visibleTo(host.viewerFor(auth));
        return "bot" in owner ? visible.bot(owner.bot) : visible.group(owner.group);
      },
    }),
  ];
}

it("matches both quota responses without loading a remote account", async () => {
  const current = client(statsRoutes(true)), original = client(statsRoutes(false));
  const denied = client(statsRoutes(true, "owner only")), oldDenied = client(statsRoutes(false, "owner only"));
  for (const [path, status] of [
    ["/api/codex/quota?instanceId=local", 200],
  ] as const) {
    expect(await current("GET", path, status)).toStrictEqual(await original("GET", path, status));
    expect(await denied("GET", path, 403)).toStrictEqual(await oldDenied("GET", path, 403));
  }
});

it.each(["bot", "room", "hidden", "room-hidden", "denied"])("matches stats visibility and reset for %s", async id => {
  const current = client(statsRoutes(true)), original = client(statsRoutes(false));
  const path = "/api/threads/" + id + "/stats";
  const status = id === "bot" || id === "room" ? 200 : 403;
  for (const [method, url, resetAt] of [["GET", path, null], ["POST", path + "/reset", now], ["GET", path, now]] as const) {
    const reply = await current(method, url, status);
    expect(reply).toStrictEqual(await original(method, url, status));
    if (status === 200) expect(reply.body.tokens.scope.resetAt).toBe(resetAt);
  }
});

it("passes a miss on once and stops even if the answering handler returns PASS", async () => {
  const seen: string[] = [];
  const miss: RouteHandler = async (): Promise<typeof PASS> => { seen.push("miss"); return PASS; };
  const answer: RouteHandler = async ({ res, json }): Promise<typeof PASS> => {
    seen.push("answer");
    json(res, 200, { ok: true });
    return PASS;
  };
  const phrase = createQuickPhraseRoutes(createPhraseRouteDeps(tempDir(), vi.fn()));
  const call = client([phrase, miss, ...statsRoutes(true), answer]);
  await call("GET", "/api/other", 200);
  expect(seen).toEqual(["miss", "answer"]);
});
