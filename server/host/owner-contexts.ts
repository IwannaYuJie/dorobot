import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { APPROVAL_MODES, levelWithin } from "../../shared/approval-mode.ts";
import type { HandoffView } from "../coordinator.ts";
import { writeFileAtomic } from "../atomic.ts";
import { chiefLevel } from "../chief-level.ts";
import type { BotRecord, Message } from "../store.ts";
import type { RoutineRun } from "../routines.ts";
import { freshWork, ownerContinuations } from "./owner-tasks.ts";

export const ownerContextsEnabled = () => process.env.DORO_OWNER_CONTEXTS !== "0" && ownerContinuations();
export function pinnedChief(bot: BotRecord | null | undefined, threadId: string) {
  return !!bot && !bot.hidden && chiefLevel(bot) && bot.singleWindowMode === true && bot.pinnedMainThreadId === threadId;
}

const key = z.string().min(1).max(200);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const instant = z.number().int().nonnegative();
const boundary = z.object({
  lane: z.enum(["owner", "local", "external", "fresh"]), first: key.optional(), mixed: z.boolean(), external: z.literal(true).optional(),
});
const fact = z.object({
  at: instant, threadId: key, source: key, fingerprint: digest, author: digest.optional(), root: key.optional(),
});
const origin = z.object({
  at: instant, threadId: key, botId: key, author: digest, fingerprint: digest,
  level: z.enum(APPROVAL_MODES), pinned: z.boolean(),
});
const schema = z.object({
  v: z.literal(2),
  origins: z.array(z.tuple([key, origin])).default([]),
  contexts: z.array(z.tuple([key, boundary])),
  blocked: z.array(z.tuple([key, instant])),
  runs: z.array(z.tuple([key, fact])),
});
type Boundary = z.infer<typeof boundary>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function externalLine(m: Message) {
  return !!(m.webhookPost || m.relayed || m.relay || m.via === "api" || m.fromApp);
}

