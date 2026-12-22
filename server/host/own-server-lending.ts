// Self-hosted single-owner unattended lending: allows owner-authored routines (schedule / startup / owner-started manual)
// and work handed on by turns that can themselves use the owner's lent Mac, while strictly refusing webhooks, API triggers,
// relayed messages, rooms, consult/notify handoffs, and threads opened or tainted by others.
import { readFileSync } from "node:fs";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { cloudHomeLendingRefusal, type CloudLendingTurn } from "../cloud-lending.ts";
import { OUTSIDE, type WorkOrigin } from "../peer-provenance.ts";
import { OWN_SERVER_LENDER, personKey, type OwnServer } from "../person-key.ts";
import { desktopLendingTurn, NOT_THE_OWNER, type DesktopLine } from "../phones/owner.ts";
import type { SessionRecord } from "../sessions.ts";

export const HANDED_ROUTINE_LENDING_FILE = "handed-routine-lending.json";

export const OWN_SERVER_LENDING_DENIED_SAY =
  "Mac 在线，但这次运行不是由主人消息触发的，无权使用。不要重试，也不要建复查任务，直接告诉主人。";

export const OWN_SERVER_LENDING_DENIED_POST =
  "这次运行不是由主人消息触发的，无权使用主人的共享电脑。不要重试，也不要建复查任务，直接告诉主人。";

const WORK = /^[\w-]{1,128}$/;
const KEEP_MS = 30 * 24 * 60 * 60_000;
const MAX_ENTRIES = 20_000;

const routineLendingFileSchema = z.object({
  v: z.literal(1),
  work: z.record(z.string().regex(WORK), z.object({ at: z.number().int().nonnegative() })),
});

