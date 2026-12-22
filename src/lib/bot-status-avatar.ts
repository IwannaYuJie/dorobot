import { useSyncExternalStore } from "react";
import {
  BOT_STATUS_AVATAR_KEYS,
  botAvatarUrlSchema,
  isBotStatusAvatarKey,
  sanitizeBotStatusAvatars,
  type BotStatusAvatarKey,
  type BotStatusAvatars,
} from "../../shared/bot-avatar";
import { lastNonReceipt } from "./receipts";
import type { LocaleKey } from "@/locales";

export { BOT_STATUS_AVATAR_KEYS, type BotStatusAvatarKey, type BotStatusAvatars };

export const STATUS_AVATAR_BORED_AFTER_MS = 10 * 60 * 1000;
export const STATUS_AVATAR_AFK_AFTER_MS = 45 * 60 * 1000;
export const STATUS_AVATAR_TICK_MS = 60 * 1000;

export const BOT_STATUS_AVATAR_LABEL_KEY = {
  idle: "botIdentity.statusAvatars.status.idle",
  working: "botIdentity.statusAvatars.status.working",
  busy: "botIdentity.statusAvatars.status.busy",
  handoff: "botIdentity.statusAvatars.status.handoff",
  bored: "botIdentity.statusAvatars.status.bored",
  afk: "botIdentity.statusAvatars.status.afk",
  alerting: "botIdentity.statusAvatars.status.alerting",
} as const satisfies Record<BotStatusAvatarKey, LocaleKey>;

export const BOT_STATUS_AVATAR_HINT_KEY = {
  idle: "botIdentity.statusAvatars.hint.idle",
  working: "botIdentity.statusAvatars.hint.working",
  busy: "botIdentity.statusAvatars.hint.busy",
  handoff: "botIdentity.statusAvatars.hint.handoff",
  bored: "botIdentity.statusAvatars.hint.bored",
  afk: "botIdentity.statusAvatars.hint.afk",
  alerting: "botIdentity.statusAvatars.hint.alerting",
} as const satisfies Record<BotStatusAvatarKey, LocaleKey>;

export interface BotStatusAvatarTaskLike {
  updatedAt?: number;
  createdAt?: number;
  busy?: boolean;
  activity?: string;
  waitingForTeammates?: boolean;
  snoozedUntil?: number;
  turnStartedAt?: number;
}

export interface BotStatusAvatarMessageLike {
  kind?: string;
  at?: number;
  ts?: number;
  tool?: { ok?: boolean; status?: string; name?: string };
  relay?: unknown;
}

export interface BotStatusAvatarInput {
  avatarUrl?: string | null;
  statusAvatars?: BotStatusAvatars | null;
  busy?: boolean;
  activity?: string;
  waitingForTeammates?: boolean;
  turnStartedAt?: number | null;
  tasks?: ReadonlyArray<BotStatusAvatarTaskLike> | null;
  messages?: ReadonlyArray<BotStatusAvatarMessageLike> | null;
}

export interface ResolveBotStatusAvatarOptions {
  now?: number;
  boredAfterMs?: number;
  afkAfterMs?: number;
  lastActiveAt?: number | null;
  forceStatusKey?: BotStatusAvatarKey | null;
  hasActiveHandoff?: boolean;
  toolRunning?: boolean;
}

export interface ResolvedBotStatusAvatar {
  statusKey: BotStatusAvatarKey;
  matchedKey: BotStatusAvatarKey | "avatarUrl" | null;
  url: string | null;
}

const FALLBACK_CHAIN: Record<BotStatusAvatarKey, readonly BotStatusAvatarKey[]> = {
  idle: ["idle"],
  working: ["working", "busy", "idle"],
  busy: ["busy", "working", "idle"],
  handoff: ["handoff", "busy", "idle"],
  bored: ["bored", "idle"],
  afk: ["afk", "bored", "idle"],
  alerting: ["alerting", "busy", "idle"],
};

function mapExplicitState(explicitState: string | null | undefined): BotStatusAvatarKey | null {
  if (!explicitState) return null;
  switch (explicitState) {
    case "afk":
    case "sleeping":
    case "powering-down":
      return "afk";
    case "alerting":
      return "alerting";
    case "handoff":
      return "handoff";
    case "working":
      return "working";
    case "busy":
    case "thinking":
    case "loading":
    case "searching":
    case "writing":
    case "sending":
    case "uploading":
      return "busy";
    case "bored":
    case "drowsy":
      return "bored";
    default:
      return null;
  }
}

export function resolveBotLastActiveAt(
  bot: BotStatusAvatarInput,
  explicitLastActiveAt?: number | null,
): number | null {
  let latest: number | null = null;
  const consider = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      if (latest === null || value > latest) latest = value;
    }
  };
  consider(explicitLastActiveAt);
  consider(bot.turnStartedAt);
  if (Array.isArray(bot.tasks)) {
    for (const task of bot.tasks) {
      consider(task.updatedAt);
      consider(task.turnStartedAt);
      consider(task.createdAt);
    }
  }
  if (Array.isArray(bot.messages)) {
    for (let i = bot.messages.length - 1; i >= 0; i--) {
      const msg = bot.messages[i];
      if (!msg) continue;
      consider(msg.at);
      consider(msg.ts);
      if (latest !== null) break;
    }
  }
  return latest;
}

function hasRunningHandoffMessage(messages: ReadonlyArray<BotStatusAvatarMessageLike> | null | undefined): boolean {
  if (!messages?.length) return false;
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 8); i--) {
    const msg = messages[i];
    if (!msg || msg.kind !== "activity") continue;
    const running = msg.tool?.status === "running" || msg.tool?.ok === undefined;
    if (!running) continue;
    if (msg.relay || msg.tool?.name === "coordinate_bots") return true;
  }
  return false;
}

