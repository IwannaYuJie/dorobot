import { signInOutcome } from "../../shared/sign-in-request.ts";
import { levelWithin } from "../../shared/approval-mode.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { answeredByPerson } from "../cloud-lending.ts";
import type { ComposedTurn, HandoffView } from "../coordinator.ts";
import { workOrigin } from "../peer-provenance.ts";
import { personKey, type OwnServer } from "../person-key.ts";
import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import type { WaitRecord } from "../waits.ts";

const id = z.string().regex(/^[\w-]{1,160}$/);
const instant = z.number().int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const rootSchema = z.object({
  rootId: id, botId: id, threadId: id, messageId: id, person: z.string().regex(/^p_[\w-]{22}$/),
  at: instant, owner: digest, message: digest, device: z.string().regex(/^p_[\w-]{22}$/),
}).strict();
const waitSchema = z.object({
  waitId: id, rootId: id, expiresAt: instant.nullable(), prompt: digest, condition: digest,
  runId: z.string().uuid().optional(), claimed: id.optional(),
}).strict();
const state = z.object({ v: z.literal(1), roots: z.array(rootSchema), waits: z.array(waitSchema) }).strict();
export type OwnerMessages = readonly Message[] | ((threadId: string, messageId: string) => Message | null);
type Root = z.infer<typeof rootSchema>;
type Binding = z.infer<typeof waitSchema>;
export type DeviceSource = "direct" | "resume" | "restart" | "card" | "handoff" | "wait" | "routine" | "unknown";
export type DeviceTurn = { nodeId: string; source: DeviceSource; proactive: boolean; identity?: string; local?: boolean; waitId?: string };
type Run = Pick<RoutineRun, "id" | "botId" | "threadId" | "resultsThreadId" | "webhookId" | "routineId" | "deliveryId" | "triggerSource" | "eventSource" | "prompt" | "status" | "runOn" | "target" | "attachments" | "routineName">;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ownerKey = (own: NonNullable<OwnServer>) => hash(own.admin ? personKey({ id: "", email: own.admin }) : "paired");
export const KEEP_WORK_MS = 30 * 86_400_000;
export const freshWork = (at: number, now: number) => at <= now && now - at < KEEP_WORK_MS;
const waitExpired = (expiresAt: number | null, now: number) => expiresAt !== null && expiresAt <= now;
export const ownerContinuations = () => process.env.DORO_OWNER_CONTINUATIONS !== "0";

export function proactiveWork(node?: HandoffView, root?: HandoffView): boolean {
  return Boolean(node?.proactiveOrigin || node?.proactiveExecutor || root?.proactiveOrigin || root?.proactiveExecutor);
}

export function validNode(node: HandoffView | undefined, turn: { botId: string; threadId: string }): node is HandoffView {
  return !!node && !node.groupId && node.botId === turn.botId && node.threadId === turn.threadId &&
    node.mode === "work" && !node.stoppedBy && (node.status === "running" || node.status === "source");
}

export function resumeSource(node: HandoffView, composed: ComposedTurn, lines: readonly Message[], owner: (person?: string) => boolean,
  answerer: (card: NonNullable<Message["card"]>) => string | undefined = c => c.answeredBy?.kind === "session" ? c.answeredBy.person : undefined): DeviceSource {
  if (proactiveWork(node) || node.mode !== "work" || node.groupId || node.status !== "running" || node.stoppedBy) return "unknown";
  switch (composed.turn) {
    case "resume": return composed.hasReports ? "resume" : "unknown";
    case "rerun": return node.restart === "rerun" ? "restart" : "unknown";
    case "answered": {
      if (!node.answer) return "unknown";
      if (node.answeredBy) {
        return node.parentId && node.answeredBy.kind === "bot" && node.answeredBy.lends === true ? "handoff" : "unknown";
      }
      const question = `needs-input-${node.id}-${node.executions - 1}`;
      const answered = lines.some(({ id, card, secret, signIn, connector }) => {
        const linked = composed.answerCards?.includes(id);
        if (card) return (card.requestId === question || linked) &&
          !card.expired && !card.dismissed && !card.autoApplied && answeredByPerson(card) &&
          (!card.answeredBy || card.answeredBy.kind === "session") && owner(answerer(card));
        if (!linked) return false;
        if (secret) return !secret.stopped && !secret.superseded && (secret.provided || secret.dismissed);
        if (signIn) return !signIn.stopped && !signIn.superseded && !signIn.answeredInChat && !!signInOutcome(signIn);
        return connector && !connector.stopped && !connector.superseded && !connector.dismissed && connector.status === "connected";
      });
      return answered ? "card" : "unknown";
    }
    default: return node.parentId && composed.turn === "first" ? "handoff" : "unknown";
  }
}

