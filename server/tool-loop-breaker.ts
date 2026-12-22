// Two-layer repeated tool-call circuit breaker:
// - Layer 1 (MCP gateway soft reject): after 3 consecutive identical tool + args + result calls,
//   return a soft error prompting the model to change strategy or adjust parameters.
// - Layer 2 (ACP turn hard cancel): after 12 consecutive identical non-whitelisted tool_call events
//   within one turn, emit a clear user-facing error and trigger session/cancel.
// Polling, waiting, status, and snapshot tools are explicitly whitelisted so normal polling is never killed.

import { createHash } from "node:crypto";

export const MCP_SOFT_REPEAT_LIMIT = 3;
export const ACP_HARD_REPEAT_LIMIT = 12;

const MAX_CANONICAL_CHARS = 16_384;

const WHITELIST_EXACT = new Set<string>([
  "assignment_status",
  "agent_browser_snapshot",
  "agent_browser_get_text",
  "agent_browser_get_url",
  "agent_browser_get_title",
  "agent_browser_wait_ms",
  "agent_browser_wait_for_selector",
  "agent_browser_wait_for_text",
  "agent_browser_wait_for_load",
  "agent_browser_screenshot",
  "agent_browser_read",
  "agent_browser_tab_list",
  "wait_until",
  "list_waits",
  "list_bots",
  "list_rooms",
  "list_threads",
  "usage_limits",
  "trigger_info",
  "qq_message_status",
  "tavily_pool_status",
  "query_result",
  "tool_result_read",
  "check_status",
  "poll_status",
]);

const WHITELIST_TOKEN_RE = /(?:^|[_:/.\-\s])(?:status|wait|waits|poll|polling|snapshot|heartbeat|health|ping)(?:$|[_:/.\-\s])/i;

/** Strip common MCP/ACP server prefixes (e.g. `mcp__agents__assignment_status`, `browser.agent_browser_snapshot`). */
export function normalizeToolName(rawName: string): string {
  let name = String(rawName ?? "").trim();
  // Remove leading "Running " display prefix if present in ACP titles
  name = name.replace(/^running\s+/i, "");
  // Strip mcp__<server>__<tool> or <server>__<tool>
  const doubleUnderscore = name.lastIndexOf("__");
  if (doubleUnderscore !== -1 && doubleUnderscore + 2 < name.length) {
    name = name.slice(doubleUnderscore + 2);
  }
  // Strip <server>:<tool> or <server>/<tool> (only when not a filesystem path)
  if (!name.startsWith("/") && !/^[A-Za-z]:\\/.test(name)) {
    const colon = name.lastIndexOf(":");
    if (colon !== -1 && colon + 1 < name.length && !/\s/.test(name.slice(0, colon))) {
      name = name.slice(colon + 1);
    }
  }
  return name.trim().toLowerCase();
}

function readActionField(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const rec = args as Record<string, unknown>;
  const raw = rec.action ?? rec.Action;
  return typeof raw === "string" ? raw.trim().toLowerCase() : null;
}

/** True when a tool is a polling, wait, status, or snapshot check that legitimately repeats with identical inputs. */
export function isWhitelistedPollingTool(rawName: string, args?: unknown): boolean {
  const normalized = normalizeToolName(rawName);
  if (!normalized) return false;
  if (WHITELIST_EXACT.has(normalized)) return true;
  if (normalized === "manage_task" || normalized === "manage_subagents") {
    const action = readActionField(args);
    return action === "status" || action === "list" || action === null;
  }
  if (WHITELIST_TOKEN_RE.test(normalized)) return true;
  return false;
}

