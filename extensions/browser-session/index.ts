import { shapeBrowserToolResult, slimBrowserToolList } from "../../server/browser-tool-shape.ts";

type Request = { id: number; method: "tools/list" | "tools/call"; params: unknown };
type Result = { result: unknown; toolName?: string; budget: number };

export function check() { return true; }

export function invoke(method: string, input: Request | Result) {
  if (method === "request" && "id" in input) {
    const { id, method, params } = input;
    return JSON.stringify({ jsonrpc: "2.0", id, method, params });
  }
  if (method === "tools/list" && "result" in input) return slimBrowserToolList(input.result);
  if (method === "tools/call" && "result" in input) {
    return shapeBrowserToolResult(input.result, { toolName: input.toolName, budget: input.budget });
  }
  throw new Error("Unknown browser session operation");
}
