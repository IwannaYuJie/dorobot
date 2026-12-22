// Single-thread scoped bearer access: grants minimal read/write/stream access to exactly one
// bound (botId, threadId) pair without exposing admin scopes, other threads, workspace files,
// tool call rows, or global config.
// Only SHA-256 token hashes are stored on disk (strict 0600 file mode enforced fail-closed);
// file changes hot-reload automatically by mtime/size/mode.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const THREAD_TOKEN_PREFIX = "omb_thr_";
const TOKEN_PATTERN = /^omb_thr_[A-Za-z0-9_-]{32,128}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const ID_PATTERN = /^[\w-]{1,128}$/;
const ALLOW_TOOL_PATTERN = /^[a-z0-9_.:-]{1,80}$/i;
const MAX_AUTO_APPROVE_TOOLS = 20;

export const DEFAULT_THREAD_MAX_UPLOADS_PER_MIN = 10;
export const DEFAULT_THREAD_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_EPHEMERAL_THREADS = 4;
const HARD_MAX_UPLOADS_PER_MIN = 60;
const HARD_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const HARD_MAX_EPHEMERAL_THREADS = 10;
const UPLOAD_WINDOW_MS = 60_000;
export const DEFAULT_EPHEMERAL_STALE_MS = 15 * 60_000;

export interface ThreadAccessScope {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly allowFresh: boolean;
  readonly allowEphemeralThreads: boolean;
  readonly maxEphemeralThreads: number;
  readonly expiresAt?: number;
  readonly notBefore?: number;
  readonly maxUploadsPerMin: number;
  readonly maxUploadBytes: number;
  /** Narrow tool names auto-approved for headless relay turns (e.g. ["generate_image", "attach_file", "view_file"]). */
  readonly autoApproveTools: readonly string[];
  /** Explicit opt-in for an owner's own private sync channel; keeps single-thread route isolation while preserving owner trust. */
  readonly trustAsOwner: boolean;
}

interface StoredThreadGrant extends ThreadAccessScope {
  readonly hashBytes: Buffer;
}

export interface ThreadAccessAuthenticator {
  authenticate(token: string, now?: number): ThreadAccessScope | null;
  isLive(grantId: string, now?: number): boolean;
  consumeUploadSlot?(grantId: string, maxPerMin: number, now?: number): boolean;
  ownsEphemeralThread?(grantId: string, threadId: string): boolean;
}

export interface ThreadAccessAuditEntry {
  grantId?: string;
  method: string;
  path: string;
  ip: string;
  status: number;
  reason?: string;
}

/** Single-line structured audit log for thread-scoped bearer requests (never logs raw tokens). */
export function logThreadAccessAudit(entry: ThreadAccessAuditEntry): void {
  const payload = {
    ts: new Date().toISOString(),
    grantId: entry.grantId ?? "-",
    method: entry.method,
    path: entry.path,
    ip: entry.ip,
    status: entry.status,
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
  console.info(`[thread-access] ${JSON.stringify(payload)}`);
}

export function hashThreadAccessToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parseTimestamp(value: unknown): { ok: true; ms?: number } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, ms: undefined };
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? { ok: true, ms: value } : { ok: false };
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? { ok: true, ms: parsed } : { ok: false };
  }
  return { ok: false };
}

function parsePositiveInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseAutoApproveTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = entry.trim().toLowerCase();
    if (!ALLOW_TOOL_PATTERN.test(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_AUTO_APPROVE_TOOLS) break;
  }
  return out;
}