/** Separate persistence for routine-originated hand-off lending flags so rolling back never breaks handed-people.json. */
export class HandedRoutineLending {
  readonly #file: string;
  readonly #now: () => number;
  readonly #work = new Map<string, { at: number }>();

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    try {
      const parsed = routineLendingFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) {
        for (const [id, entry] of Object.entries(parsed.data.work)) this.#work.set(id, entry);
      }
    } catch {
      // none yet, or unreadable: fails closed
    }
  }

  record(workId: string): void {
    if (!WORK.test(workId) || this.#work.has(workId)) return;
    const now = this.#now();
    this.#work.set(workId, { at: now });
    for (const [id, entry] of this.#work) if (now - entry.at > KEEP_MS) this.#work.delete(id);
    while (this.#work.size > MAX_ENTRIES) this.#work.delete(this.#work.keys().next().value!);
    try {
      writeFileAtomic(this.#file, `${JSON.stringify({ v: 1, work: Object.fromEntries(this.#work) })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`handed routine lending: could not save ${this.#file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  has(workId: string): boolean {
    const entry = this.#work.get(workId), now = this.#now();
    return !!entry && entry.at <= now && now - entry.at < KEEP_MS;
  }

  /** Only attaches `lends: true` to an outside origin when recorded for this exact workId; never trusts inherited flags. */
  applyOrigin(origin: WorkOrigin, workId: string): WorkOrigin {
    if (origin.kind !== "outside") return origin;
    return this.has(workId) ? { kind: "outside", lends: true } : OUTSIDE;
  }
}

export type OwnServerSession = Pick<SessionRecord, "id" | "email" | "scopes" | "owner" | "teamRole" | "token">;

/** Full-access owner person keys on a single-owner self-hosted server (never guests, script tokens, or other emails). */
export function ownServerAdminPersons(own: NonNullable<OwnServer>, sessions: readonly OwnServerSession[]): Set<string> {
  const keys = new Set<string>();
  if (own.admin !== null) keys.add(personKey({ id: "", email: own.admin }));
  for (const session of sessions) {
    if (session.owner || session.teamRole || session.token || !session.scopes.includes("admin")) continue;
    const email = session.email?.trim().toLowerCase();
    if (!email || own.admin === null || email === own.admin) keys.add(personKey(session));
  }
  return keys;
}

export type OwnServerTurnLine = DesktopLine & { via?: string };
export type OwnServerBaseTurn = Omit<CloudLendingTurn, "ownerPerson" | "reportsFromOthers" | "thread"> & {
  thread: readonly OwnServerTurnLine[];
};

export interface OwnServerPrincipalInput {
  own: OwnServer;
  inRoom: boolean;
  baseTurn: OwnServerBaseTurn;
  sessions: () => readonly OwnServerSession[];
  originIsUser: () => boolean;
  ownerWrote: (routineId: string) => boolean;
}

export interface OwnServerPrincipalResult {
  principal: string | null;
  reason: string;
}

/** Unattended fallback for self-hosted single-owner servers after direct human provenRequestPerson returns null. */
export function resolveOwnServerUnattendedPrincipal(input: OwnServerPrincipalInput): OwnServerPrincipalResult {
  const { own, inRoom, baseTurn } = input;
  if (!own) return { principal: null, reason: "no-own-server" };
  if (inRoom) return { principal: null, reason: "room" };
  const request = baseTurn.request;
  if (!request || request.stopped || !request.generations.has(baseTurn.generation)) {
    return { principal: null, reason: "unproven" };
  }
  if (request.automation === "webhook" || request.automation === "api") {
    return { principal: null, reason: `automation-${request.automation}` };
  }
  // When direct provenRequestPerson already returned null, a non-automation turn is only eligible if it is a recorded lending hand-off.
  if (request.automation === undefined && request.origin?.lends !== true) {
    return { principal: null, reason: "not-owner" };
  }
  // Sanitize API-injected user lines alongside relayed lines so they never pass as owner lines.
  const sanitizedThread: DesktopLine[] = baseTurn.thread.map((line) =>
    line.role === "user" && line.via === "api" ? { ...line, peerAsk: undefined, sender: { id: NOT_THE_OWNER } } : line,
  );
  const admins = ownServerAdminPersons(own, input.sessions());
  const adapted = desktopLendingTurn({ ...baseTurn, ownerPerson: () => false, thread: sanitizedThread }, {
    adminPersons: () => admins,
    originIsUser: input.originIsUser,
    ownerWrote: input.ownerWrote,
  });
  const lending: CloudLendingTurn = {
    ...adapted,
    // Keep botOpened intact so handing into a thread opened by an unproven/foreign hand-off is refused.
    botOpened: baseTurn.botOpened,
    routineRun: () => {
      const run = adapted.routineRun();
      if (!run) return null;
      if (run.triggerSource === "api") return { ...run, ownerStarted: false };
      return run;
    },
  };
  const refusal = cloudHomeLendingRefusal(lending);
  if (refusal !== null) return { principal: null, reason: refusal };
  const reason = request.automation !== undefined
    ? `routine-${request.automation}`
    : request.origin?.kind === "user" ? "handed-user" : "handed-routine";
  return { principal: OWN_SERVER_LENDER, reason };
}

export function ownServerSharedComputersGetOverlay(input: {
  cloudHome: boolean;
  own: OwnServer;
  principal: string | null;
  ownerComputersOnline: boolean;
}): { unavailable: string; say: string } | null {
  if (input.cloudHome || input.own === null) return null;
  if (input.principal === OWN_SERVER_LENDER || !input.ownerComputersOnline) return null;
  return { unavailable: OWN_SERVER_LENDING_DENIED_SAY, say: OWN_SERVER_LENDING_DENIED_SAY };
}

export function ownServerSharedComputersPostRefusal(input: {
  cloudHome: boolean;
  own: OwnServer;
  principal: string | null;
  ownerComputersOnline: boolean;
}): string | null {
  if (input.cloudHome || input.own === null || input.principal === OWN_SERVER_LENDER) return null;
  return input.ownerComputersOnline ? OWN_SERVER_LENDING_DENIED_SAY : OWN_SERVER_LENDING_DENIED_POST;
}