export function cleanOwnerHistory(lines: readonly Message[], owner: (person?: string) => boolean,
  report: (routineId: string) => boolean, answer: (card: NonNullable<Message["card"]>) => string | undefined, allowIncidents = false): boolean {
  return lines.every(line => {
    if (line.webhookPost || line.relayed || line.relay || line.via === "api" || line.fromApp || (line.peerAsk && !(allowIncidents && line.peerAsk.incident))) return false;
    if (line.role === "user" && (line.sender && !owner(line.sender.id) || !line.sender && line.steered)) return false;
    const routine = line.automation?.routineId ?? (line.kind === "routine.run" ? line.routineRun?.routineId : undefined);
    if (routine && !report(routine)) return false;
    const card = line.card;
    if (!card || !answeredByPerson(card)) return true;
    return (!card.answeredBy || card.answeredBy.kind === "session") && owner(answer(card));
  });
}

function waitCondition(wait: WaitRecord) {
  const condition = { ...wait.condition };
  if ("sawBusy" in condition) condition.sawBusy = false;
  if ("sawText" in condition) condition.sawText = false;
  return hash([wait.createdAt, condition]);
}
export const waitPrompt = (wait: WaitRecord) => `[Wait finished: ${wait.label}] ${wait.followUp}`;

/** Only the local host writes this ledger. Child records never create, renew or modify a root. */
export class OwnerTasks {
  readonly #file: string;
  readonly #now: () => number;
  #roots = new Map<string, Root>();
  #waits = new Map<string, Binding>();
  reason(rootId: string, admins: ReadonlySet<string>) {
    const r = this.#roots.get(rootId);
    return !r ? "unproven" : !admins.has(r.device) ? "revoked" : "expired";
  }

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    try {
      const loaded = state.parse(JSON.parse(readFileSync(file, "utf8")));
      const roots = new Map(loaded.roots.map(r => [r.rootId, r]));
      const waits = new Map(loaded.waits.map(w => [w.waitId, w]));
      if (roots.size !== loaded.roots.length || waits.size !== loaded.waits.length) return;
      this.#roots = roots;
      this.#waits = waits;
    } catch { /* Missing or incomplete evidence grants nothing. */ }
  }

  #hasActiveWait(rootId: string, now: number) {
    for (const w of this.#waits.values()) if (w.rootId === rootId && !waitExpired(w.expiresAt, now)) return true;
    return false;
  }

  hasWaitForRoot(rootId: string) { return this.#hasActiveWait(rootId, this.#now()); }

  #current(root: Root, now: number) {
    return freshWork(root.at, now) || this.#hasActiveWait(root.rootId, now);
  }

  #save() {
    const now = this.#now();
    for (const [key, w] of this.#waits) if (!w.runId && waitExpired(w.expiresAt, now)) this.#waits.delete(key);
    for (const [key, r] of this.#roots) if (!this.#current(r, now)) this.#roots.delete(key);
    for (const key of this.#roots.keys()) {
      if (this.#roots.size <= 20_000) break;
      if (!this.#hasActiveWait(key, now)) this.#roots.delete(key);
    }
    for (const [key, w] of this.#waits) if (!this.#roots.has(w.rootId)) this.#waits.delete(key);
    writeFileAtomic(this.#file, JSON.stringify({ v: 1, roots: [...this.#roots.values()], waits: [...this.#waits.values()] }), { mode: 0o600 });
  }

  record(node: HandoffView, message: Message, own: NonNullable<OwnServer>, admins: ReadonlySet<string>, device: string): boolean {
    const person = message.sender?.id;
    if (!ownerContinuations() || !admins.has(device) || !person || !admins.has(person) || node.parentId || node.id !== node.rootId ||
      node.status !== "source" || !validNode(node, node) || proactiveWork(node) || node.origin?.kind !== "user" ||
      this.#roots.has(node.id) || workOrigin(message).kind !== "user" || message.requestCancelled || message.fromApp || message.relay) return false;
    const r = rootSchema.safeParse({ rootId: node.id, threadId: node.threadId, botId: node.botId, at: node.createdAt,
      person, device, owner: ownerKey(own), messageId: message.id, message: hash(message.text) });
    if (!r.success || !freshWork(node.createdAt, this.#now())) return false;
    this.#roots.set(node.id, r.data);
    try { this.#save(); return true; }
    catch { this.#roots.delete(node.id); console.warn("[owner-tasks] root save failed"); return false; }
  }

  lookup(rootId: string, own: OwnServer, admins: ReadonlySet<string>, lines: OwnerMessages) {
    const root = this.#roots.get(rootId);
    if (!ownerContinuations() || !own || !root || !this.#current(root, this.#now()) ||
      !admins.has(root.person) || !admins.has(root.device) || root.owner !== ownerKey(own)) return;
    const message = typeof lines === "function" ? lines(root.threadId, root.messageId) : lines.find(m => m.id === root.messageId);
    if (!message || message.requestCancelled || message.sender?.id !== root.person || message.relay || message.fromApp ||
      workOrigin(message).kind !== "user" || hash(message.text) !== root.message) return;
    return root;
  }

  restore(node: HandoffView, own: OwnServer, admins: ReadonlySet<string>, lines: OwnerMessages) {
    const root = this.lookup(node.id, own, admins, lines);
    if (!root || node.parentId || node.rootId !== node.id || node.createdAt !== root.at || node.origin?.kind !== "user" ||
      node.botId !== root.botId || node.threadId !== root.threadId || node.stoppedBy || proactiveWork(node) ||
      node.groupId || node.mode !== "work" || !["source", "running", "waiting", "resume", "queued"].includes(node.status)) return;
    return root;
  }

  reserve(rootId: string, wait: WaitRecord): boolean {
    const root = this.#roots.get(rootId);
    if (!ownerContinuations() || !root || !freshWork(root.at, this.#now()) || this.#waits.has(wait.id) || !wait.followUp ||
      wait.assignmentId || wait.botId !== root.botId || wait.threadId !== root.threadId || waitExpired(wait.expiresAt, this.#now())) return false;
    this.#waits.set(wait.id, waitSchema.parse({ waitId: wait.id, rootId, expiresAt: wait.expiresAt,
      prompt: hash([wait.label, waitPrompt(wait)]), condition: waitCondition(wait) }));
    try { this.#save(); return true; } catch { this.#waits.delete(wait.id); return false; }
  }

  forgetThread(threadId: string) {
    for (const [id, root] of this.#roots) if (root.threadId === threadId) {
      this.#roots.delete(id);
    }
    this.#save();
  }

  cancel(waitId: string) {
    if (this.#waits.delete(waitId)) this.#save();
  }

  /** Reserve the run id before enqueue. A retry after either write uses the same delivery and run. */
  prepare(wait: WaitRecord): string | null | undefined {
    const w = this.#waits.get(wait.id);
    if (!w) return undefined;
    const root = this.#roots.get(w.rootId);
    if (!root || wait.assignmentId || wait.ending?.status !== "fired" || w.expiresAt !== wait.expiresAt ||
      waitExpired(w.expiresAt, this.#now()) || !this.#current(root, this.#now()) || root.botId !== wait.botId || root.threadId !== wait.threadId ||
      w.prompt !== hash([wait.label, waitPrompt(wait)]) || w.condition !== waitCondition(wait)) return null;
    if (w.runId) return w.claimed ? null : w.runId;
    const runId = randomUUID();
    this.#waits.set(wait.id, { ...w, runId });
    try { this.#save(); } catch (error) { this.#waits.set(wait.id, w); throw error; }
    return runId;
  }

  original(waitId: string) { return this.#waits.get(waitId)?.rootId; }
  bound(waitId?: string) { return !!waitId && this.#waits.has(waitId); }

  match(run: Run | null | undefined) {
    const w = run?.deliveryId && this.#waits.get(run.deliveryId);
    if (!run || !w || !w.runId || w.runId !== run.id || run.target !== "bot" || run.runOn !== "maus" ||
      run.triggerSource !== "webhook" || run.eventSource !== "wait" || run.webhookId !== `wait:${w.waitId}` ||
      run.routineId !== run.webhookId || run.attachments?.length || w.prompt !== hash([run.routineName, run.prompt])) return;
    const root = this.#roots.get(w.rootId);
    if (root && root.botId === run.botId && root.threadId === run.threadId && root.threadId === run.resultsThreadId) return w;
  }

  claim(run: Run, generation: string) {
    const w = this.match(run);
    if (!ownerContinuations() || !w || w.claimed || waitExpired(w.expiresAt, this.#now()) || run.status !== "running") return;
    const claimed = { ...w, claimed: generation };
    this.#waits.set(w.waitId, claimed);
    try { this.#save(); return claimed; } catch { this.#waits.set(w.waitId, w); return; }
  }

  report(routineId: string, threadId: string) {
    const w = this.#waits.get(routineId.slice(5));
    return !!w?.claimed && routineId === `wait:${w.waitId}` && this.#roots.get(w.rootId)?.threadId === threadId;
  }
}

type ActiveRequest = {
  generation: string; generations: ReadonlySet<string>; stopped?: boolean;
  automation?: RoutineRun["triggerSource"]; messageId?: string; device?: DeviceTurn;
};
type Turn = { botId: string; threadId: string; generation: string; externalRuntime?: unknown; roomHandoffId?: string };
export function deviceRefusal(turn: Turn, request: ActiveRequest | undefined, active: string | undefined, node?: HandoffView, root?: HandoffView) {
  const device = request?.device;
  if (device?.proactive || proactiveWork(node, root)) return "proactive";
  if (turn.externalRuntime || request?.automation === "api") return "outside";
  if (!device || !request || request.stopped || request.generation !== turn.generation ||
    active !== turn.generation || !request.generations.has(turn.generation)) return "inactive";
  if (!validNode(node, turn) || node.id !== device.nodeId || (turn.roomHandoffId && turn.roomHandoffId !== node.id) ||
    !root || node.rootId !== root.id || root.rootId !== root.id || root.parentId || root.groupId || root.stoppedBy ||
    !["running", "source", "waiting", "resume", "queued"].includes(root.status)) return "invalid-node";
  if (device.source === "unknown") return "unknown-source";
  if (request.automation === "webhook" && !device.waitId) return "outside";
  if (request.automation && !device.waitId && device.source !== "routine") return "outside";
  return null;
}

export const managementSource = (device?: DeviceTurn) =>
  !!device && !device.proactive && !device.waitId && (device.source === "direct" || device.source === "routine");

export function ownerDenial(reason: string, online: boolean): string {
  const detail: Record<string, string> = {
    "revoked": "原设备授权已撤销。",
    "unproven": "无法验证原始主人请求。",
    "unknown-source": "当前请求没有可验证的主人来源。",
    "unproven-hop": "这次派单没有继承共享电脑权限。",
    "outside": "外部来源不能操作主人的共享电脑。",
    "proactive": "主动任务没有共享电脑权限。",
  };
  if (Object.hasOwn(detail, reason)) return detail[reason];
  if (["expired", "inactive", "invalid-node", "invalid-wait"].includes(reason)) return "原任务授权已失效，请停止这次设备操作。";
  return online ? "共享电脑在线，但本轮来源不符合原任务授权，请停止这次操作。" : "本轮来源不符合原任务授权，暂时无法使用共享电脑。";
}

export function checkedChain(
  node: HandoffView, root: HandoffView, person: string,
  deps: {
    node(id: string): HandoffView | undefined;
    handed(id: string): { person?: string; lends?: boolean } | undefined;
    eligible(node: HandoffView): boolean;
  },
): string | null {
  let child = node;
  for (let depth = 0; depth <= 32; depth++) {
    if (child.rootId !== root.id || child.groupId || child.mode !== "work" || child.stoppedBy || proactiveWork(child) ||
        !["source", "running", "resume", "waiting", "queued"].includes(child.status) || !deps.eligible(child)) return "invalid-node";
    if (child.id === root.id) return child.parentId ? "invalid-node" : null;
    const hop = deps.handed(child.id);
    if (!hop?.lends || hop.person !== person) return "unproven-hop";
    const parent = child.parentId && deps.node(child.parentId);
    if (!parent || parent.id !== child.parentId || parent.botId === child.botId && parent.threadId === child.threadId ||
        (parent.level && child.level && !levelWithin(child.level, parent.level))) return "unproven-hop";
    child = parent;
  }
  return "unproven-hop";
}