function parseStoredGrants(raw: unknown): StoredThreadGrant[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const list = (raw as { tokens?: unknown }).tokens;
  if (!Array.isArray(list)) return [];
  const grants: StoredThreadGrant[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.enabled === false) continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const botId = typeof record.botId === "string" ? record.botId.trim() : "";
    const threadId = typeof record.threadId === "string" ? record.threadId.trim() : "";
    const tokenHash = typeof record.tokenHash === "string" ? record.tokenHash.trim() : "";
    if (!ID_PATTERN.test(id) || !ID_PATTERN.test(botId) || !ID_PATTERN.test(threadId) || !HEX_SHA256.test(tokenHash)) {
      continue;
    }
    const exp = parseTimestamp(record.expiresAt);
    const nbf = parseTimestamp(record.notBefore);
    if (!exp.ok || !nbf.ok) continue;
    const allowFresh = record.allowFresh === true;
    const allowEphemeralThreads = record.allowEphemeralThreads === true;
    const maxEphemeralThreads = parsePositiveInt(
      record.maxEphemeralThreads,
      DEFAULT_MAX_EPHEMERAL_THREADS,
      1,
      HARD_MAX_EPHEMERAL_THREADS,
    );
    const maxUploadsPerMin = parsePositiveInt(
      record.maxUploadsPerMin,
      DEFAULT_THREAD_MAX_UPLOADS_PER_MIN,
      1,
      HARD_MAX_UPLOADS_PER_MIN,
    );
    const maxUploadBytes = parsePositiveInt(
      record.maxUploadBytes,
      DEFAULT_THREAD_MAX_UPLOAD_BYTES,
      1024,
      HARD_MAX_UPLOAD_BYTES,
    );
    const autoApproveTools = parseAutoApproveTools(record.autoApproveTools);
    const trustAsOwner = record.trustAsOwner === true;
    grants.push({
      id,
      botId,
      threadId,
      allowFresh,
      allowEphemeralThreads,
      maxEphemeralThreads,
      ...(exp.ms !== undefined ? { expiresAt: exp.ms } : {}),
      ...(nbf.ms !== undefined ? { notBefore: nbf.ms } : {}),
      maxUploadsPerMin,
      maxUploadBytes,
      autoApproveTools,
      trustAsOwner,
      hashBytes: Buffer.from(tokenHash.toLowerCase(), "hex"),
    });
  }
  return grants;
}

function grantActiveAt(grant: ThreadAccessScope, now: number): boolean {
  if (grant.notBefore !== undefined && now < grant.notBefore) return false;
  if (grant.expiresAt !== undefined && now >= grant.expiresAt) return false;
  return true;
}

function toPublicScope(grant: StoredThreadGrant): ThreadAccessScope {
  return {
    id: grant.id,
    botId: grant.botId,
    threadId: grant.threadId,
    allowFresh: grant.allowFresh,
    allowEphemeralThreads: grant.allowEphemeralThreads,
    maxEphemeralThreads: grant.maxEphemeralThreads,
    ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
    ...(grant.notBefore !== undefined ? { notBefore: grant.notBefore } : {}),
    maxUploadsPerMin: grant.maxUploadsPerMin,
    maxUploadBytes: grant.maxUploadBytes,
    autoApproveTools: grant.autoApproveTools,
    trustAsOwner: grant.trustAsOwner,
  };
}

export function defaultThreadAccessFile(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMB_THREAD_ACCESS_FILE?.trim();
  return override || join(dataDir, "thread-access.json");
}

