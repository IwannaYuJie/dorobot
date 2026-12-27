import { TOOL_RESULT_MAX_CHARS, type ToolResults } from "../tool-results.ts";
import type { readBody } from "../harness/http.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createInternalToolResultRoutes(
  toolResults: Pick<ToolResults, "save" | "read">,
  internalCapability: { botId: string; threadId: string },
  readInternalBody: () => ReturnType<typeof readBody>,
): RouteHandler {
  return async ({ method, path, json, res, url }) => {
    if (method === "POST" && path === "/api/internal/tool-result") {
      const body = await readInternalBody();
      if (!body || typeof body.text !== "string" || !body.text || body.text.length > TOOL_RESULT_MAX_CHARS ||
        (body.truncated !== undefined && typeof body.truncated !== "boolean")) {
        return json(res, 400, { error: "Expected bounded text and an optional truncated boolean." });
      }
      return json(res, 201, toolResults.save(internalCapability, body.text, body.truncated));
    }
    if (method === "GET" && path === "/api/internal/tool-result") {
      const id = url.searchParams.get("id") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? "0");
      if (!/^r-[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(offset) || offset < 0) {
        return json(res, 400, { error: "Expected a saved result id and a non-negative integer offset." });
      }
      const result = toolResults.read(internalCapability, id, offset);
      return result ? json(res, 200, result) : json(res, 404, { error: "Saved result unavailable in this bot's conversation, expired, or offset out of range. Do not repeat an action to retrieve its output." });
    }
    return PASS;
  };
}
