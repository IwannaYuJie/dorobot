import type { IncomingMessage } from "node:http";
import { fromBrowser, isLoopbackHost, isProxied } from "./request-auth.ts";

const STRICT_LOOPBACK_PEER = /^(?:127\.|::1$|::ffff:127\.)/;

export interface BusyBotSource {
  id: string;
  name: string;
  busy?: boolean;
  tasks?: ReadonlyArray<{ busy?: boolean }>;
}

export interface BusyGroupSource {
  id: string;
  name: string;
  busyBotId?: string | null;
}

export interface BusyBotSummary {
  id: string;
  name: string;
}

export interface BusyBotsPayload {
  ok: true;
  idle: boolean;
  busyCount: number;
  busyBots: BusyBotSummary[];
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Strictly allows only direct local loopback non-browser callers (e.g. curl from
 * local cutover scripts). Rejects remote TCP peers, IPC/proxy sockets, reverse-proxy
 * headers, non-loopback Host headers, and browser cross-site probes.
 */
export function isStrictLoopbackRequest(req: IncomingMessage): boolean {
  const peer = req.socket?.remoteAddress;
  if (typeof peer !== "string" || !STRICT_LOOPBACK_PEER.test(peer)) return false;
  if (isProxied(req)) return false;
  if (!isLoopbackHost(firstHeader(req.headers.host))) return false;
  if (fromBrowser(req)) return false;
  return true;
}

export function collectBusyBots(input: {
  bots: readonly BusyBotSource[];
  groups?: readonly BusyGroupSource[];
  isBotActive?: (botId: string) => boolean;
}): BusyBotSummary[] {
  const byId = new Map<string, BusyBotSummary>();
  const botsById = new Map<string, BusyBotSource>();

  for (const bot of input.bots) {
    botsById.set(bot.id, bot);
    const hasBusyTask = Boolean(bot.tasks?.some((task) => task.busy));
    const hasActiveTurn = Boolean(input.isBotActive?.(bot.id));
    if (bot.busy || hasBusyTask || hasActiveTurn) {
      byId.set(bot.id, { id: bot.id, name: bot.name });
    }
  }

  for (const group of input.groups ?? []) {
    const speakerId = group.busyBotId;
    if (!speakerId || byId.has(speakerId)) continue;
    const bot = botsById.get(speakerId);
    byId.set(speakerId, { id: speakerId, name: bot?.name ?? group.name });
  }

  return [...byId.values()];
}

export function buildBusyBotsPayload(input: {
  bots: readonly BusyBotSource[];
  groups?: readonly BusyGroupSource[];
  isBotActive?: (botId: string) => boolean;
}): BusyBotsPayload {
  const busyBots = collectBusyBots(input);
  return {
    ok: true,
    idle: busyBots.length === 0,
    busyCount: busyBots.length,
    busyBots,
  };
}