/** Hot-reloading registry backed by a local 0600 JSON file containing only token hashes. */
export class ThreadAccessRegistry implements ThreadAccessAuthenticator {
  private readonly filePath: string;
  private cachedMtimeMs = -1;
  private cachedSize = -1;
  private cachedMode = -1;
  private grants: StoredThreadGrant[] = [];
  private readonly uploadBuckets = new Map<string, number[]>();
  private readonly ephemeralThreads = new Map<string, Map<string, number>>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private reloadIfChanged(): void {
    let stat: { mtimeMs: number; size: number; mode: number };
    try {
      const info = statSync(this.filePath);
      if (!info.isFile()) {
        this.cachedMtimeMs = -1;
        this.cachedSize = -1;
        this.cachedMode = -1;
        this.grants = [];
        return;
      }
      stat = { mtimeMs: info.mtimeMs, size: info.size, mode: info.mode & 0o777 };
    } catch {
      this.cachedMtimeMs = -1;
      this.cachedSize = -1;
      this.cachedMode = -1;
      this.grants = [];
      return;
    }
    if (
      stat.mtimeMs === this.cachedMtimeMs &&
      stat.size === this.cachedSize &&
      stat.mode === this.cachedMode
    ) {
      return;
    }
    this.cachedMtimeMs = stat.mtimeMs;
    this.cachedSize = stat.size;
    this.cachedMode = stat.mode;
    // Fail-closed if the grant file is readable/writable by group or others on POSIX.
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      console.warn(
        `[thread-access] refusing to load ${this.filePath}: mode 0${stat.mode.toString(8)} is too broad (must be 0600)`,
      );
      this.grants = [];
      return;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      this.grants = parseStoredGrants(parsed);
    } catch {
      // Fail closed if the file is unreadable or malformed.
      this.grants = [];
    }
  }

  authenticate(token: string, now = Date.now()): ThreadAccessScope | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    this.reloadIfChanged();
    if (this.grants.length === 0) return null;
    const candidate = createHash("sha256").update(token, "utf8").digest();
    let matched: StoredThreadGrant | null = null;
    for (const grant of this.grants) {
      if (grant.hashBytes.length === candidate.length && timingSafeEqual(grant.hashBytes, candidate)) {
        matched = grant;
      }
    }
    if (!matched || !grantActiveAt(matched, now)) return null;
    return toPublicScope(matched);
  }

  isLive(grantId: string, now = Date.now()): boolean {
    this.reloadIfChanged();
    return this.grants.some((grant) => grant.id === grantId && grantActiveAt(grant, now));
  }

  ownerGrantIds(now = Date.now()): string[] {
    this.reloadIfChanged();
    return this.grants
      .filter((grant) => grant.trustAsOwner && grantActiveAt(grant, now))
      .map((grant) => grant.id);
  }

  consumeUploadSlot(grantId: string, maxPerMin: number, now = Date.now()): boolean {
    const limit = Math.max(1, Math.min(HARD_MAX_UPLOADS_PER_MIN, Math.floor(maxPerMin)));
    const cutoff = now - UPLOAD_WINDOW_MS;
    const existing = this.uploadBuckets.get(grantId);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
    if (recent.length >= limit) {
      this.uploadBuckets.set(grantId, recent);
      return false;
    }
    recent.push(now);
    this.uploadBuckets.set(grantId, recent);
    return true;
  }

  registerEphemeralThread(grantId: string, threadId: string, now = Date.now()): void {
    let owned = this.ephemeralThreads.get(grantId);
    if (!owned) {
      owned = new Map<string, number>();
      this.ephemeralThreads.set(grantId, owned);
    }
    owned.set(threadId, now);
  }

  unregisterEphemeralThread(grantId: string, threadId: string): void {
    const owned = this.ephemeralThreads.get(grantId);
    if (!owned) return;
    owned.delete(threadId);
    if (owned.size === 0) this.ephemeralThreads.delete(grantId);
  }

  ownsEphemeralThread(grantId: string, threadId: string): boolean {
    return this.ephemeralThreads.get(grantId)?.has(threadId) === true;
  }

  isThreadAllowed(scope: ThreadAccessScope, threadId: string): boolean {
    if (threadId === scope.threadId) return true;
    return scope.allowEphemeralThreads && this.ownsEphemeralThread(scope.id, threadId);
  }

  /** Prunes threads no longer present in the store and returns active ephemeral thread IDs for this grant. */
  activeEphemeralThreads(grantId: string, liveThreadIds?: ReadonlySet<string>): string[] {
    const owned = this.ephemeralThreads.get(grantId);
    if (!owned) return [];
    if (liveThreadIds) {
      for (const tid of Array.from(owned.keys())) {
        if (!liveThreadIds.has(tid)) owned.delete(tid);
      }
      if (owned.size === 0) {
        this.ephemeralThreads.delete(grantId);
        return [];
      }
    }
    return Array.from(owned.keys());
  }

  /** Returns owned ephemeral thread IDs older than maxAgeMs for orphan reaping. */
  staleEphemeralThreads(grantId: string, maxAgeMs = DEFAULT_EPHEMERAL_STALE_MS, now = Date.now()): string[] {
    const owned = this.ephemeralThreads.get(grantId);
    if (!owned) return [];
    const cutoff = now - Math.max(1_000, maxAgeMs);
    const stale: string[] = [];
    for (const [tid, createdAt] of owned.entries()) {
      if (createdAt <= cutoff) stale.push(tid);
    }
    return stale;
  }
}

export type ThreadOwnershipCheck = (threadId: string) => boolean;

function scopeAllowsThreadId(
  scope: ThreadAccessScope,
  threadId: string,
  ownsEphemeral?: ThreadOwnershipCheck,
): boolean {
  if (threadId === scope.threadId) return true;
  return Boolean(scope.allowEphemeralThreads && ownsEphemeral?.(threadId));
}

