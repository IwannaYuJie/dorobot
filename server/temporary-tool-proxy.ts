import { z } from "zod";

import { fetchPastLimit } from "./drivers/openai-chat-fetch.ts";
import { McpHttpError, McpRpcError } from "./mcp-http.ts";
import { temporaryCallMs } from "./temporary-tool-timeout.ts";
import type { McpServerSpec } from "./contracts.ts";
import { openAppClient, type AppClient } from "./mcp-app-connections.ts";
import { modelVisible } from "./mcp-app-observer.ts";
import { fingerprint, freezeCatalog, type CatalogTool, requireGrant } from "./temporary-tool-policy.ts";

export { GRANT_PATH } from "./temporary-tool-timeout.ts";
export type FrozenTools = ReturnType<typeof freezeCatalog>;
export type Connection = Pick<AppClient, "request" | "close">;
export type Open = (spec: McpServerSpec, signal: AbortSignal) => Promise<Connection>;
export const openTemporary: Open = (spec, signal) => openAppClient(spec, { onNotification() {}, fetch: fetchPastLimit }, false, signal);
const page = z.object({
  tools: z.array(z.unknown().refine(modelVisible).pipe(z.object({ name: z.string().min(1), inputSchema: z.record(z.string(), z.unknown()), description: z.string().optional() }))),
  nextCursor: z.string().min(1).optional(),
});

async function list(client: Connection, signal: AbortSignal) {
  const tools: CatalogTool[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const next = page.parse(await client.request("tools/list", cursor ? { cursor } : {}, signal));
    tools.push(...next.tools);
    cursor = next.nextCursor;
    requireGrant(tools.length <= 2048 && cursors.size < 64 && !(cursor && cursors.has(cursor)));
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return tools;
}

export async function inspectTools(open: Open, spec: McpServerSpec) {
  const signal = AbortSignal.timeout(30_000);
  let client: Connection | undefined;
  try {
    client = await open(spec, signal);
    return await list(client, signal);
  } catch {
    throw new Error("Cannot verify the custom service catalog");
  } finally {
    await client?.close().catch(() => {});
  }
}

const rpc = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(), params: z.record(z.string(), z.unknown()).optional(),
});

function timedOut(error: unknown) {
  if (error instanceof McpRpcError) return /\b(?:timeout|timed out)\b/i.test(error.detail);
  if (error instanceof McpHttpError) return error.status === 408 || error.status === 504;
  return error instanceof Error && (error.name === "TimeoutError" || "code" in error && error.code === "ETIMEDOUT");
}

export class TemporaryProxy {
  private readonly clients = new Map<string, Promise<Connection>>();
  private readonly stopped = new AbortController();
  private readonly open: Open;
  private readonly frozen: FrozenTools;

  constructor(open: Open, frozen: FrozenTools) {
    this.open = open;
    this.frozen = frozen;
  }

  close() {
    this.stopped.abort();
    for (const promise of this.clients.values()) void promise.then(client => client.close()).catch(() => {});
    this.clients.clear();
  }

  async respond(server: string, frame: unknown, current: () => McpServerSpec | undefined) {
    const parsed = rpc.safeParse(frame);
    const id = parsed.success ? parsed.data.id : null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    if (!parsed.success) return error(-32600, "Invalid request");
    const { method, params } = parsed.data;
    const live = () => {
      const spec = current();
      requireGrant(spec && !this.stopped.signal.aborted);
      return spec;
    };
    let deadline: AbortSignal | undefined;
    try {
      const spec = live();
      if (id === undefined) return undefined;
      if (method === "initialize") {
        const version = params?.protocolVersion;
        return reply({ protocolVersion: typeof version === "string" && ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-03-26",
          capabilities: { tools: {} }, serverInfo: { name: server, version: "1" } });
      }
      if (method === "ping") return reply({});
      if (method !== "tools/list" && method !== "tools/call") return error(-32601, "Method not found");
      const prefix = "mcp:" + server + ":";
      const chosen = typeof params?.name === "string" ? this.frozen.get(prefix + params.name) : undefined;
      const args = params?.arguments === undefined ? {} : params.arguments;
      if (method === "tools/call" && !chosen?.accepts(args)) return error(-32602, "Tool or target outside the grant（设备、目录或操作未开放）");
      deadline = AbortSignal.timeout(method === "tools/call" ? temporaryCallMs(args) : 120_000);
      const signal = AbortSignal.any([this.stopped.signal, deadline]);
      let promise = this.clients.get(server);
      if (!promise) {
        promise = this.open(spec, signal).catch(failure => {
          this.clients.delete(server);
          throw signal.aborted ? signal.reason : failure;
        });
        this.clients.set(server, promise);
      }
      const client = await promise;
      live();
      const catalog = await list(client, signal);
      const subset = [...this.frozen].filter(([key]) => key.startsWith(prefix)).map(([, item]) => item);
      requireGrant(subset.length > 0 && subset.every(item => {
        const matches = catalog.filter(tool => tool.name === item.upstream);
        return matches.length === 1 && fingerprint(matches[0].inputSchema) === item.hash;
      }));
      // A slow connection, listing or approval may have outlived its turn.
      live();
      if (method === "tools/list") return reply({ tools: subset.map(item => item.entry) });
      const result = await client.request("tools/call", chosen!.call(args), signal);
      live();
      return reply(result);
    } catch (failure) {
      const timeout = deadline?.aborted || timedOut(failure);
      const answered = failure instanceof McpRpcError || failure instanceof McpHttpError && failure.kind === "status";
      if (!this.stopped.signal.aborted && (timeout || answered) && current()) {
        if (method === "tools/list") return error(-32603, timeout ? "Tool list timeout" : "Tool list failed");
        const text = timeout ? "Tool call timeout. Check the outcome before retrying." : "Tool call failed.";
        return reply({ isError: true, content: [{ type: "text", text }] });
      }
      this.close();
      return error(-32001, "Temporary tool access ended or the service is unavailable");
    }
  }
}
