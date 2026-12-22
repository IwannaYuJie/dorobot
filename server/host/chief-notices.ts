import { failedTurnTool } from "../../shared/failed-turn.ts";
import { admit } from "../admission.ts";
import type { CoordinateBotsCall, Coordinator, HandoffView } from "../coordinator.ts";
import type { PeerDeliveryReceipt } from "../peer-delivery.ts";
import { memoryStopped } from "../engine-memory.ts";
import {
  AUTO_RETRY_LEAD, chiefForBot, INCIDENTS_THREAD_TITLE, OLD_INCIDENTS_THREAD_TITLE, IncidentLedger, incidentChip, incidentContext, incidentText, RETRY_BLOCKED, RETRY_LEAD,
  type Incident, type IncidentKind, type IncidentRetry,
} from "../incidents.ts";
import { buildNotification, type Notification } from "../notify.ts";
import { quoteInNote } from "../peer-provenance.ts";
import { peerName } from "../peer-roster.ts";
import { redactSecretsInText } from "../redact.ts";
import { retriesTeammateThread, type RoutineFailureFacts } from "../routine-recovery.ts";
import { queueSteeredMessage } from "../steer-queue.ts";
import type { BotRecord, Message, Store } from "../store.ts";

type PeerAsk = NonNullable<Message["peerAsk"]>;

type ResumeAction = "resumableCard" | { answers: string };

export function chiefResumeCheck(coordinator: Pick<Coordinator, "runningIn" | "node">, ended: ReadonlySet<HandoffView["status"]>) {
  return (threadId: string, botId: string, chiefId: string, destination: string, action: ResumeAction): boolean => {
    const resumes = (child: HandoffView | undefined) => {
      if (!child?.parentId || child.reply !== "resume") return false;
      const parent = coordinator.node(child.parentId);
      if (!parent || ended.has(parent.status) || parent.groupId || (!parent.parentId && parent.reply === "poll")) return false;
      return parent.botId === chiefId && parent.threadId === destination;
    };
    return action === "resumableCard"
      ? coordinator.runningIn(threadId).some(child => child.botId === botId && !child.goalRunId && child.level === "full" && resumes(child))
      : resumes(coordinator.node(action.answers));
  };
}

export interface ChiefNoticeDeps {
  resumesChief?: ReturnType<typeof chiefResumeCheck>;
  confirmationThread?(chief: BotRecord): string;
  personalTools?(threadId: string): boolean;
  store: Pick<Store, "bots" | "bot" | "tasks" | "taskByThread" | "groupByThread" | "createTask" | "appendMessage" | "messagesFor" | "activePath">;
  assignerOf(threadId: string): unknown;
  /** Who asked, with reply resume, for this thread's newest assignment, and whether it was a question, when it failed (`failedRequester`). */
  failedRequester?(threadId: string): FailedRequest | undefined;
  notify(notification: Notification | null): void;
  threadBusy(botId: string, threadId: string): boolean;
  botAtThreadCapacity(botId: string): boolean;
  groupTurnActive(botId: string): boolean;
  startTurn(botId: string, text: string, opts: { threadId: string; unattended?: boolean; peerAsk: PeerAsk }): Promise<unknown>;
  /** The thread's last run has ended but is still shutting down. */
  threadSettling?(threadId: string): boolean;
  /** The thread waits for a free slot and starts on its own. */
  threadQueued?(botId: string, threadId: string): boolean;
  /** Runs OpenMausBot's automatic retry after the failed turn's own handling is done; the host's next tick by default. */
  schedule?(run: () => void): void;
  /** Starts this thread's request again where it stopped: a continuation of the request the harness recorded, never a line
   * of the person's. Absent: a run stopped for memory with no Chief to retry it is only reported. */
  continueRequest?(botId: string, threadId: string, text: string): Promise<unknown>;
  /** Runs a retry after a run stopped for memory, MEMORY_RETRY_MS later by default, so the machine settles first. */
  later?(run: () => void, ms: number): void;
  /** Security invariant: a read-and-draft run's prompt and reply carry mail and invite text, so its failures and
   * questions never reach a Chief as a notice. */
  quietThread?(botId: string, threadId: string): boolean;
  /** A person's private chat on a Team Cloud: its notices go to that person, never into a Chief's thread the team reads. */
  privateThread?(threadId: string): boolean;
  /** Security invariant: a confined conversation's words never start a Chief's turn at its own level, so its notices go to a person. */
  confined?(threadId: string): boolean;
  /** The language a line about this conversation is written in for its person (server/server-lines.ts). */
  threadLanguage?(threadId: string): string | undefined;
  /** A Team Cloud: a notice reaches a Chief only when the conversation's asks are its person's (a member's private chat
   * is theirs alone), into a notices chat of that person's own. */
  routing?: {
    askedPerson(botId: string, threadId: string): string | null;
    personOf(chief: BotRecord): string | null;
    startedBy(threadId: string): string | undefined;
    open(threadId: string, person: string): void;
  };
}

