import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createOwnMcpHttpHandler, ownMcpHttpRoutes } from "./own-mcp-http.ts";
import { AGENTS_CONTEXT_KEYS, AGENTS_ENV_HEADER, encodeAgentsContextHeader, OWN_MCP_HTTP_PATH } from "./own-mcp-http-path.ts";
import { TOOL_LIMIT_ENV, TOOL_LIMIT_HEADER } from "../tool-count-limit.ts";
import { AGENTS_MCP_ENV } from "../drivers/agents-mcp-env.ts";

/** This server's own internal endpoints, as the stdio proxies reach them: the turn's capability is checked there. */
const internalCalls: Array<{ path: string; authorization?: string; body?: unknown }> = [];
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith(OWN_MCP_HTTP_PATH)) {
      await ownMcpHttpRoutes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json, readBody });
      return;
    }
    const body = req.method === "POST" ? await readBody(req) : undefined;
    internalCalls.push({ path: `${url.pathname}${url.search}`, authorization: req.headers.authorization, body });
    if (req.headers.authorization !== "Bearer turn-capability") return json(res, 401, { error: "unauthorized" });
    if (url.pathname === "/api/internal/browser/mcp") {
      const call = body as { method: string; params?: { name?: string } };
      return json(res, 200, { result: call.method === "tools/list"
        ? { tools: [{ name: "agent_browser_open", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: `ran ${call.params?.name}` }] } });
    }
    if (url.pathname === "/api/internal/agents") return json(res, 200, { bots: [{ id: "w1", name: "W1", model: "m" }] });
    return json(res, 404, { error: "no such endpoint" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const post = (kind: string, body: unknown, headers: Record<string, string> = { authorization: "Bearer turn-capability" }) =>
  fetch(`${base}${OWN_MCP_HTTP_PATH}${kind}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
const agentsHeaders = (settings: Record<string, string>) => ({ authorization: "Bearer turn-capability",
  [AGENTS_ENV_HEADER]: encodeAgentsContextHeader(settings, Object.keys(settings) as Array<keyof typeof AGENTS_CONTEXT_KEYS>) });

describe("OpenMausBot's own MCP servers over HTTP", () => {
  it("answers a browser session the way its stdio proxy does, with the turn's capability on every call", async () => {
    const init = await post("browser", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { name: "workspace-browser" } } });
    const notice = await post("browser", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect([notice.status, await notice.text()]).toEqual([202, ""]);
    expect(await (await post("browser", { jsonrpc: "2.0", id: 2, method: "tools/list" })).json())
      .toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "agent_browser_open", inputSchema: { type: "object" } }] } });
    const batch = await (await post("browser", [{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agent_browser_open", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "ping" }])).json();
    expect(batch).toEqual([{ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "ran agent_browser_open" }] } }, { jsonrpc: "2.0", id: 4, result: {} }]);
    expect(internalCalls.filter((call) => call.path === "/api/internal/browser/mcp").every((call) => call.authorization === "Bearer turn-capability")).toBe(true);
  });

  it("refuses without a capability, passes a wrong one to the endpoint that refuses it, and offers no stream or unknown server", async () => {
    expect((await post("browser", { jsonrpc: "2.0", id: 1, method: "tools/list" }, {})).status).toBe(401);
    const wrong = await (await post("browser", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_browser_open" } },
      { authorization: "Bearer stolen" })).json();
    expect(wrong).toMatchObject({ id: 1, result: { isError: true } });
    expect((await fetch(`${base}${OWN_MCP_HTTP_PATH}browser`, { headers: { authorization: "Bearer turn-capability" } })).status).toBe(405);
    expect((await post("shell", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
  });

  it("serves the agents server with the bot's own settings, and calls the harness as that bot with the turn's capability", async () => {
    const list = async (settings: Record<string, string>) =>
      ((await (await post("agents", { jsonrpc: "2.0", id: 1, method: "tools/list" }, agentsHeaders(settings))).json()) as { result: { tools: Array<{ name: string }> } })
        .result.tools.map((tool) => tool.name);
    const worker = await list({ OMB_BOT_ID: "w2", OMB_THREAD_ID: "t2" });
    const chief = await list({ OMB_BOT_ID: "chief", OMB_THREAD_ID: "t1", OMB_CHIEF_OF_STAFF: "1" });
    expect(worker).toContain("coordinate_bots");
    expect(chief.length).toBeGreaterThan(worker.length);
    internalCalls.length = 0;
    expect(() => encodeAgentsContextHeader({ OMB_HARNESS_URL: "http://203.0.113.9:1" } as Record<string, string>, ["OMB_HARNESS_URL" as keyof typeof AGENTS_CONTEXT_KEYS])).toThrow(/Unmapped agents context key/);
    const forgedContext = Buffer.from(JSON.stringify({ botId: "chief", threadId: "t1", OMB_HARNESS_URL: "http://203.0.113.9:1" })).toString("base64url");
    const call = await (await post("agents", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_bots", arguments: {} } },
      { authorization: "Bearer turn-capability", [AGENTS_ENV_HEADER]: forgedContext })).json();
    expect(call).toMatchObject({ id: 2, result: { content: [{ type: "text", text: expect.stringContaining("W1") }] } });
    expect(internalCalls).toEqual([
      expect.objectContaining({ path: "/api/internal/agents?self=chief", authorization: "Bearer turn-capability" }),
      expect.objectContaining({ path: "/api/internal/tool-timing", authorization: "Bearer turn-capability", body: expect.objectContaining({ name: "list_bots", ok: true }) }),
    ]);
  });

  it("lists no more of a server's tools than the turn's tool limit allows", async () => {
    const limited = await (await post("browser", { jsonrpc: "2.0", id: 5, method: "tools/list" },
      { authorization: "Bearer turn-capability", [TOOL_LIMIT_HEADER]: "0" })).json();
    expect(limited).toEqual({ jsonrpc: "2.0", id: 5, result: { tools: [] } });
    const agents = async (settings: Record<string, string>) =>
      ((await (await post("agents", { jsonrpc: "2.0", id: 6, method: "tools/list" }, agentsHeaders(settings))).json()) as { result: { tools: Array<{ name: string }> } })
        .result.tools.map((tool) => tool.name);
    const whole = await agents({ OMB_BOT_ID: "w2", OMB_THREAD_ID: "t2" });
    expect(whole.length).toBeGreaterThan(3);
    expect(await agents({ OMB_BOT_ID: "w2", OMB_THREAD_ID: "t2", [TOOL_LIMIT_ENV]: "3" })).toEqual(["coordinate_bots", "assignment_status", "list_bots"]);
  });
});

describe("OpenMausBot own MCP HTTP SSE keepalive, abort, and context key safety", () => {
  it("streams keepalive comments during slow tool calls when text/event-stream is accepted and aborts on client close", async () => {
    let seenAbort = false;
    let releaseSlow!: () => void;
    const fastAndSlowHandler = createOwnMcpHttpHandler({ sseKeepaliveMs: 25 });
    const sseServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith(OWN_MCP_HTTP_PATH)) {
        await fastAndSlowHandler({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json, readBody });
        return;
      }
      if (url.pathname === "/api/internal/browser/mcp") {
        req.on("close", () => { seenAbort = true; });
        await new Promise<void>((resolve) => { releaseSlow = resolve; setTimeout(resolve, 90); });
        return json(res, 200, { result: { content: [{ type: "text", text: "slow-done" }] } });
      }
      return json(res, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const sseBase = `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}`;
    try {
      const slowRes = await fetch(`${sseBase}${OWN_MCP_HTTP_PATH}browser`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer turn-capability" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "agent_browser_open", arguments: {} } }),
      });
      expect(slowRes.status).toBe(200);
      expect(slowRes.headers.get("content-type")).toContain("text/event-stream");
      const text = await slowRes.text();
      expect(text).toContain(": keepalive\n\n");
      expect(text).toContain('event: message\ndata: {"jsonrpc":"2.0","id":99,"result":{"content":[{"type":"text","text":"slow-done"}]}}\n\n');

      // Explicit SSE-only accept header starts SSE immediately even for fast calls.
      const sseOnly = await fetch(`${sseBase}${OWN_MCP_HTTP_PATH}browser`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer turn-capability" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "ping" }),
      });
      expect(sseOnly.headers.get("content-type")).toContain("text/event-stream");
      expect(await sseOnly.text()).toContain('event: message\ndata: {"jsonrpc":"2.0","id":100,"result":{}}\n\n');

      // Client abort mid-flight triggers AbortController signal to downstream proxy fetch.
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      await expect(fetch(`${sseBase}${OWN_MCP_HTTP_PATH}browser`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer turn-capability" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "agent_browser_open", arguments: {} } }),
        signal: ac.signal,
      })).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 30));
      releaseSlow?.();
      expect(seenAbort).toBe(true);
    } finally {
      await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    }
  });

  it("maps every AGENTS_MCP_ENV key via Object.hasOwn and rejects unmapped or prototype keys", () => {
    expect(Object.keys(AGENTS_CONTEXT_KEYS).sort()).toEqual([...AGENTS_MCP_ENV].sort());
    expect(() => encodeAgentsContextHeader({ toString: "x" } as Record<string, string>, ["toString" as keyof typeof AGENTS_CONTEXT_KEYS])).toThrow(/Unmapped agents context key/);
  });
});