/** Deterministic JSON serialization with sorted keys so logically identical objects always match. */
export function canonicalizeValue(value: unknown, depth = 0): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  if (depth >= 8) return '"[max-depth]"';
  if (Array.isArray(value)) {
    const parts: string[] = [];
    let len = 2;
    for (const item of value) {
      const piece = canonicalizeValue(item, depth + 1);
      parts.push(piece);
      len += piece.length + 1;
      if (len > MAX_CANONICAL_CHARS) {
        parts.push('"[truncated]"');
        break;
      }
    }
    return `[${parts.join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const parts: string[] = [];
  let len = 2;
  for (const key of keys) {
    const entry = `${JSON.stringify(key)}:${canonicalizeValue((value as Record<string, unknown>)[key], depth + 1)}`;
    parts.push(entry);
    len += entry.length + 1;
    if (len > MAX_CANONICAL_CHARS) {
      parts.push('"_truncated":true');
      break;
    }
  }
  return `{${parts.join(",")}}`;
}

function digest(text: string): string {
  if (text.length <= 256) return text;
  return `sha256:${createHash("sha256").update(text).digest("hex")}:${text.length}`;
}

export function softRepeatMessage(toolName: string, streak: number): string {
  return `检测到连续重复调用（工具 ${toolName} 相同参数与相同结果已连续 ${streak} 次），请更换思路或调整参数，避免无效空转。`;
}

export function hardRepeatCancelMessage(toolName: string, streak: number): string {
  return `检测到连续 ${streak} 次以完全相同参数重复调用工具「${toolName}」且未收敛，已自动中止本回合（session/cancel）以防无效空转与额度消耗。请更换思路或调整指令后重试。`;
}

export interface McpRepeatDecision {
  softReject: boolean;
  streak: number;
  message?: string;
}

/** Layer 1 (MCP gateway): soft-rejects when identical tool + args + result repeat N consecutive times. */
export class McpRepeatGuard {
  readonly #limit: number;
  #lastSignature: string | null = null;
  #streak = 0;

  constructor(limit = MCP_SOFT_REPEAT_LIMIT) {
    this.#limit = Math.max(2, Math.floor(limit));
  }

  record(toolName: string, args: unknown, result: unknown): McpRepeatDecision {
    if (isWhitelistedPollingTool(toolName, args)) {
      this.#lastSignature = null;
      this.#streak = 0;
      return { softReject: false, streak: 0 };
    }
    const normalized = normalizeToolName(toolName);
    const sig = `${normalized}::${digest(canonicalizeValue(args))}::${digest(canonicalizeValue(result))}`;
    if (sig === this.#lastSignature) {
      this.#streak += 1;
    } else {
      this.#lastSignature = sig;
      this.#streak = 1;
    }
    if (this.#streak >= this.#limit) {
      return {
        softReject: true,
        streak: this.#streak,
        message: softRepeatMessage(toolName, this.#streak),
      };
    }
    return { softReject: false, streak: this.#streak };
  }

  reset(): void {
    this.#lastSignature = null;
    this.#streak = 0;
  }
}

export interface AcpLoopDecision {
  cancel: boolean;
  streak: number;
  message?: string;
}

/** Layer 2 (ACP turn): triggers session/cancel when identical non-whitelisted tool + input repeat N consecutive times. */
export class AcpTurnLoopGuard {
  readonly #limit: number;
  #lastSignature: string | null = null;
  #streak = 0;
  #tripped = false;

  constructor(limit = ACP_HARD_REPEAT_LIMIT) {
    this.#limit = Math.max(2, Math.floor(limit));
  }

  record(toolName: string, rawInput: unknown): AcpLoopDecision {
    if (isWhitelistedPollingTool(toolName, rawInput)) {
      return { cancel: false, streak: 0 };
    }
    const normalized = normalizeToolName(toolName);
    const sig = `${normalized}::${digest(canonicalizeValue(rawInput))}`;
    if (sig === this.#lastSignature) {
      this.#streak += 1;
    } else {
      this.#lastSignature = sig;
      this.#streak = 1;
    }
    if (!this.#tripped && this.#streak >= this.#limit) {
      this.#tripped = true;
      return {
        cancel: true,
        streak: this.#streak,
        message: hardRepeatCancelMessage(toolName, this.#streak),
      };
    }
    return { cancel: false, streak: this.#streak };
  }
}