/** How long a run stopped for memory waits before it starts again; the memory gate then holds it until there is room. */
export const MEMORY_RETRY_MS = 30_000;
export const MEMORY_RETRY_TEXT = "[DoroBot started this again by itself, once: the last run was stopped to free memory on this Cloud. "
  + "Continue the request above from where it stopped and finish it. If the same problem comes back, say exactly what is blocking and stop.]";

/** The bot that asked, with reply resume, for the work this thread's newest assignment was, and whether it asked a question (consult). */
export interface FailedRequest { botId: string; consult: boolean }

/** Who asked for the work this thread's newest assignment was, when that assignment failed. */
export function failedRequester(coordinator: Pick<Coordinator, "inThread" | "node">, threadId: string): FailedRequest | undefined {
  const last = coordinator.inThread(threadId).at(-1);
  const botId = last?.status === "failed" && last.reply === "resume" && last.parentId ? coordinator.node(last.parentId)?.botId : undefined;
  return last && botId ? { botId, consult: last.mode === "consult" } : undefined;
}

/** What retry_thread tells the Chief: a retry of its own failed request comes back to it; any other result stays there. */
export function retriedMessage(name: string, title: string, retried: "request" | "turn"): string {
  return retried === "request"
    ? `${name}'s thread #${title} is running again for your request. You will be woken with its result when it finishes — end your turn now.`
    : `${name}'s thread #${title} is running again. Its result stays in that thread; you are not woken for it — check later with list_threads or session_search if you need to.`;
}

