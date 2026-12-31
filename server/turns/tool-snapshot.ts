import type { McpServerSpec } from "../contracts.ts";
import type { AppConnections } from "../mcp-app-connections.ts";

type Transport = Pick<AppConnections, "tools" | "request">;
type ToolList = Awaited<ReturnType<Transport["tools"]>>;

export function createToolSnapshot(servers: Record<string, McpServerSpec>) {
  const pinned = structuredClone(servers);
  const lists = new Map<string, ToolList>();

  function spec(name: string) {
    if (!Object.hasOwn(pinned, name)) throw new Error(`Tool server unavailable this turn: ${name}`);
    return pinned[name]!;
  }

  return {
    get servers() { return structuredClone(pinned); },
    async tools(transport: Transport, name: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (!lists.has(name)) {
        const tools = await transport.tools(name, spec(name), signal);
        signal.throwIfAborted();
        if (!lists.has(name)) lists.set(name, structuredClone(tools));
      }
      return structuredClone(lists.get(name)!);
    },
    async call(transport: Transport, name: string, params: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
      const result = await transport.request(name, spec(name), "tools/call", params, signal);
      signal.throwIfAborted();
      return result;
    },
  };
}
