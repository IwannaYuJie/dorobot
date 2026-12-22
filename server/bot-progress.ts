// Pure read-only live progress extraction for bots and threads.
// Never mutates state, never sends messages, and never interrupts a running turn.
import { stripVTControlCharacters } from "node:util";

import type { LiveStepSnapshot } from "./harness/live-steps.ts";
import { mask, redactSecretsInText } from "./redact.ts";
import type { Message } from "./store.ts";

export const DEFAULT_PROGRESS_STEPS = 8;
export const MAX_PROGRESS_STEPS = 20;

const NAME_MAX = 80;
const SUMMARY_MAX = 140;
const TAIL_LINES_MAX = 2;
const TAIL_LINE_MAX = 140;
const REPLY_MAX = 300;
const ERROR_MAX = 240;
const BRIEF_MAX = 100;

export type ProgressThreadState = "running" | "waiting" | "queued" | "idle" | "closed" | "errored";
export type ProgressStepType = "tool" | "error" | "notice" | "card" | "activity";
export type ProgressStepStatus = "running" | "ok" | "error" | "waiting";
export type ProgressQuietKind = "output" | "network" | "busy" | "idle";

export interface BotProgressStep {
  at: number;
  type: ProgressStepType;
  name: string;
  status: ProgressStepStatus;
  summary?: string;
  elapsedMs?: number;
  quiet?: ProgressQuietKind;
  tail?: string[];
}

export interface BotProgressOtherThread {
  threadId: string;
  title: string;
  state: ProgressThreadState;
}

export interface BotProgressSnapshot {
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  state: ProgressThreadState;
  assignmentId?: string;
  assignmentStatus?: string;
  waitingReason?: string;
  startedAt?: number;
  finishedAt?: number;
  elapsedMs?: number;
  turnCount: number;
  stepCount: number;
  currentAction?: BotProgressStep;
  recentSteps: BotProgressStep[];
  latestReply?: string;
  latestError?: string;
  briefLine?: string;
  otherActiveThreads?: BotProgressOtherThread[];
}

export interface BuildProgressInput {
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  state: Exclude<ProgressThreadState, "errored">;
  messages: readonly Message[];
  liveSteps: readonly LiveStepSnapshot[];
  liveTurnId?: string;
  turnStartedAt?: number;
  assignmentId?: string;
  assignmentStatus?: string;
  assignmentStartedAt?: number;
  assignmentFinishedAt?: number;
  waitingReason?: string;
  stepsLimit?: number;
  now?: number;
  otherActiveThreads?: BotProgressOtherThread[];
}

