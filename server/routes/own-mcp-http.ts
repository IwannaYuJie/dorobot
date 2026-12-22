// OpenMausBot's own MCP servers (agents, browser, computer, data, Email, phone) over MCP's Streamable HTTP transport,
// supporting JSON responses and SSE keepalive upgrade for long-running tool calls. The turn's capability rides the
// Authorization header, and the endpoints behind these answers check it, as they check the stdio proxies'.
import type { IncomingHttpHeaders } from "node:http";

import { agentsMcp } from "../drivers/agents-mcp.ts";
import { AGENTS_MCP_ENV } from "../drivers/agents-mcp-env.ts";
import type { Json } from "../drivers/agents-client.ts";
import { harnessMcpRequest, MAX_INPUT_BYTES, parseHarnessMcpKind } from "../harness-mcp-request.ts";
import { parseToolLimit, TOOL_LIMIT_HEADER } from "../tool-count-limit.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

import { AGENTS_CONTEXT_ENV_BY_KEY, AGENTS_ENV_HEADER, OWN_MCP_HTTP_PATH } from "./own-mcp-http-path.ts";

function agentsEnv(headers: IncomingHttpHeaders, token: string, harness: string): NodeJS.ProcessEnv {
  let settings: Record<string, unknown> = {};
  try {
    const raw = headers[AGENTS_ENV_HEADER];
    const parsed = typeof raw === "string" ? JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch {}
  const env: NodeJS.ProcessEnv = { OMB_HARNESS_URL: harness, OMB_COMMS_TOKEN: token };
  for (const [wireKey, value] of Object.entries(settings)) {
    if (!Object.hasOwn(AGENTS_CONTEXT_ENV_BY_KEY, wireKey)) continue;
    const envKey = AGENTS_CONTEXT_ENV_BY_KEY[wireKey];
    if (envKey && (AGENTS_MCP_ENV as readonly string[]).includes(envKey) && typeof value === "string") {
      env[envKey] = value;
    }
  }
  return env;
}

function parseAccept(acceptHeader: string | string[] | undefined): { acceptsSse: boolean; acceptsJson: boolean } {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : (acceptHeader ?? "");
  const lower = raw.toLowerCase();
  const acceptsSse = lower.includes("text/event-stream");
  const acceptsJson = lower.includes("application/json") || lower.includes("*/*") || !acceptsSse;
  return { acceptsSse, acceptsJson };
}

export function createOwnMcpHttpHandler(options: { sseKeepaliveMs?: number } = {}): RouteHandler {
  const sseKeepaliveMs = options.sseKeepaliveMs ?? 15_000;
  return async function ownMcpHttpRoutes({ req, res, path, method, json, readBody }: RouteContext): ReturnType<RouteHandler> {
    if (!path.startsWith(OWN_MCP_HTTP_PATH)) return PASS;
    const name = path.slice(OWN_MCP_HTTP_PATH.length);
    const kind = name === "agents" ? "agents" : parseHarnessMcpKind(name);
    if (!kind) return json(res, 404, { error: "no such MCP server" });
    if (method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return json(res, 401, { error: "unauthorized" });
    const body = await readBody(req, MAX_INPUT_BYTES);
    const { acceptsSse, acceptsJson } = parseAccept(req.headers.accept);
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) ac.abort();
    };
    const onReqClose = () => {
      if (!req.complete && !res.writableFinished) ac.abort();
    };
    res.on("close", onClose);
    req.on("close", onReqClose);

    const harness = `http://127.0.0.1:${req.socket.localPort}/`;
    const answer: (frame: Json) => Promise<unknown> = kind === "agents"
      ? agentsMcp(agentsEnv(req.headers, token, harness.slice(0, -1)), { signal: ac.signal })
      : (frame) => harnessMcpRequest(frame, {
        url: harness,
        token,
        kind,
        toolLimit: parseToolLimit(req.headers[TOOL_LIMIT_HEADER]),
        signal: ac.signal,
      });
    const frames: Json[] = Array.isArray(body) ? body : [body];

    let sseStarted = false;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let sseUpgradeTimer: ReturnType<typeof setTimeout> | undefined;

    const startSse = (sendInitialKeepalive: boolean) => {
      if (sseStarted || res.headersSent || res.writableEnded || ac.signal.aborted) return;
      sseStarted = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.flushHeaders?.();
      const writeKeepalive = () => {
        if (!res.writableEnded && !ac.signal.aborted) {
          try { res.write(": keepalive\n\n"); } catch {}
        }
      };
      if (sendInitialKeepalive) writeKeepalive();
      keepalive = setInterval(writeKeepalive, sseKeepaliveMs);
      keepalive.unref?.();
    };

    if (acceptsSse && !acceptsJson) {
      startSse(false);
    } else if (acceptsSse) {
      sseUpgradeTimer = setTimeout(() => startSse(true), sseKeepaliveMs);
      sseUpgradeTimer.unref?.();
    }

    try {
      const replies = (await Promise.all(frames.map(async (frame) => {
        const reply = await answer(frame) as { result?: { protocolVersion?: unknown } } | undefined;
        // The version the client asked for: these servers answer the same way in every version.
        const asked = (frame?.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        if (frame?.method === "initialize" && typeof asked === "string" && reply?.result) reply.result.protocolVersion = asked;
        return reply;
      }))).filter((reply) => reply !== undefined);

      if (sseUpgradeTimer) {
        clearTimeout(sseUpgradeTimer);
        sseUpgradeTimer = undefined;
      }
      if (ac.signal.aborted || res.writableEnded) return;
      if (sseStarted) {
        if (replies.length > 0) {
          const payload = Array.isArray(body) ? replies : replies[0];
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
        return;
      }
      if (!replies.length) {
        res.writeHead(202);
        res.end();
        return;
      }
      json(res, 200, Array.isArray(body) ? replies : replies[0]);
    } finally {
      if (sseUpgradeTimer) clearTimeout(sseUpgradeTimer);
      if (keepalive) clearInterval(keepalive);
      res.off("close", onClose);
      req.off("close", onReqClose);
    }
  };
}

export const ownMcpHttpRoutes = createOwnMcpHttpHandler();
