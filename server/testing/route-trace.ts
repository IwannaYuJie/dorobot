import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites } from "node:util";

import { verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { freePortBlock } from "./ports.ts";

const requests: Record<string, [string, string, boolean?]> = {
  static: ["GET", "/", true],
  environment: ["GET", "/.well-known/openmausbot/environment", true],
  identity: ["GET", "/api/quick-phrases", true],
  busy: ["GET", "/api/internal/busy-bots"],
  prepend: ["GET", "/api/move/freeze"],
  phrases: ["GET", "/api/quick-phrases"],
  localQuota: ["GET", "/api/codex/quota?instanceId=claude"],
  codex: ["GET", "/api/codex/quota?instanceId=fixture"],
  stats: ["GET", "/api/threads/<thread>/stats"],
  internal: ["POST", "/api/internal/coordinate-bots"],
  missing: ["GET", "/api/route-trace-missing"],
  events: ["GET", "/api/events"],
};

type Hit = { method: string; path: string; origin?: string; stages: string[]; handler: string };
type Trace = Record<string, Hit & { status: number; headers: Record<string, string>; body: unknown }>;

function observeResponses() {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8").split("\n");
  const streamSource = readFileSync(new URL("../host/stream-session.ts", import.meta.url), "utf8").split("\n");
  const hits = new Map<string, Hit>();
  const stages = new WeakMap<ServerResponse, string[]>();
  const sites: string[] = [];
  subscribe("http.server.request.start", message => {
    const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
    const name = request.headers["x-fixture-request"];
    if (typeof name !== "string") return;
    const visited: string[] = [];
    stages.set(response, visited);
    response.writeHead = new Proxy(response.writeHead, {
      apply(writeHead, receiver, args) {
        const frames = getCallSites();
        const site = frames.find(frame => /\/server\/(routes\/[^/]+|static-files|index)\.ts$/.test(frame.scriptName));
        assert.ok(site);
        const file = site.scriptName.split("/server/").at(-1)!;
        let handler = file;
        if (file === "index.ts") {
          const line = source[site.lineNumber - 1];
          // The route stays in index.ts, while the stream session now writes the SSE headers.
          const writer = frames[frames.indexOf(site) - 1];
          const opensStream = line.includes("streamSession.open") && writer?.scriptName.endsWith("/server/host/stream-session.ts")
            && streamSource[writer.lineNumber - 1].includes("res.writeHead") && streamSource[writer.lineNumber].includes("text/event-stream");
          if (opensStream) sites.push(name + " host/stream-session.ts:" + writer.lineNumber);
          const branch = opensStream ? "openSseHeartbeat"
            : line.includes("no route:") ? "notFound"
            : line.includes("unauthorized") && source[site.lineNumber - 2].includes("!internalCapability") ? "authorizedInternalCapability"
            : ["environmentDescriptor", "buildBusyBotsPayload", "gate.status"].find(token => line.includes(token));
          assert.ok(branch, line);
          handler += "#" + branch;
        }
        sites.push(name + " " + file + ":" + site.lineNumber);
        hits.set(name, { method: request.method!, path: request.url!, stages: [...visited], handler });
        return Reflect.apply(writeHead, receiver, args);
      },
    });
  });
  return { hits, sites, stages };
}

async function responseBody(response: Response) {
  const type = response.headers.get("content-type");
  if (type === "application/json") return response.json();
  if (type !== "text/event-stream") return response.text();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let frame = "";
  try {
    while (!frame.includes("\n\n")) {
      const { done, value } = await reader.read();
      assert.ok(!done, "missing initial event");
      frame += decoder.decode(value, { stream: true });
    }
    return frame.slice(0, frame.indexOf("\n\n") + 2)
      .replace(/"cursor":"[a-f0-9]{8}:\d+"/, '"cursor":"<stream>:<seq>"');
  } finally {
    await reader.cancel();
  }
}

async function sample() {
  const table = await import("../routes/table.ts");
  const { hits, sites, stages } = observeResponses();
  table.ROUTES.unshift(async ({ res }) => { stages.get(res)?.push("ordinary"); return table.PASS; });
  await import("../index.ts");
  table.ROUTES.unshift(async ({ auth, res }) => { stages.get(res)?.push(auth.kind, "prepend"); return table.PASS; });
  table.ROUTES.push(async ({ res }) => { stages.get(res)?.push("fallthrough"); return table.PASS; });

  const base = "http://127.0.0.1:" + process.env.OMB_PORT;
  const listing = await fetch(base + "/api/bots", { signal: AbortSignal.timeout(5_000) });
  const { bots: [starter] } = await listing.json() as { bots: { id: string; threadId: string }[] };
  assert.ok(starter.threadId);
  const trace: Trace = {};
  for (const [name, [method, path, otherOrigin]] of Object.entries(requests)) {
    const response = await fetch(base + path.replace("<thread>", starter.threadId), {
      method, headers: { "x-fixture-request": name, origin: otherOrigin ? "https://fixture.invalid" : base },
      signal: AbortSignal.timeout(5_000), redirect: "manual",
    });
    const body = await responseBody(response);
    const hit = hits.get(name);
    assert.ok(hit, name);
    const keys = ["content-type", "cache-control", "x-frame-options", "content-security-policy",
      "referrer-policy", "x-accel-buffering", "location"];
    if (name === "events") keys.push("connection");
    const headers = Object.fromEntries(keys.filter(k => response.headers.has(k)).map(k => [k, response.headers.get(k)!]));
    trace[name] = { ...hit, ...(otherOrigin ? { origin: "https://fixture.invalid" } : {}), status: response.status, headers, body };
  }
  const normalized = JSON.stringify(trace, (key, value) => key === "updatedAt" && typeof value === "number" ? "<time>" : value)
    .replaceAll(starter.threadId, "<thread>").replaceAll(starter.id, "<bot>");
  return { trace: JSON.parse(normalized) as Trace, sites };
}

if (process.argv[2] === "--route-fixture" && process.send) process.send(await sample());

export async function collectRouteTrace(): Promise<Trace> {
  const range = process.env.OMB_TEST_PORTS?.split("-").map(Number);
  const port = range ? await freePortBlock([0, 1], range[0], range[1] - range[0]) : await freePortBlock([0, 1]);
  const home = mkdtempSync(join(tmpdir(), "omb-routes-"));
  try {
    const env = verificationServerEnvironment({}, home, port);
    env.OMB_STATIC_DIR = join(home, "static");
    env.OMB_ENVIRONMENT_LABEL = "Route fixture";
    mkdirSync(env.OMB_STATIC_DIR);
    mkdirSync(join(home, "tmp"));
    writeFileSync(join(env.OMB_STATIC_DIR, "index.html"), "<title>Route fixture</title>");
    writeFileSync(join(home, "environment-id"), "12345678-1234-4234-8234-123456789abc");
    writeFileSync(join(home, "config.json"), JSON.stringify({ language: "en", instances: {
      claude: { driver: "claudeAgent", config: { cli: join(import.meta.dirname, "fake-claude-cli.ts") } },
    } }));
    const child = fork(fileURLToPath(import.meta.url), ["--route-fixture"], {
      env, execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 40_000,
    });
    try {
      return await new Promise<Trace>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => reject(new Error("Route fixture exited: " + (signal ?? code))));
        child.once("message", result => {
          const { trace, sites } = result as Awaited<ReturnType<typeof sample>>;
          console.info("Route fixture", child.pid, port, sites.join(", "));
          resolve(trace);
        });
      });
    } finally {
      await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    }
  } finally {
    await removeTempDir(home);
  }
}