/** These boundaries select model input only. They never confer identity or authorize an operation. */
export class OwnerContexts {
  private origins = new Map<string, z.infer<typeof origin>>();
  private contexts = new Map<string, Boundary>();
  private blocked = new Map<string, number>();
  private runs = new Map<string, z.infer<typeof fact>>();
  private readonly file: string;
  private healthy = true;
  private readonly keepOrigin?: (rootId: string) => boolean;
  constructor(file: string, keepOrigin?: (rootId: string) => boolean) {
    this.keepOrigin = keepOrigin;
    this.file = file;
    try {
      const state = schema.parse(JSON.parse(readFileSync(file, "utf8")));
      this.origins = new Map(state.origins);
      this.contexts = new Map(state.contexts);
      this.blocked = new Map(state.blocked);
      this.runs = new Map(state.runs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.healthy = false;
    }
  }

  private save() {
    if (!this.healthy) return;
    const now = Date.now();
    for (const [id, at] of this.blocked) if (at <= now && !freshWork(at, now)) this.blocked.delete(id);
    for (const [id, row] of this.runs) if (!freshWork(row.at, now)) this.runs.delete(id);
    for (const [id, row] of this.origins) if (!freshWork(row.at, now) && !this.keepOrigin?.(id)) this.origins.delete(id);
    for (const id of this.origins.keys()) {
      if (this.origins.size <= 20000) break;
      if (!this.keepOrigin?.(id)) this.origins.delete(id);
    }
    while (this.runs.size > 20000) this.runs.delete(this.runs.keys().next().value!);
    try {
      writeFileAtomic(this.file, JSON.stringify({ v: 2, origins: [...this.origins], contexts: [...this.contexts], blocked: [...this.blocked], runs: [...this.runs] }), { mode: 0o600 });
    } catch { this.healthy = false; console.warn("[owner-contexts] save-failed"); }
  }

  inactive(nodeId: string) { return !this.healthy || this.blocked.has(nodeId); }
  denied(nodeId: string) { return this.inactive(nodeId); }
  stop(nodeId: string) {
    this.blocked.set(nodeId, Date.now());
    this.save();
  }
  isolated(threadId: string) { return this.contexts.has(threadId); }

  // Only narrows an independently verified v1 receipt. On its own this record cannot authorize a turn.
  bind(node: HandoffView, person: string, device: string, messageId: string, pinned: boolean) {
    if (this.origins.has(node.id)) return;
    this.origins.set(node.id, { at: node.createdAt, botId: node.botId, threadId: node.threadId,
      author: hash([person, device]), fingerprint: hash([node.id, messageId]), level: node.level ?? "ask", pinned });
    this.save();
  }
  scope(id: string) { return this.origins.get(id); }
  matches(root: HandoffView, proof: { rootId: string; person: string; device: string; messageId: string }) {
    const row = this.origins.get(proof.rootId);
    return !row || row.botId === root.botId && row.threadId === root.threadId &&
      row.author === hash([proof.person, proof.device]) && row.fingerprint === hash([proof.rootId, proof.messageId]) &&
      levelWithin(root.level ?? "ask", row.level);
  }

  routineRoot(id: string) {
    for (const run of this.runs.values()) if (run.root === id && run.author && freshWork(run.at, Date.now())) return true;
    return false;
  }

  ownerRun(run: RoutineRun, rootId?: string): boolean {
    const row = this.runs.get(run.id);
    return this.healthy && !!row?.author && freshWork(row.at, Date.now()) &&
      row.threadId === run.threadId && row.source === (run.triggerSource ?? "unknown") &&
      row.fingerprint === hash([run.botId, run.routineId, run.prompt, run.eventSource, run.deliveryId]) &&
      !!row.root && row.root === rootId;
  }

  run(run: RoutineRun, verifiedAuthor?: string, root?: string) {
    const { id, threadId, triggerSource, routineId, botId, prompt, eventSource, deliveryId } = run;
    if (!threadId || this.runs.has(id)) return;
    this.runs.set(id, { at: Date.now(), threadId, source: triggerSource ?? "unknown",
      fingerprint: hash([botId, routineId, prompt, eventSource, deliveryId]),
      ...(verifiedAuthor ? { author: hash(verifiedAuthor), root } : {}) });
    this.save();
  }

  needsRepair(threadId: string) {
    const row = this.contexts.get(threadId);
    return row?.lane === "external" || ((row?.lane === "owner" || row?.lane === "local") && row.external === true && row.first !== undefined);
  }

  restoreHistory(threadId: string) {
    if (!this.needsRepair(threadId)) return;
    this.contexts.delete(threadId);
    this.save();
  }

  external(threadId: string) {
    const previous = this.contexts.get(threadId);
    if (previous?.lane === "external" && previous.external) return;
    this.contexts.set(threadId, { lane: "external", mixed: true, external: true });
    this.save();
  }

  fresh(threadId: string, nodes: readonly string[]) {
    for (const id of nodes) this.blocked.set(id, Date.now());
    this.contexts.set(threadId, { lane: "fresh", mixed: true });
    this.save();
  }

  enter(threadId: string, owner: boolean | "local", messageId: string, history: readonly Message[], historicallyOutside: boolean) {
    if (!this.healthy) return true;
    if (!owner) {
      this.external(threadId);
      return true;
    }
    const previous = this.contexts.get(threadId);
    const lane = owner === "local" ? "local" : "owner";
    // A legacy mixed flag alone cannot distinguish an ordinary report from external input.
    const reset = (!previous || previous.lane === "external") &&
      (previous?.external === true || historicallyOutside || history.some(externalLine));
    if (reset && !history.some(m => m.id === messageId)) return true;
    const first = reset ? messageId : previous?.external ? previous.first : undefined;
    if (previous?.lane !== lane || previous.first !== first || previous.mixed !== !!first) {
      this.contexts.set(threadId, { lane, mixed: !!first, ...(first ? { first, external: true } : {}) });
      this.save();
    }
    return reset;
  }

  history(threadId: string, messages: Message[]) {
    const context = this.contexts.get(threadId);
    if (!this.healthy || context?.lane === "fresh" || context?.lane === "external") return [];
    const first = context?.external ? context.first : undefined;
    const start = first ? messages.findIndex(m => m.id === first) : 0;
    return start < 0 ? [] : messages.slice(start).filter(m => !externalLine(m));
  }
}