/** Exact default-deny allowlist for a thread-scoped bearer token (and its owned ephemeral threads if enabled). */
export function threadAccessRouteAllowed(
  method: string,
  path: string,
  scope: ThreadAccessScope,
  ownsEphemeral?: ThreadOwnershipCheck,
): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" && path === "/api/health") return true;
  if (upper === "GET" && path === "/api/events") return true;
  if (upper === "POST" && path === "/api/attachments") return true;
  if (upper === "GET" && /^\/api\/attachments\/[\w.-]+$/.test(path)) return true;
  if (upper === "POST" && path === `/api/bots/${scope.botId}/messages`) return true;
  if (upper === "POST" && path === `/api/bots/${scope.botId}/interrupt`) return true;

  if (scope.allowEphemeralThreads) {
    if (upper === "POST" && path === `/api/bots/${scope.botId}/tasks`) return true;
    const deletePrefix = `/api/bots/${scope.botId}/tasks/`;
    if (upper === "DELETE" && path.startsWith(deletePrefix)) {
      const targetThreadId = path.slice(deletePrefix.length);
      if (
        ID_PATTERN.test(targetThreadId) &&
        targetThreadId !== scope.threadId &&
        Boolean(ownsEphemeral?.(targetThreadId))
      ) {
        return true;
      }
      return false;
    }
  }

  const threadMatch = /^\/api\/threads\/([\w-]+)\/(.+)$/.exec(path);
  if (!threadMatch) return false;
  const targetThreadId = threadMatch[1]!;
  const rest = threadMatch[2]!;
  if (!scopeAllowsThreadId(scope, targetThreadId, ownsEphemeral)) return false;
  if (upper === "GET" && (rest === "messages" || rest === "job")) return true;
  if (upper === "GET" && /^messages\/[\w-]+\/image$/.test(rest)) return true;
  // Strictly POST only (never GET ?preview=1 or ?media=...); further fenced to botAttachment in threads.ts.
  if (upper === "POST" && /^messages\/[\w-]+\/file$/.test(rest)) return true;
  return false;
}

const ALLOWED_THREAD_RUNTIME_EVENTS = new Set(["turn.started", "turn.completed"]);

/** Restricts SSE frames for a thread-scoped client to its bound/owned threads only; never leaks global state. */
export function threadAccessFrameAllowed(
  payload: Record<string, unknown>,
  scope: ThreadAccessScope,
  ownsEphemeral?: ThreadOwnershipCheck,
): boolean {
  const kind = typeof payload.kind === "string" ? payload.kind : "";
  if (kind === "message" || kind === "message.patch" || kind === "thread") {
    return typeof payload.threadId === "string" && scopeAllowsThreadId(scope, payload.threadId, ownsEphemeral);
  }
  if (kind === "runtime") {
    const event = payload.event;
    if (!event || typeof event !== "object" || Array.isArray(event)) return false;
    const record = event as Record<string, unknown>;
    return (
      typeof record.threadId === "string" &&
      scopeAllowsThreadId(scope, record.threadId, ownsEphemeral) &&
      typeof record.type === "string" &&
      ALLOWED_THREAD_RUNTIME_EVENTS.has(record.type)
    );
  }
  return false;
}

