import type { JsonValue } from "../../shared/json.ts";

export function check() { return true; }

function parsePayload(raw: string, contentType: string): JsonValue {
  if (!raw) return {};
  if (contentType.includes("application/json") || contentType.includes("+json")) {
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return raw;
}

export function invoke(method: string, { raw, contentType }: { raw: string; contentType: string }) {
  if (method !== "parse") throw new Error("Unknown webhook operation");
  try {
    return { payload: parsePayload(raw, contentType) };
  } catch (error) {
    if (error instanceof SyntaxError) return { error: "Invalid JSON webhook body" };
    throw error;
  }
}