// Extra redaction rules on top of shared/redact.ts to guarantee Cookie/Session/Header secrets never leak.
const COOKIE_HEADER = /(\b(?:set-)?cookie\s*:\s*)([^\r\n]+)/gi;
const EXTRA_HEADER_SECRET = /(\b(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-session-token)\s*:\s*)([^\s,;'"\r\n]+)/gi;
const EXTRA_KV_SECRET =
  /\b((?:[A-Za-z0-9_-]*_)?(?:cookie|cookies|set[_-]?cookie|session[_-]?id|sessionid|session[_-]?token|sid|csrf[_-]?token|xsrf[_-]?token|csrf|xsrf|jwt|refresh[_-]?token|id[_-]?token))(["']?\s*[=:]\s*)(["']?)([^\s,;'"}\]\r\n]{4,})\3/gi;
const ENV_ASSIGNMENT = /^((?:export |declare -x |set )?[A-Za-z_][A-Za-z0-9_]*=).+$/;

export function clampProgressSteps(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_PROGRESS_STEPS;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_PROGRESS_STEPS;
  return Math.min(Math.max(Math.trunc(n), 1), MAX_PROGRESS_STEPS);
}

/** Redacts credentials/cookies/tokens, strips ANSI/control characters, and bounds output length. */
export function sanitizeProgressText(raw: string | undefined, maxChars: number, { singleLine = true } = {}): string {
  if (!raw) return "";
  let text = stripVTControlCharacters(raw);
  text = redactSecretsInText(text);
  text = text.replace(COOKIE_HEADER, (_m, lead: string, val: string) => `${lead}${mask(val.trim())}`);
  text = text.replace(EXTRA_HEADER_SECRET, (_m, lead: string, val: string) => `${lead}${mask(val)}`);
  text = text.replace(EXTRA_KV_SECRET, (_m, key: string, sep: string, quote: string, val: string) => `${key}${sep}${quote}${mask(val)}${quote}`);
  text = text
    .split(/\r?\n/)
    .map((line) => {
      const cleaned = line.replace(/\p{Cc}/gu, " ").trim();
      return ENV_ASSIGNMENT.test(cleaned) ? cleaned.replace(ENV_ASSIGNMENT, "$1…") : cleaned;
    })
    .filter(Boolean)
    .join(singleLine ? " " : "\n");
  if (singleLine) text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

function summarizeToolInput(input: string | undefined): string {
  if (!input) return "";
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of ["command", "cmd", "path", "file_path", "filePath", "url", "query", "pattern", "title", "message", "id", "thread_id", "bot_id"]) {
          const v = parsed[key];
          if (typeof v === "string" && v.trim()) {
            return sanitizeProgressText(`${key}=${v}`, SUMMARY_MAX);
          }
        }
        const entries = Object.entries(parsed)
          .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
          .slice(0, 3)
          .map(([k, v]) => `${k}=${String(v)}`);
        if (entries.length) return sanitizeProgressText(entries.join(", "), SUMMARY_MAX);
      }
    } catch {
      // Fall through to plain text truncation.
    }
  }
  return sanitizeProgressText(trimmed, SUMMARY_MAX);
}

function summarizeErrorOutput(output: string | undefined): string {
  if (!output) return "";
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "";
  return sanitizeProgressText(lines[lines.length - 1], SUMMARY_MAX);
}

function selectTurnSlice(messages: readonly Message[], opts: { running: boolean; liveTurnId?: string; turnStartedAt?: number }): readonly Message[] {
  if (!messages.length) return [];
  const window = messages.length > 250 ? messages.slice(-250) : messages;
  if (opts.liveTurnId) {
    const firstTurnIdx = window.findIndex((m) => m.turnId === opts.liveTurnId);
    if (firstTurnIdx >= 0) return window.slice(firstTurnIdx);
  }
  let lastRequestIdx = -1;
  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i]!;
    if (m.role === "user" && !m.aside && !m.steered) {
      lastRequestIdx = i;
      break;
    }
  }
  const afterRequest = lastRequestIdx >= 0 ? window.slice(lastRequestIdx + 1) : window;
  if (opts.running && opts.turnStartedAt !== undefined) {
    // When a new turn just started on the same thread without a new user message (e.g. resume/retry),
    // avoid leaking previous turn's completed steps as if they belonged to the current turn.
    const cutoff = opts.turnStartedAt - 1_000;
    const recent = afterRequest.filter((m) => m.at >= cutoff || (opts.liveTurnId !== undefined && m.turnId === opts.liveTurnId));
    if (recent.length > 0 || (afterRequest.length > 0 && afterRequest[afterRequest.length - 1]!.at < cutoff)) {
      return recent;
    }
  }
  return afterRequest;
}

function formatShortDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs ? `${mins}m${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins ? `${hours}h${remMins}m` : `${hours}h`;
}

function sanitizeTail(tail: readonly string[] | undefined): string[] | undefined {
  if (!tail?.length) return undefined;
  const cleaned = tail
    .slice(-TAIL_LINES_MAX)
    .map((line) => sanitizeProgressText(line, TAIL_LINE_MAX))
    .filter(Boolean);
  return cleaned.length ? cleaned : undefined;
}

/** Builds a compact, redacted, strictly read-only progress snapshot for a bot thread. */
export function buildBotProgressSnapshot(input: BuildProgressInput): BotProgressSnapshot {
  const now = input.now ?? Date.now();
  const limit = clampProgressSteps(input.stepsLimit);
  const running = input.state === "running";
  const userTurns = input.messages.filter((m) => m.role === "user" && !m.aside && !m.steered).length;
  const turnCount = userTurns > 0 ? userTurns : input.messages.length > 0 || running ? 1 : 0;

  const slice = selectTurnSlice(input.messages, {
    running,
    liveTurnId: input.liveTurnId,
    turnStartedAt: input.turnStartedAt,
  });

  const liveByItem = new Map<string, LiveStepSnapshot>();
  for (const live of input.liveSteps) liveByItem.set(live.itemId, live);
  const seenLiveItems = new Set<string>();

  const steps: BotProgressStep[] = [];
  let waitingReason = input.waitingReason ? sanitizeProgressText(input.waitingReason, SUMMARY_MAX) : undefined;
  let latestReply: string | undefined;
  let latestError: string | undefined;
  let terminalError = false;

  for (const msg of slice) {
    if (msg.role === "bot" && msg.kind === "text" && msg.text?.trim()) {
      const cleaned = sanitizeProgressText(msg.text, REPLY_MAX);
      if (cleaned) latestReply = cleaned;
      continue;
    }

    if (msg.kind === "options" && msg.card) {
      const unanswered = !msg.card.answered && !msg.card.dismissed;
      const cardName = sanitizeProgressText(msg.card.title || (msg.card.requestType === "permission" ? "Approval needed" : "Question"), NAME_MAX);
      const cardSummary = sanitizeProgressText(msg.card.subtitle, SUMMARY_MAX);
      steps.push({
        at: msg.at,
        type: "card",
        name: cardName || "Card",
        status: unanswered ? "waiting" : "ok",
        ...(cardSummary ? { summary: cardSummary } : {}),
      });
      if (unanswered && !waitingReason) {
        waitingReason = sanitizeProgressText(`${cardName}${cardSummary ? `: ${cardSummary}` : ""}`, SUMMARY_MAX);
      }
      continue;
    }

    if (msg.kind === "activity" && msg.tool) {
      const tool = msg.tool;
      const rawName = tool.label || tool.name || "activity";
      const isNotice = rawName.startsWith("notice:") || rawName.startsWith("recovery:") || rawName.startsWith("retrying");
      const isTerminalFailure = tool.terminal === true || (tool.ok === false && !tool.itemId && !tool.step && tool.input === undefined);
      const live = tool.itemId ? liveByItem.get(tool.itemId) : undefined;
      if (live && tool.itemId) seenLiveItems.add(tool.itemId);

      const type: ProgressStepType = isNotice
        ? "notice"
        : isTerminalFailure
          ? "error"
          : (tool.itemId || tool.step || tool.input !== undefined || tool.summary !== undefined || live)
            ? "tool"
            : "activity";

      let status: ProgressStepStatus;
      if (tool.ok === true) status = "ok";
      else if (tool.ok === false) status = "error";
      else if (running && (live || type === "tool")) status = "running";
      else status = "ok";

      const name = sanitizeProgressText(rawName, NAME_MAX) || "tool";
      const liveSummary = live
        ? sanitizeProgressText(
          live.detail && live.detail !== live.target ? `${live.target ? `${live.target} — ` : ""}${live.detail}` : (live.target ?? live.detail ?? ""),
          SUMMARY_MAX,
        )
        : "";
      const stepSummary = tool.step
        ? sanitizeProgressText(
          tool.step.detail && tool.step.detail !== tool.step.target
            ? `${tool.step.target ? `${tool.step.target} — ` : ""}${tool.step.detail}`
            : (tool.step.target ?? tool.step.detail ?? ""),
          SUMMARY_MAX,
        )
        : "";

      const summary =
        (status === "error" && tool.problem ? sanitizeProgressText(tool.problem, SUMMARY_MAX) : "") ||
        (tool.summary ? sanitizeProgressText(tool.summary, SUMMARY_MAX) : "") ||
        liveSummary ||
        stepSummary ||
        summarizeToolInput(tool.input) ||
        (status === "error" ? summarizeErrorOutput(tool.output) : "");

      const startedAt = live?.startedAt ?? msg.at;
      const tail = status === "running" ? sanitizeTail(live?.tail) : undefined;

      const step: BotProgressStep = {
        at: startedAt,
        type,
        name,
        status,
        ...(summary ? { summary } : {}),
        ...(status === "running" ? { elapsedMs: Math.max(0, now - startedAt) } : {}),
        ...(status === "running" && live?.quiet ? { quiet: live.quiet.kind } : {}),
        ...(tail ? { tail } : {}),
      };
      steps.push(step);

      if (status === "error") {
        if (tool.terminal) terminalError = true;
        const errText = sanitizeProgressText(
          tool.problem || (summary ? `${name}: ${summary}` : name),
          ERROR_MAX,
        );
        if (errText) latestError = errText;
      }
    }
  }

  // Include any live tool step that arrived in LiveSteps before its activity message was persisted.
  if (running) {
    for (const live of input.liveSteps) {
      if (seenLiveItems.has(live.itemId)) continue;
      const name = sanitizeProgressText(live.tool || live.activity, NAME_MAX) || "tool";
      const summary = sanitizeProgressText(
        live.detail && live.detail !== live.target ? `${live.target ? `${live.target} — ` : ""}${live.detail}` : (live.target ?? live.detail ?? ""),
        SUMMARY_MAX,
      );
      const tail = sanitizeTail(live.tail);
      steps.push({
        at: live.startedAt,
        type: "tool",
        name,
        status: "running",
        ...(summary ? { summary } : {}),
        elapsedMs: Math.max(0, now - live.startedAt),
        ...(live.quiet ? { quiet: live.quiet.kind } : {}),
        ...(tail ? { tail } : {}),
      });
    }
  }

  steps.sort((a, b) => a.at - b.at);

  const currentAction =
    [...steps].reverse().find((s) => s.status === "running") ??
    [...steps].reverse().find((s) => s.status === "waiting");

  const recentSteps = steps.slice(-limit);
  const startedAt = input.turnStartedAt ?? input.assignmentStartedAt ?? slice[0]?.at;
  const finishedAt = running ? undefined : (input.assignmentFinishedAt ?? slice[slice.length - 1]?.turnCompletedAt ?? slice[slice.length - 1]?.at);
  const elapsedMs = startedAt !== undefined
    ? Math.max(0, (running ? now : (finishedAt ?? now)) - startedAt)
    : undefined;

  const finalState: ProgressThreadState =
    !running && input.state !== "waiting" && input.state !== "queued" && (terminalError || input.assignmentStatus === "failed")
      ? "errored"
      : input.state;

  let briefLine: string | undefined;
  if (currentAction) {
    const dur = formatShortDuration(currentAction.elapsedMs ?? elapsedMs);
    const what = currentAction.summary ? `${currentAction.name}: ${currentAction.summary}` : currentAction.name;
    const meta = [dur, steps.length > 0 ? `${steps.length} step${steps.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    briefLine = sanitizeProgressText(`${what}${meta ? ` (${meta})` : ""}`, BRIEF_MAX);
  } else if (running && elapsedMs !== undefined) {
    const meta = [formatShortDuration(elapsedMs), steps.length > 0 ? `${steps.length} step${steps.length === 1 ? "" : "s"}` : "thinking"].filter(Boolean).join(", ");
    briefLine = sanitizeProgressText(meta, BRIEF_MAX);
  }

  return {
    botId: input.botId,
    botName: sanitizeProgressText(input.botName, NAME_MAX) || input.botId,
    threadId: input.threadId,
    title: sanitizeProgressText(input.title, NAME_MAX) || input.threadId,
    state: finalState,
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.assignmentStatus ? { assignmentStatus: input.assignmentStatus } : {}),
    ...(waitingReason ? { waitingReason } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    turnCount,
    stepCount: steps.length,
    ...(currentAction ? { currentAction } : {}),
    recentSteps,
    ...(latestReply ? { latestReply } : {}),
    ...(latestError ? { latestError } : {}),
    ...(briefLine ? { briefLine } : {}),
    ...(input.otherActiveThreads?.length ? { otherActiveThreads: input.otherActiveThreads.slice(0, 5) } : {}),
  };
}