function hasRunningToolMessage(messages: ReadonlyArray<BotStatusAvatarMessageLike> | null | undefined): boolean {
  if (!messages?.length) return false;
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 8); i--) {
    const msg = messages[i];
    if (!msg || msg.kind !== "activity" || !msg.tool) continue;
    if (msg.tool.status === "running") return true;
  }
  return false;
}

export function resolveBotStatusKey(
  bot: BotStatusAvatarInput,
  explicitState?: string | null,
  options?: ResolveBotStatusAvatarOptions,
): BotStatusAvatarKey {
  if (isBotStatusAvatarKey(options?.forceStatusKey)) {
    return options.forceStatusKey;
  }

  const mappedExplicit = mapExplicitState(explicitState);
  if (mappedExplicit) return mappedExplicit;

  const now = options?.now ?? Date.now();
  const boredAfterMs = options?.boredAfterMs ?? STATUS_AVATAR_BORED_AFTER_MS;
  const afkAfterMs = options?.afkAfterMs ?? STATUS_AVATAR_AFK_AFTER_MS;

  const activeHandoff = Boolean(
    options?.hasActiveHandoff ||
    bot.waitingForTeammates ||
    bot.tasks?.some((task) => task.waitingForTeammates) ||
    hasRunningHandoffMessage(bot.messages),
  );
  if (activeHandoff) return "handoff";

  const workingTool = Boolean(
    options?.toolRunning ||
    bot.activity === "working" ||
    bot.tasks?.some((task) => task.activity === "working") ||
    hasRunningToolMessage(bot.messages),
  );
  if (workingTool) return "working";

  const isBusy = Boolean(bot.busy || bot.tasks?.some((task) => task.busy));
  if (isBusy) return "busy";

  const last = Array.isArray(bot.messages)
    ? lastNonReceipt(bot.messages as ReadonlyArray<{ kind: string; tool?: { ok?: boolean } }>)
    : undefined;
  const alerting = Boolean(
    bot.activity === "waiting-on-you" ||
    bot.activity === "dead" ||
    bot.tasks?.some((task) => task.activity === "waiting-on-you" || task.activity === "dead") ||
    (last?.kind === "activity" && last.tool?.ok === false),
  );
  if (alerting) return "alerting";

  const snoozedAll = Boolean(
    bot.activity === "no-signal" ||
    (Array.isArray(bot.tasks) &&
      bot.tasks.length > 0 &&
      bot.tasks.every((task) => typeof task.snoozedUntil === "number" && (task.snoozedUntil === 0 || task.snoozedUntil > now))),
  );
  if (snoozedAll) return "afk";

  const lastActiveAt = resolveBotLastActiveAt(bot, options?.lastActiveAt);
  if (lastActiveAt !== null) {
    const idleMs = Math.max(0, now - lastActiveAt);
    if (idleMs >= afkAfterMs) return "afk";
    if (idleMs >= boredAfterMs) return "bored";
  }

  return "idle";
}

export function resolveBotStatusAvatar(
  bot: BotStatusAvatarInput,
  explicitState?: string | null,
  options?: ResolveBotStatusAvatarOptions,
): ResolvedBotStatusAvatar {
  const statusKey = resolveBotStatusKey(bot, explicitState, options);
  const statusAvatars = sanitizeBotStatusAvatars(bot.statusAvatars);
  const primary = botAvatarUrlSchema.safeParse(bot.avatarUrl).data ?? null;

  if (statusAvatars) {
    for (const candidateKey of FALLBACK_CHAIN[statusKey]) {
      const candidateUrl = statusAvatars[candidateKey];
      if (candidateUrl) {
        return { statusKey, matchedKey: candidateKey, url: candidateUrl };
      }
    }
  }

  if (primary) {
    return { statusKey, matchedKey: "avatarUrl", url: primary };
  }

  return { statusKey, matchedKey: null, url: null };
}

export function hasConfiguredStatusAvatars(statusAvatars: BotStatusAvatars | null | undefined): boolean {
  return Boolean(sanitizeBotStatusAvatars(statusAvatars));
}

// Single shared low-frequency clock for idle -> bored -> afk transitions (zero per-avatar timers).
const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeClock(listener: () => void): () => void {
  if (clockListeners.size === 0) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const fn of clockListeners) fn();
    }, STATUS_AVATAR_TICK_MS);
  }
  clockListeners.add(listener);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

function noopSubscribe(): () => void {
  return () => {};
}

export function useStatusAvatarNow(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? subscribeClock : noopSubscribe,
    () => (enabled ? clockNow : 0),
    () => 0,
  );
}

// Warm browser image cache once per status avatar URL to prevent flicker on state transitions.
const preloadedUrls = new Set<string>();
const MAX_PRELOADED_URLS = 256;

export function preloadStatusAvatars(statusAvatars: BotStatusAvatars | null | undefined): void {
  if (typeof Image === "undefined" || !statusAvatars) return;
  for (const key of BOT_STATUS_AVATAR_KEYS) {
    const url = statusAvatars[key];
    if (!url || preloadedUrls.has(url)) continue;
    if (preloadedUrls.size >= MAX_PRELOADED_URLS) {
      const first = preloadedUrls.values().next().value;
      if (first) preloadedUrls.delete(first);
    }
    preloadedUrls.add(url);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
    } catch {
      // Ignore preload errors in non-browser runtimes.
    }
  }
}