function sanitizeAttachments(raw: unknown): Array<{ kind: string; name?: string; path: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ kind: string; name?: string; path: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    const path = typeof rec.path === "string" ? rec.path : "";
    if (!kind || !path) continue;
    const name = typeof rec.name === "string" && rec.name ? rec.name : undefined;
    out.push({ kind, ...(name ? { name } : {}), path });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Strips tool calls, shell outputs, thinking, compaction, and internal metadata for thread-scoped tokens.
 * Returns null for rows that must never cross the thread-access boundary.
 */
export function sanitizeThreadAccessMessage(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  const id = typeof msg.id === "string" ? msg.id : "";
  const role = typeof msg.role === "string" ? msg.role : "";
  const kind = typeof msg.kind === "string" ? msg.kind : "";
  if (!id || !role || !kind) return null;

  const at = typeof msg.at === "number" ? msg.at : undefined;
  const turnId = typeof msg.turnId === "string" ? msg.turnId : undefined;
  const requestMessageId = typeof msg.requestMessageId === "string" ? msg.requestMessageId : undefined;

  if (role === "user") {
    if (kind !== "text") return null;
    const sendId = typeof msg.sendId === "string" ? msg.sendId : undefined;
    const peerAsk = msg.peerAsk ? true : undefined;
    return {
      id,
      role,
      kind,
      text: typeof msg.text === "string" ? msg.text : "",
      ...(at !== undefined ? { at } : {}),
      ...(sendId ? { sendId } : {}),
      ...(peerAsk ? { peerAsk } : {}),
      ...(turnId ? { turnId } : {}),
    };
  }

  if (role !== "bot") return null;

  if (kind === "text") {
    const attachments = sanitizeAttachments(msg.attachments);
    const sentInTurn = typeof msg.sentInTurn === "string" ? msg.sentInTurn : undefined;
    const turnTerminal = msg.turnTerminal === true ? true : undefined;
    const turnSucceeded = typeof msg.turnSucceeded === "boolean" ? msg.turnSucceeded : undefined;
    const hasPng = Boolean(msg.png);
    return {
      id,
      role,
      kind,
      text: typeof msg.text === "string" ? msg.text : "",
      ...(at !== undefined ? { at } : {}),
      ...(turnId ? { turnId } : {}),
      ...(sentInTurn ? { sentInTurn } : {}),
      ...(requestMessageId ? { requestMessageId } : {}),
      ...(turnTerminal ? { turnTerminal } : {}),
      ...(turnSucceeded !== undefined ? { turnSucceeded } : {}),
      ...(hasPng ? { png: true } : {}),
      ...(attachments ? { attachments } : {}),
    };
  }

  // Interactive cards: expose ONLY minimal display reminder fields (no secrets/internal payloads).
  if (kind === "options" && msg.card && typeof msg.card === "object" && !Array.isArray(msg.card)) {
    const card = msg.card as Record<string, unknown>;
    const rawOpts = Array.isArray(card.options) ? card.options.slice(0, 6) : [];
    const options = rawOpts
      .map((opt) => (typeof opt === "string" ? opt : opt && typeof opt === "object" && typeof (opt as { label?: unknown }).label === "string" ? (opt as { label: string }).label : ""))
      .filter(Boolean);
    return {
      id,
      role,
      kind,
      ...(at !== undefined ? { at } : {}),
      ...(requestMessageId ? { requestMessageId } : {}),
      card: {
        title: typeof card.title === "string" ? card.title : "",
        options,
        answered: Boolean(card.answered),
        dismissed: Boolean(card.dismissed),
      },
    };
  }
  if (kind === "secret" && msg.secret && typeof msg.secret === "object" && !Array.isArray(msg.secret)) {
    const secret = msg.secret as Record<string, unknown>;
    return {
      id,
      role,
      kind,
      ...(at !== undefined ? { at } : {}),
      ...(requestMessageId ? { requestMessageId } : {}),
      secret: {
        label: typeof secret.label === "string" ? secret.label : "",
        provided: Boolean(secret.provided),
        dismissed: Boolean(secret.dismissed),
      },
    };
  }
  if (kind === "signin" && msg.signIn && typeof msg.signIn === "object" && !Array.isArray(msg.signIn)) {
    const signIn = msg.signIn as Record<string, unknown>;
    return {
      id,
      role,
      kind,
      ...(at !== undefined ? { at } : {}),
      ...(requestMessageId ? { requestMessageId } : {}),
      signIn: {
        site: typeof signIn.site === "string" ? signIn.site : "",
        done: Boolean(signIn.done),
        dismissed: Boolean(signIn.dismissed),
      },
    };
  }
  if (kind === "connector" && msg.connector && typeof msg.connector === "object" && !Array.isArray(msg.connector)) {
    const connector = msg.connector as Record<string, unknown>;
    return {
      id,
      role,
      kind,
      ...(at !== undefined ? { at } : {}),
      ...(requestMessageId ? { requestMessageId } : {}),
      connector: {
        label: typeof connector.label === "string" ? connector.label : "",
        slug: typeof connector.slug === "string" ? connector.slug : "",
        status: typeof connector.status === "string" ? connector.status : undefined,
      },
    };
  }

  // Drop activity (tool calls/commands/outputs), thinking, compaction, digest, app, widget, etc.
  return null;
}

/** Returns a sanitized SSE payload for a thread-scoped client, or null if the frame must be suppressed. */
export function sanitizeThreadAccessFrame(
  payload: Record<string, unknown>,
  scope: ThreadAccessScope,
  ownsEphemeral?: ThreadOwnershipCheck,
): Record<string, unknown> | null {
  if (!threadAccessFrameAllowed(payload, scope, ownsEphemeral)) return null;
  const kind = String(payload.kind ?? "");
  if (kind === "message" || kind === "message.patch") {
    const message = sanitizeThreadAccessMessage(payload.message);
    if (!message) return null;
    return { kind, threadId: String(payload.threadId), message };
  }
  if (kind === "thread") {
    return { kind: "thread", threadId: String(payload.threadId) };
  }
  if (kind === "runtime") {
    const event = payload.event as Record<string, unknown>;
    const turnId = typeof event.turnId === "string" ? event.turnId : undefined;
    return {
      kind: "runtime",
      event: {
        type: String(event.type),
        threadId: String(event.threadId),
        ...(turnId ? { turnId } : {}),
      },
    };
  }
  return null;
}

export interface ThreadAccessToolPermissionInput {
  tool?: string;
  summary?: string;
  hasCommand?: boolean;
  requiresExplicitApproval?: boolean;
  reads?: readonly string[];
  allowedReadRoots?: readonly string[];
}

export interface ThreadAccessToolPermissionDecision {
  allow: boolean;
  matched?: string;
  reason: string;
}

function realPathOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function pathWithinRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Evaluates a permission ask against a headless thread-access grant's explicit tool allowlist.
 * Fail-closed: shell commands, explicit-approval asks, and any non-allowlisted tool are denied immediately.
 */
export function matchThreadAccessAutoApproveTool(
  allowlist: readonly string[],
  input: ThreadAccessToolPermissionInput,
): ThreadAccessToolPermissionDecision {
  if (!allowlist.length) return { allow: false, reason: "empty_allowlist" };
  if (input.hasCommand) return { allow: false, reason: "shell_command_denied" };
  if (input.requiresExplicitApproval) return { allow: false, reason: "explicit_approval_required" };

  const allowed = new Set(allowlist.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  const rawTool = String(input.tool ?? "").trim().toLowerCase();
  const rawSummary = String(input.summary ?? "").trim();

  if (
    rawTool === "generate_image" ||
    ((rawTool === "other" || rawTool === "tool") && /^(?:run(?:ning)?\s+)?generate_image\??$/i.test(rawSummary))
  ) {
    return allowed.has("generate_image")
      ? { allow: true, matched: "generate_image", reason: "allowlist:generate_image" }
      : { allow: false, reason: "tool_not_allowlisted:generate_image" };
  }

  let agentsTool: string | null = null;
  const toolAgentsMatch = /^(?:mcp[_-]+)?agents(?:__|[_./:])([a-z0-9_-]+)$/i.exec(rawTool);
  if (toolAgentsMatch) {
    agentsTool = toolAgentsMatch[1]!.toLowerCase();
  } else if (rawTool === "other" || rawTool === "tool") {
    const summaryAgentsMatch = /^(?:run(?:ning)?\s+)?(?:mcp[_-]+)?agents(?:__|[_./:])([a-z0-9_-]+)\??$/i.exec(rawSummary);
    if (summaryAgentsMatch) agentsTool = summaryAgentsMatch[1]!.toLowerCase();
  }
  if (agentsTool) {
    if (allowed.has(agentsTool) || allowed.has(`agents_${agentsTool}`)) {
      return { allow: true, matched: agentsTool, reason: `allowlist:${agentsTool}` };
    }
    return { allow: false, reason: `tool_not_allowlisted:agents_${agentsTool}` };
  }

  if (
    rawTool === "read" ||
    rawTool === "view_file" ||
    ((rawTool === "other" || rawTool === "tool") && /^(?:run(?:ning)?\s+)?view_file\??$/i.test(rawSummary))
  ) {
    const matchedKey = allowed.has("view_file") ? "view_file" : allowed.has("read") ? "read" : null;
    if (!matchedKey) return { allow: false, reason: "tool_not_allowlisted:view_file" };
    const reads = input.reads ?? [];
    const realRoots = (input.allowedReadRoots ?? [])
      .map((root) => realPathOrNull(resolve(root)))
      .filter((root): root is string => root !== null);
    if (!reads.length || !realRoots.length) {
      return { allow: false, reason: "read_missing_scoped_paths" };
    }
    const allInside = reads.every((candidate) => {
      if (!isAbsolute(candidate)) return false;
      const realTarget = realPathOrNull(candidate);
      return realTarget !== null && realRoots.some((root) => pathWithinRoot(realTarget, root));
    });
    return allInside
      ? { allow: true, matched: matchedKey, reason: `allowlist:${matchedKey}` }
      : { allow: false, reason: "read_outside_allowed_roots" };
  }

  return { allow: false, reason: `tool_not_allowlisted:${rawTool || "unknown"}` };
}