export function createChiefNotices(deps: ChiefNoticeDeps) {
  const { store } = deps;
  const incidentLedger = new IncidentLedger();
  const schedule = deps.schedule ?? ((run: () => void) => { setTimeout(run, 0).unref?.(); });
  const later = deps.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  /** Each thread's last request a run stopped for memory was started again for: once a request. */
  const roomRetries = new Map<string, string>();

  /** A run stopped for memory that no Chief retries starts once more by itself; the person hears only if that one fails too,
   * or can't start. Never a run whose thread someone wrote in since, or that is running or queued again. */
  function retryForRoom(bot: BotRecord, threadId: string, report: (retry?: IncidentRetry) => void): boolean {
    const continueRequest = deps.continueRequest;
    if (!continueRequest) return false;
    const asked = store.activePath(threadId).findLast((line) => line.role === "user")?.id ?? "";
    if (roomRetries.get(threadId) === asked) { report({ retried: true }); return true; }
    roomRetries.set(threadId, asked);
    if (roomRetries.size > 500) roomRetries.delete(roomRetries.keys().next().value!);
    const failedAt = Date.now();
    later(() => {
      if (!store.bot(bot.id) || !store.taskByThread(bot.id, threadId)) return;
      if (store.activePath(threadId).some((line) => line.role === "user" && line.at > failedAt)) return;
      if (deps.threadBusy(bot.id, threadId) || deps.threadQueued?.(bot.id, threadId)) return;
      continueRequest(bot.id, threadId, MEMORY_RETRY_TEXT)
        .catch((error) => report({ notRetried: `its retry could not start (${error instanceof Error ? error.message : String(error)})` }));
    }, MEMORY_RETRY_MS);
    return true;
  }

  /** Why a teammate's stopped thread cannot be retried now, in words a Chief can act on, or null. */
  function retryRefusal(botId: string, threadId: string): string | null {
    const blocked = deps.threadBusy(botId, threadId) ? (deps.threadSettling?.(threadId) ? "settling" : "running")
      : deps.threadQueued?.(botId, threadId) ? "queued" : null;
    if (blocked) return RETRY_BLOCKED[blocked];
    // A thread that finished a run since it was last reported has nothing to resume: resuming would redo finished work.
    const reportedAt = incidentLedger.lastAt(threadId);
    if (reportedAt !== undefined && store.activePath(threadId).some((line) => line.turnSucceeded === true && line.at > reportedAt)) {
      return "that thread has finished a run since it was reported — there is nothing to retry; read what it did before deciding anything else";
    }
    return null;
  }

  /** The one way a teammate's stopped thread runs again: a Chief's retry_thread and automatic retries both start it here,
   * after the same refusal checks. Throws the refusal, or why the start failed. A Chief's retry of an idle thread whose
   * bot is busy elsewhere (at its turn limit, or in a room's turn) waits in that thread's queue instead, and the queue
   * starts it when the bot frees up. A thread that still runs, shuts down or already waits is refused as before. */
  async function retryThread(input: {
    chief: BotRecord; bot: BotRecord; threadId: string; unattended: boolean; note?: string; automatic?: true;
    /** The retrying Chief's own coordinate_bots, from its current turn; left out from a room, where it would address the room, not this thread. */
    coordinateBots?: (call: CoordinateBotsCall) => Promise<{ status: number; body: Record<string, unknown> }>;
  }): Promise<"request" | "turn" | "queued"> {
    const refused = retryRefusal(input.bot.id, input.threadId);
    if (refused) throw new Error(refused);
    // The Chief's own request failed here: it asks again from its current turn, so the result wakes it as the first would have.
    const failed = input.automatic || !input.coordinateBots ? undefined : deps.failedRequester?.(input.threadId);
    if (input.coordinateBots && failed?.botId === input.chief.id) {
      const note = input.note ? ` Note: ${quoteInNote(input.note, 300)}` : "";
      // A question stays a question: asked again, the teammate still acts on nothing.
      const sent = await input.coordinateBots({
        botIds: [input.bot.id],
        thread: input.threadId,
        reply: "resume",
        consult: failed.consult,
        rework: false,
        message: `Your last run in this thread stopped before it finished my request, so I am asking again.${note} Continue the request above from where it stopped and finish it. If the same problem comes back, say exactly what is blocking and stop.`,
      });
      const receipt = (sent.body.receipts as PeerDeliveryReceipt[] | undefined)?.[0];
      if (sent.status !== 200 || !receipt || receipt.outcome === "failed") {
        throw new Error(String(receipt?.detail ?? sent.body.error ?? "Not delivered."));
      }
      return "request";
    }
    const chief = peerName(input.chief.name);
    const lead = input.automatic
      ? `${AUTO_RETRY_LEAD}, once, before telling ${chief}, your Chief of Staff, that this thread's last run failed.`
      : `${RETRY_LEAD}${chief}, your Chief of Staff, after this thread's last run stopped.${input.note ? ` Note from ${chief}: ${quoteInNote(input.note, 300)}` : ""}`;
    const text = `${lead} Continue the request above from where it stopped and finish it. If the same problem comes back, say exactly what is blocking and stop.]`;
    const peerAsk = { botId: input.chief.id, name: input.chief.name, ...(input.unattended ? { unattended: true } : {}) };
    const atCapacity = !input.automatic && deps.botAtThreadCapacity(input.bot.id);
    if (atCapacity || (!input.automatic && deps.groupTurnActive(input.bot.id))) {
      queueSteeredMessage(input.bot.id, input.threadId, text, { reason: atCapacity ? "capacity" : "group-turn", unattended: input.unattended, peerAsk });
      return "queued";
    }
    await deps.startTurn(input.bot.id, text, { threadId: input.threadId, unattended: input.unattended, peerAsk });
    return "turn";
  }

  /** A notice about this thread may go to `chief`: its asks are the Chief's person's, never another person's private chat. */
  function reachesChief(chief: BotRecord, bot: BotRecord, threadId: string): boolean {
    const routing = deps.routing;
    if (deps.confined?.(threadId)) return false;
    return routing ? routing.askedPerson(bot.id, threadId) === routing.personOf(chief) : deps.privateThread?.(threadId) !== true;
  }

  function incidentRefused(chief: BotRecord, incidentsThreadId: string, asks: ReadonlyArray<Message["peerAsk"]>, why: string): void {
    const refused = `the problem report could not reach ${chief.name} — ${why}`;
    store.appendMessage(incidentsThreadId, { role: "bot", kind: "activity", tool: failedTurnTool(refused) });
    const lines = store.messagesFor(incidentsThreadId);
    for (const ask of asks) {
      if (!ask?.incident || ask.incident.notified) continue;
      const bot = store.bot(ask.botId);
      if (!bot) continue;
      const { threadId } = ask.incident;
      const chip = lines.findLast(line => line.kind === "activity" && line.tool?.ok === false && line.threadRef?.threadId === threadId)?.tool?.name;
      const group = store.groupByThread(threadId);
      deps.notify(buildNotification("incident", bot, threadId, chip ?? refused, {
        avatarUrl: bot.avatarUrl,
        ...(group ? { group: { id: group.id, name: group.name } } : {}),
      }));
    }
  }

  function deliver(input: {
    chief: BotRecord | null; title: string; bot: BotRecord; threadId: string; chip: string; text: string; alreadyNotified: boolean;
  }): "chief" | "person" {
    const { chief, bot, threadId } = input;
    const task = store.taskByThread(bot.id, threadId);
    const group = store.groupByThread(threadId);
    const tellThePerson = () => {
      if (!input.alreadyNotified) {
        deps.notify(buildNotification("incident", bot, threadId, input.chip, {
          avatarUrl: bot.avatarUrl,
          ...(group ? { group: { id: group.id, name: group.name } } : {}),
        }));
      }
      return "person" as const;
    };
    const routing = deps.routing;
    const person = chief && routing ? routing.personOf(chief) : null;
    if (!chief || !reachesChief(chief, bot, threadId)) return tellThePerson();
    const notices = store.tasks(chief.id).find((candidate) => (candidate.title === input.title || (input.title === INCIDENTS_THREAD_TITLE && candidate.title === OLD_INCIDENTS_THREAD_TITLE)) && !candidate.archivedAt &&
        (!routing || routing.startedBy(candidate.threadId) === (person ?? undefined)))
      ?? store.createTask(chief.id, input.title, false, undefined, { botId: chief.id, name: chief.name, at: Date.now() }, undefined, undefined, undefined,
        routing && person ? (created) => routing.open(created.threadId, person) : undefined);
    if (!notices || notices.threadId === threadId) return tellThePerson();
    if (routing && person && routing.startedBy(notices.threadId) === undefined) routing.open(notices.threadId, person);
    store.appendMessage(notices.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: input.chip, ok: false },
      threadRef: { botId: bot.id, threadId, title: task?.title ?? (group ? group.name : `${bot.name}'s conversation`) },
    });
    wakeChief(chief, notices.threadId, bot, threadId, input.text, input.alreadyNotified);
    return "chief";
  }

  function wakeChief(chief: BotRecord, destination: string, bot: BotRecord, threadId: string, text: string, notified = false) {
    const peerAsk = { botId: bot.id, name: bot.name, unattended: true,
      incident: { threadId, ...(notified ? { notified: true } : {}) } };
    const decision = admit("incident", {}, {
      threadBusy: deps.threadBusy(chief.id, destination),
      atCapacity: deps.botAtThreadCapacity(chief.id),
      groupTurn: deps.groupTurnActive(chief.id),
    });
    if (decision.action === "queue") {
      queueSteeredMessage(chief.id, destination, text, { reason: decision.reason, unattended: true, peerAsk });
      return;
    }
    void deps.startTurn(chief.id, text, { threadId: destination, unattended: true, peerAsk }).catch((error) => {
      incidentRefused(chief, destination, [peerAsk], error instanceof Error ? error.message : String(error));
    });
  }

  /** A failed teammate run gets one retry from OpenMausBot before its Chief hears; the Chief then hears how that retry ended.
   * Never retried: a stall the turn watchdog stopped (kind "stalled"), a stop, a refusal or a cap (retriesTeammateThread,
   * from the failure's words and `facts`), a run that answered a retry, and a thread whose asks are not the Chief's person's. */
  /** `notified`: the person already heard of it another way (a usage limit's own notice), so only the Chief is told. */
  function reportIncident(input: { kind: IncidentKind; bot: BotRecord; threadId: string; detail: string; facts?: RoutineFailureFacts; notified?: boolean }): void {
    const { bot, threadId } = input;
    if (deps.quietThread?.(bot.id, threadId)) return;
    const task = store.taskByThread(bot.id, threadId);
    if (deps.assignerOf(threadId)) return;
    const group = store.groupByThread(threadId);
    const incident: Incident = {
      kind: input.kind,
      bot,
      threadId,
      title: task?.title ?? null,
      room: group?.name ?? null,
      detail: redactSecretsInText(input.detail),
      ...incidentContext(deps.store.messagesFor(threadId)),
    };
    const count = incidentLedger.note(threadId);
    if (count.muted) return;
    const chief = chiefForBot(store.bots, bot);
    const report = (retry?: IncidentRetry): void => void deliver({
      chief, title: INCIDENTS_THREAD_TITLE, bot, threadId,
      chip: incidentChip(incident, deps.threadLanguage?.(threadId)), text: incidentText(incident, count, retry),
      alreadyNotified: input.notified === true || input.kind === "could-not-start" || input.kind === "routine-failed",
    });
    const chiefRetries = Boolean(chief && !group && reachesChief(chief, bot, threadId));
    if (input.kind === "failed" && !group && !chiefRetries && memoryStopped(input.detail) && retryForRoom(bot, threadId, report)) return;
    if (!chief || !chiefRetries) return report();
    const answered = store.activePath(threadId).findLast((line) => line.role === "user")?.text ?? "";
    if (answered.startsWith(AUTO_RETRY_LEAD)) return report({ retried: true });
    if (input.kind !== "failed" || answered.startsWith(RETRY_LEAD) || !count.mayRetry || !retriesTeammateThread(input.detail, input.facts)) return report();
    const failedAt = Date.now();
    schedule(() => {
      if (!store.bot(bot.id) || !store.taskByThread(bot.id, threadId)) return;
      if (store.activePath(threadId).some((line) => line.role === "user" && line.at > failedAt)) return report({ notRetried: "someone wrote in that thread since" });
      retryThread({ chief, bot, threadId, unattended: true, automatic: true })
        .catch((error) => report({ notRetried: `its retry could not start (${error instanceof Error ? error.message : String(error)})` }));
    });
  }

  function confirmWithChief(bot: BotRecord, threadId: string, id: string, summary: string, action: "card" | "question" | ResumeAction = "question") {
    if (!deps.personalTools?.(threadId) || deps.privateThread?.(threadId)) return;
    const chief = chiefForBot(store.bots, bot);
    if (!chief || !reachesChief(chief, bot, threadId)) return;
    const destination = deps.confirmationThread?.(chief) ?? chief.threadId;
    if (destination === threadId || !deps.personalTools(destination) || deps.privateThread?.(destination)) return;
    if (action !== "question" && action !== "card" && deps.resumesChief?.(threadId, bot.id, chief.id, destination, action)) return undefined;
    const sendId = `confirmation:${bot.id}:${threadId}:${id}`;
    if (!store.messagesFor(destination).some(line => line.sendId === sendId)) {
      const title = store.taskByThread(bot.id, threadId)?.title ?? store.groupByThread(threadId)?.name ?? bot.name;
      const detail = quoteInNote(summary, 800);
      store.appendMessage(destination, {
        role: "bot", kind: "activity", sendId, threadRef: { botId: bot.id, threadId, title },
        tool: { name: `${bot.name} 需要主人处理 · ${detail.slice(0, 160)}`, ok: true },
      });
      const instruction = action === "card" || action === "resumableCard"
        ? "请提醒主人通过上方链接在原卡片处理。不要在聊天里索要或转述密码、验证码或密钥。"
        : `请在本对话询问主人，收到明确答复后用 coordinate_bots（${action === "question" ? "thread=" + threadId : "answers=" + action.answers}）把决定发回原专员。在此之前不要代替主人决定。`;
      wakeChief(chief, destination, bot, threadId,
        `来自 ${quoteInNote(bot.name, 80)} 的任务确认（botId=${bot.id}，threadId=${threadId}，线程「${quoteInNote(title, 120)}」）\n${detail}\n${instruction}`);
    }
    return { name: chief.name, threadId: destination };
  }

  function confirmCard(threadId: string, message: Message) {
    const { secret, signIn, card } = message;
    const summary = message.kind === "signin" && signIn ? `登录 ${signIn.site} ${signIn.reason ?? ""}`
      : message.kind === "secret" && secret ? `安全录入 ${secret.label} · ${secret.descriptionParts?.reason ?? secret.description}`
      : message.kind === "options" && !message.inbox && !card?.answered && !card?.expired && !card?.dismissed &&
        (card?.teamSetupRequest?.deletion || card?.outsideWrite || card?.lendingLift) ? card.title : undefined;
    if (!summary) return;
    const bot = message.from ? store.bot(message.from.botId) : deps.store.bots.find(b => b.threadId === threadId || store.taskByThread(b.id, threadId));
    const resumable = message.kind === "signin" || message.kind === "secret" ||
      (message.kind === "options" && Boolean(card?.teamSetupRequest?.deletion));
    if (bot) confirmWithChief(bot, threadId, card?.requestId ?? message.id, summary, resumable ? "resumableCard" : "card");
  }

  return { reportIncident, incidentRefused, retryRefusal, retryThread, confirmWithChief, confirmCard };
}
