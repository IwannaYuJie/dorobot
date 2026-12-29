import type { McpServerSpec } from "./contracts.ts";

export const GRANT_PATH = "/api/internal/temporary-tools/";
export const MAX_GRANT_MINUTES = 480;
const MAX_CALL_MS = MAX_GRANT_MINUTES * 60_000;
export const TEMPORARY_CLIENT_MS = MAX_CALL_MS + 30_000;

export function temporaryEndpoint(server: McpServerSpec | undefined) {
  if (!server || !("url" in server)) return false;
  const url = URL.parse(server.url);
  return url?.hostname === "127.0.0.1" && url.pathname.startsWith(GRANT_PATH);
}

export function temporaryCallMs(args: unknown): number {
  const fields = args as Record<string, unknown> | undefined;
  for (const [key, scale] of [["timeout_seconds", 1000], ["timeout_ms", 1], ["timeout", 1000]] as const) {
    const value = fields?.[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.min(MAX_CALL_MS, Math.ceil(value * scale) + 30_000);
    }
  }
  return 120_000;
}
