import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";

import {
  deduplicateAssigneeChips,
  type TaskBoardAssigneeChip,
  type TaskBoardItem,
  type TaskBoardPhase,
  type TaskBoardResponse,
  type TaskBoardStatus,
} from "../shared/task-board.ts";
import { failedTurnCause } from "../shared/failed-turn.ts";
import { openPersonWait } from "../shared/person-wait.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { stripStickerTags } from "../shared/stickers.ts";
import type { Coordinator, HandoffView } from "./coordinator.ts";
import { quoteInNote } from "./peer-provenance.ts";
import type { RequestAuth } from "./request-auth.ts";
import { UNTITLED_THREAD } from "./task-record.ts";
import { resolveSingleWindowThreadId, type BotRecord, type GroupRecord, type Message, type Store } from "./store.ts";
import { getTaskProjectByLeadThread, getTaskProjectRow, listTaskBoardRows, listTaskProjectRows, type TaskBoardStoredRow } from "./task-board-db.ts";
import { collectSingleWindowThreads, isProjectLeadBot, isSingleWindowThread, projectBoardItem, syncTaskProjects } from "./task-projects.ts";

const RECENT_COMPLETED_WINDOW_MS = 24 * 60 * 60_000;
const MAX_RECENT_COMPLETED = 40;
const HISTORY_LIMIT = 40;

export interface TaskBoardBuildDeps {
  store: Pick<Store, "bots" | "groups" | "bot" | "group" | "botByThread" | "groupByThread" | "taskByThread" | "tasks"> & {
    activePathTail?: (threadId: string, limit: number) => Message[];
    activePath?: (threadId: string) => Message[];
    messagesTail?: (threadId: string, limit: number) => { messages: Message[] };
  };
  db: () => DatabaseSync;
  handoffs: (options?: { now?: number; detailId?: string; active?: readonly HandoffView[] }) => readonly HandoffView[];
  threadBusy: (botId: string, threadId: string) => boolean;
  groupTurnBusy?: (groupId: string, threadId: string) => boolean;
  openPersonCard: (threadId: string) => boolean;
  boardActivity: () => ReturnType<Coordinator["boardActivity"]> & { cardThreads?: ReadonlySet<string> };
  isThreadVisible: (auth: RequestAuth, threadId: string) => boolean;
  botAvatarUrl?: (bot: BotRecord) => string | null;
}

export type TaskBoardReadDeps = Omit<TaskBoardBuildDeps, "handoffs"> & {
  handoffs: (...args: Parameters<TaskBoardBuildDeps["handoffs"]>) => readonly HandoffView[] | Promise<readonly HandoffView[]>;
};

export async function readTaskBoard(deps: TaskBoardReadDeps, auth: RequestAuth, now = Date.now(), options?: Parameters<typeof buildTaskBoard>[3]) {
  const activity = deps.boardActivity();
  const rows = await deps.handoffs({ now, detailId: options?.detailId, active: activity.active });
  return buildTaskBoard({ ...deps, boardActivity: () => activity, handoffs: () => rows }, auth, now, options);
}

export function taskBoardSignature(snap: TaskBoardResponse): string {
  const c = snap.counts;
  const itemSig = snap.items
    .map((i) => [
      i.id, i.status, i.phase, i.pinned, i.archivedAt, i.updatedAt, i.lastActivityAt, i.assignmentCount,
      i.title, i.customTitle ?? "", i.taskBrief, i.progressText, i.manualNote, i.progressStep, i.assignees,
    ]);
  return createHash("sha256").update(JSON.stringify([c, itemSig])).digest("base64url");
}

const boardEvents = new Set(["turn.started", "turn.completed", "request.opened", "request.closed"]);
const boardCards = new Set<Message["kind"]>(["options", "secret", "signin", "connector"]);

export function createTaskBoardRefreshFilter(deps: Pick<TaskBoardBuildDeps, "store" | "db" | "threadBusy" | "groupTurnBusy"> & {
  hasThreadHandoffs: (threadId: string) => boolean;
}) {
  const { store } = deps;
  const ownerKeys = new Map<string, string>();
  function changed(owner: BotRecord | GroupRecord) {
    const bot = "modelSelection" in owner ? owner : undefined;
    const main = bot?.singleWindowMode ? resolveSingleWindowThreadId(bot) : undefined;
    const key = JSON.stringify([
      owner.name, owner.threadId, main,
      bot ? [bot.title, bot.color, bot.avatarUrl, bot.pinnedMainThreadId] : deps.groupTurnBusy?.(owner.id, owner.threadId),
      owner.tasks?.map(task => task.threadId === main
        ? [task.threadId, task.archivedAt]
        : [task.threadId, task.title, task.archivedAt, task.activity,
          bot ? "busy" in task && task.busy : deps.groupTurnBusy?.(owner.id, task.threadId),
          "openedBy" in task && task.openedBy, "closedBy" in task && task.closedBy]),
    ]);
    const previous = ownerKeys.get(owner.id);
    ownerKeys.set(owner.id, key);
    return key !== previous;
  }
  for (const owner of [...store.bots, ...store.groups]) changed(owner);

  return (payload: Record<string, unknown>): boolean => {
    const kind = String(payload.kind);
    if (kind === "bot" || kind === "group") {
      const id = (payload[kind] as { id: string }).id;
      const owner = kind === "bot" ? store.bot(id) : store.group(id);
      return !owner || changed(owner);
    }
    if (kind === "bot.deleted" || kind === "group.deleted") {
      ownerKeys.delete(String(payload[kind === "bot.deleted" ? "botId" : "groupId"]));
      return true;
    }
    if (kind === "thread.deleted" || kind.startsWith("request.")) return true;
    const event = payload.event as { type: string; threadId?: string } | undefined;
    const message = payload.message as Message | undefined;
    if (kind === "runtime") {
      if (!event || !boardEvents.has(event.type)) return false;
    } else if (kind === "message" || kind === "message.patch") {
      if (!message) return false;
      if (boardCards.has(message.kind)) return true;
      if (message.kind !== "text" && message.kind !== "compaction" &&
          !(message.kind === "activity" && message.tool?.ok === false)) return false;
    } else if (kind !== "thread") return false;
    const id = String(event?.threadId ?? payload.threadId ?? "");
    if (!id) return true;
    const bot = store.botByThread(id);
    if (isSingleWindowThread(bot, id)) return false;
    if (kind === "runtime" || kind === "thread") return true;
    if (bot && (deps.threadBusy(bot.id, id) || isProjectLeadBot(bot) || store.taskByThread(bot.id, id)?.openedBy)) return true;
    const group = store.groupByThread(id);
    if (group && deps.groupTurnBusy?.(group.id, id)) return true;
    return deps.hasThreadHandoffs(id) || Boolean(deps.db().prepare(
      "SELECT 1 FROM task_board_items WHERE id = ? OR origin_thread_id = ? UNION ALL SELECT 1 FROM task_projects WHERE lead_thread_id = ? LIMIT 1",
    ).get(id, id, id));
  };
}

export type TaskBoardCoordinator = Pick<Coordinator, "active" | "finishedSince" | "inThread" | "inRoot" | "node">;

function createHandoffCollector(coordinator: TaskBoardCoordinator) {
  const byId = new Map<string, HandoffView>();
  const loadedThreads = new Set<string>();
  const loadedRoots = new Set<string>();
  const add = (node: HandoffView | undefined) => {
    if (node && !byId.has(node.id)) byId.set(node.id, node);
  };
  const addRootTree = (rootId: string | undefined) => {
    if (!rootId || loadedRoots.has(rootId)) return;
    loadedRoots.add(rootId);
    for (const node of coordinator.inRoot(rootId)) add(node);
  };
  const addThread = (threadId: string | undefined, withRootTree: boolean) => {
    if (!threadId || loadedThreads.has(threadId)) return;
    loadedThreads.add(threadId);
    for (const node of coordinator.inThread(threadId)) {
      add(node);
      if (withRootTree) {
        addRootTree(node.rootId);
      } else {
        if (node.parentId && !byId.has(node.parentId)) add(coordinator.node(node.parentId));
        if (node.rootId && !byId.has(node.rootId)) add(coordinator.node(node.rootId));
      }
    }
  };
  const addDelegation = (delegationId: string | undefined) => {
    if (!delegationId) return;
    const node = byId.get(delegationId) ?? coordinator.node(delegationId);
    if (!node) return;
    add(node);
    if (node.parentId && !byId.has(node.parentId)) add(coordinator.node(node.parentId));
  };
  return {
    byId,
    loadedThreads,
    add,
    addRootTree,
    addThread,
    addDelegation,
    values: () => [...byId.values()].sort((a, b) => a.createdAt - b.createdAt),
  };
}

/** Collects indexed handoffs relevant to one project lead thread without scanning the whole assignments table. */
export function collectProjectLeadHandoffs(
  coordinator: TaskBoardCoordinator,
  store: Pick<Store, "bots" | "tasks">,
  db: DatabaseSync,
  leadBotId: string,
  leadThreadId: string,
): HandoffView[] {
  const c = createHandoffCollector(coordinator);
  const blockedThreads = collectSingleWindowThreads(store);
  c.addThread(leadThreadId, true);
  const existing = getTaskProjectByLeadThread(db, leadThreadId);
  if (existing?.chiefMainThreadId) blockedThreads.add(existing.chiefMainThreadId);
  for (const assignee of existing?.assignees ?? []) {
    if (blockedThreads.has(assignee.threadId)) continue;
    c.addThread(assignee.threadId, false);
  }
  const trackedThreads = new Set<string>([
    leadThreadId,
    ...(existing?.assignees.map(a => a.threadId).filter(id => !blockedThreads.has(id)) ?? []),
  ]);
  const leadSubtreeIds = new Set([...c.byId.values()].filter(node => node.threadId === leadThreadId).map(node => node.id));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const node of c.byId.values()) {
      if (node.parentId && leadSubtreeIds.has(node.parentId) && !leadSubtreeIds.has(node.id)) {
        if (blockedThreads.has(node.threadId)) continue;
        leadSubtreeIds.add(node.id);
        trackedThreads.add(node.threadId);
        expanded = true;
      }
    }
  }
  const nonRoutineTasks = store.bots.flatMap(bot => store.tasks(bot.id).filter(task => !task.routineRunId));
  let grew = true;
  while (grew) {
    grew = false;
    for (const task of nonRoutineTasks) {
      if (c.loadedThreads.has(task.threadId) || blockedThreads.has(task.threadId)) continue;
      if (
        task.threadId === leadThreadId
        || (task.openedBy?.threadId && trackedThreads.has(task.openedBy.threadId))
        || task.openedBy?.botId === leadBotId
      ) {
        c.addThread(task.threadId, false);
        c.addDelegation(task.openedBy?.delegationId);
        trackedThreads.add(task.threadId);
        grew = true;
      }
    }
  }
  return c.values();
}

/** Collects indexed handoffs relevant to the task board (active, finished within 24h, sticky rows, projects, and non-routine tasks). */
export async function collectTaskBoardHandoffs(
  coordinator: TaskBoardCoordinator,
  store: Pick<Store, "bots" | "tasks">,
  db: DatabaseSync,
  now: number,
  detailId?: string,
  active?: readonly HandoffView[],
): Promise<HandoffView[]> {
  let deadline = performance.now() + 8;
  const yieldTurn = async () => {
    await setImmediate();
    deadline = performance.now() + 8;
  };
  if (detailId) {
    const detailProject = getTaskProjectRow(db, detailId) ?? getTaskProjectByLeadThread(db, detailId);
    if (detailProject) {
      return collectProjectLeadHandoffs(coordinator, store, db, detailProject.leadBotId, detailProject.leadThreadId);
    }
  }
  const c = createHandoffCollector(coordinator);
  for (const node of active ?? coordinator.active()) {
    c.add(node);
    c.addRootTree(node.rootId);
    if (performance.now() >= deadline) await yieldTurn();
  }
  for (const node of coordinator.finishedSince(now - RECENT_COMPLETED_WINDOW_MS)) {
    c.add(node);
    c.addRootTree(node.rootId);
    if (performance.now() >= deadline) await yieldTurn();
  }
  for (const row of listTaskBoardRows(db)) {
    const tid = row.originThreadId ?? (row.kind === "thread" ? row.id : null);
    if (tid) c.addThread(tid, true);
    if (performance.now() >= deadline) await yieldTurn();
  }
  for (const row of listTaskProjectRows(db)) {
    c.addThread(row.leadThreadId, false);
    if (performance.now() >= deadline) await yieldTurn();
    for (const assignee of row.assignees) {
      c.addThread(assignee.threadId, false);
      if (performance.now() >= deadline) await yieldTurn();
    }
  }
  for (const bot of store.bots) {
    for (const task of store.tasks(bot.id)) {
      if (task.routineRunId) continue;
      c.addThread(task.threadId, false);
      c.addDelegation(task.openedBy?.delegationId);
      if (performance.now() >= deadline) await yieldTurn();
    }
  }
  if (detailId) c.addThread(detailId, true);
  return c.values();
}

function clipText(raw: string | undefined | null, max = 140): string {
  const clean = stripStickerTags(raw ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + "…";
}

const SMALL_TALK = /^(?:哈[咯啰喽](?:宝宝)?|哈哈+|你好(?:呀|啊|宝宝)?|您好|嗨|早|早安|晚安|在吗|在不在|hi|hello|hey|好了|好|好的|好嘞|行|可以|对|是|没问题|嗯+|哦+|ok|okay|收到|继续(?:吧)?|搞吧|开干(?:吧)?|开始(?:吧)?|动手(?:吧)?|安排(?:吧)?|走起|谢谢|辛苦了)$/iu;
const GENERIC_TITLE = /^(?:untitled(?: task)?|(?:新(?:建)?|未命名)(?:会话|对话|线程|任务)|subtask|@.+?\s*[·•]\s*(?:work|consult|assignment|notify))$/iu;
const VAGUE_QUESTION = /^(?:(?:你|请|帮我|麻烦)?看(?:一下|下|看)?|请问)?(?:现在)?(?:这个图|截图|图片|这个|这张|这里|这)?\s*(?:上面|里|的)?\s*(?:(?:报错|错误|问题|提示)(?:是(?:什么|啥)|怎么办|怎么(?:处理|解决)|怎么回事|的原因)?|(?:是)?怎么回事|(?:是)?(?:什么|啥)(?:意思|情况|问题)|为什么(?:会)?(?:这样|报错)|看图|看看|如何处理)$/iu;
const FOLLOW_UP = /^(?:[1-9](?:[.、）)\s]+|(?=[\u4e00-\u9fff]))|(?:另外|还有|顺便)[，,\s]*(?:再|也|请)|(?:可以|好(?:的|嘞)?|行|没问题|嗯+)[，,\s]+(?!(?:换个任务|新任务|另外一件事))|(?:刚(?:才)?(?:打断|暂停|停)了一下|(?:你)?让[他她它]继续|接着(?:搞|做|跑|写))|再(?:补|加|查|测|确认|验证|看|把)|补充|追加|改成|换成|用这个|就用|就选|选用|只要|只需|仅需|把上面|按(?:刚才|之前|这个|上述|原来)|还是用|(?:also|additionally|one more thing|instead|use that|go with)\b)/iu;
const GO_AHEAD_TAIL = /[，,\s]+(?:搞吧|开干(?:吧)?|开始(?:吧)?|动手(?:吧)?|继续(?:吧)?|安排(?:吧)?)[喵啦呀～~!！。]*$/iu;
const NEW_REQUEST = /^(?:(?:请|帮我|麻烦(?:你)?|你(?:能不能|可以|先|帮我))?[，,\s]*(?:部署|排查|检查|核查|修复|解决|升级|更新|修改|实现|重构|重启|整理|总结|创建|生成|编写|查询|调研|调查|对比|删除|新增|跑一遍|看(?:一下|下)|(?:把|将).+?(?:改|更|删|发|部署|修|调|切|设))|(?:please\s+)?(?:deploy|investigate|fix|update|write|create|summarize|check|review|run|compare|can you)\b)/iu;
const SCHEDULED_TITLE = /^\[Scheduled routine "([^"\r\n]+)"\s+[—-]\s+do this now:\]/imu;
const SENTENCE_BOUNDARY = /(?<=[。！？!?])\s*|(?<=\.)\s+|\n+/u;

function cleanConversationText(raw: string | undefined): string {
  return redactSecretsInText(stripStickerTags(raw ?? ""))
    .replace(/\r\n?/g, "\n")
    .replace(/<attached-(?:image|file)\b[^>]*\/\s*>/giu, "")
    .replace(/^\s*\[From [^\]\n]*\][ \t]*/gimu, "")
    .replace(SCHEDULED_TITLE, "$1\n")
    .replace(/^[ \t]*Trigger id:[^\n]*\n?/gimu, "")
    .replace(/!?\[([^\]\n]*)\]\((?:https?|file):\/\/[^)\s]+\)/giu, "$1")
    .replace(/<?https?:\/\/[^\s<>，。；！？)\]]{65,}>?/giu, "")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/gmu, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

function taskKey(text: string): string {
  const value = text.normalize("NFKC");
  const start = value.search(/[^\p{P}\p{S}\s]/u);
  if (start < 0) return "";
  let end = value.length;
  while (end > start) {
    const last = end >= 2 && value.codePointAt(end - 2)! > 0xffff ? end - 2 : end - 1;
    if (!/[\p{P}\p{S}\s]/u.test(value.slice(last, end))) break;
    end = last;
  }
  return value.slice(start, end).toLowerCase();
}

const UNTITLED_KEY = taskKey(UNTITLED_THREAD);

function memoizeText(transform: (text: string) => string) {
  const cache = new Map<string, string>();
  return (text = "") => {
    const known = cache.get(text);
    if (known !== undefined) return known;
    const result = transform(text);
    cache.set(text, result);
    return result;
  };
}

function taskText(raw: string, placeholders: ReadonlySet<string>, keyOf: typeof taskKey): string {
  const text = cleanConversationText(raw);
  if (GENERIC_TITLE.test(text) || keyOf(text) === UNTITLED_KEY) return "";
  return text.split(SENTENCE_BOUNDARY).filter((part) => {
    const key = keyOf(part);
    if (!/\p{L}/u.test(key) || SMALL_TALK.test(key) || placeholders.has(key)) return false;
    if (/^@[\p{L}\p{N}_.-]+[！!。？?]*$/u.test(part.trim())) return false;
    const clauses = part.split(/[，,；;、]+/u).map(keyOf).filter(Boolean);
    if (clauses.length > 1 && clauses.every((c) => SMALL_TALK.test(c) || placeholders.has(c))) return false;
    return true;
  }).join(" ").trim();
}

interface BoardText {
  read: (raw?: string) => string;
  key: typeof taskKey;
}

function threadHistory(store: TaskBoardBuildDeps["store"], threadId: string, rawCache?: Map<string, Message[]>, filteredCache?: Map<string, Message[]>): Message[] {
  const cached = filteredCache?.get(threadId);
  if (cached) return cached;
  let raw = rawCache?.get(threadId);
  if (!raw) {
    raw = store.activePathTail?.(threadId, HISTORY_LIMIT) ?? store.activePath?.(threadId) ?? store.messagesTail?.(threadId, HISTORY_LIMIT).messages ?? [];
    rawCache?.set(threadId, raw);
  }
  const filtered = raw.filter((m) => m.kind !== "activity" || (m.tool?.ok === false && !m.tool.partial)).slice(-HISTORY_LIMIT);
  filteredCache?.set(threadId, filtered);
  return filtered;
}

function isStoppedByUser(value: string | undefined): boolean {
  return Boolean(value && /^Stopped by user\.?$/iu.test(cleanConversationText(value)));
}

function botText(message: Message): boolean {
  return message.role === "bot" && message.kind === "text" && !message.webhookPost && !message.peerAsk
    && !message.sentInTurn && Boolean(message.text);
}

function currentTask(history: readonly Message[], texts: BoardText) {
  let request: { message: Message; text: string; title: string; index: number } | undefined;
  const additions: string[] = [];
  const repliesTo = new Set<string>();
  const originQuotes = new Set<string>();
  let lastRequest = -1;
  let freshAt = 0;
  let asked = false;

  for (const [index, message] of history.entries()) {
    if (message.compaction?.fresh) {
      request = undefined;
      additions.length = 0;
      repliesTo.clear();
      originQuotes.clear();
      lastRequest = index;
      freshAt = message.at;
      asked = false;
      continue;
    }
    if (message.role === "bot") {
      if (botText(message)) asked ||= /[？?]|(?:吗|呢|还是[^\n。！!]{1,24}|等你(?:填|确认|选择|补充))[喵啦呀～~!！。]*\s*$/mu.test(message.text ?? "");
      if (message.card || message.secret || message.signIn || message.connector) asked = true;
      continue;
    }
    if (message.kind !== "text" || message.peerAsk || message.relayed || message.aside) continue;
    const text = texts.read(message.text);
    const routine = SCHEDULED_TITLE.exec(message.text ?? "")?.[1];
    if (!text) {
      if (request) repliesTo.add(message.id);
      if (message.text?.trim()) asked = false;
      continue;
    }

    const topic = texts.key(text);
    const isNew = Boolean(routine || NEW_REQUEST.test(topic) || VAGUE_QUESTION.test(topic)
      || /^(?:换个任务|新任务|另外一件事|next task|new task)[：:，,\s]/iu.test(topic));
    const parameter = /^[\w-]{1,24}\s*[:=]\s*\S+$/u.test(text) && !/[。！？!?]/u.test(text);
    const goAhead = !isNew && text.length <= 48 && GO_AHEAD_TAIL.test(text);
    const followUp = request && !routine && (message.steered || FOLLOW_UP.test(topic) || goAhead || parameter
      || (!isNew && asked && !/[？?]$/u.test(text) && text.length <= 80));
    if (followUp) {
      additions.push(text);
    } else {
      request = { message, text, title: routine ? cleanConversationText(routine) : "", index };
      additions.length = 0;
      repliesTo.clear();
      originQuotes.clear();
    }
    repliesTo.add(message.id);
    if (message.text) originQuotes.add(quoteInNote(message.text, 400));
    lastRequest = index;
    asked = false;
  }
  const belongsToTask = (message: Message) => !request || !message.requestMessageId || repliesTo.has(message.requestMessageId);
  return {
    request, additions, originQuotes, freshAt,
    rows: history.slice((request?.index ?? lastRequest) + 1).filter(belongsToTask),
    latestRows: history.slice(lastRequest + 1).filter(belongsToTask),
  };
}

function paragraph(text: string | undefined): string {
  return cleanConversationText(text).split(/\n[ \t]*\n/u).find((part) => {
    const key = taskKey(part);
    return /\p{L}/u.test(part) && !SMALL_TALK.test(key) && key !== "nothing new";
  }) ?? "";
}

function firstTopic(text: string): string {
  return (text.split(SENTENCE_BOUNDARY, 1)[0] ?? "").trim()
    .replace(/^(?:(?:请(?:你)?|帮我|麻烦(?:你)?|能不能|可以(?:帮我)?|你(?:看看|看一下|看下)|我想(?:让你)?)\s*[，,：:\s]*)+/u, "")
    .replace(/[。！？!?.：:，,]+$/u, "").trim();
}

function diagnosticTopic(rows: readonly Message[]): string {
  for (const reply of rows.filter(botText)) {
    const lines = (reply.text ?? "").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const heading = /^\s*(?:#{1,6}\s+(.+)|(?:[-*]\s+)?\*\*(.+?)\*\*\s*(.*))$/u.exec(line);
      if (!heading) continue;
      const title = firstTopic(cleanConversationText(heading[1] ?? heading[2]).replace(/^\d+[.、）)]\s*/u, ""));
      if (!title) continue;
      if (/^(?:核心)?(?:报错原因|错误原因|问题原因|原因|诊断(?:结论)?|检查结果|结论|分析|root cause|diagnosis|findings)$/iu.test(title)) {
        const detail = heading[3]?.trim() || lines.slice(index + 1).find((next) => next.trim());
        const reason = firstTopic(cleanConversationText(detail).replace(/^[：:]\s*/u, ""));
        if (reason) return reason;
      } else {
        return title;
      }
    }
    const conclusion = firstTopic(paragraph(reply.text));
    if (conclusion && !/^(?:我(?:来|先|会|可以)|让我|I (?:will|can)|let me)/iu.test(conclusion)) return conclusion;
  }
  return "";
}

function waitingText(value: string | undefined): string {
  return cleanConversationText(value)
    .replace(/^(?:Waiting on the person|NEEDS INPUT|待你确认(?:\/补充)?)[：:]\s*/iu, "")
    .split(/[;；]\s*/u)
    .map((part) => part.replace(/^provide\s+/iu, "提供").replace(/^sign in to\s+/iu, "登录 ")
      .replace(/^connect\s+/iu, "连接 ").replace(/^approve\s+/iu, "批准 "))
    .join("、");
}

function failureText(value: string | undefined): string {
  const cause = cleanConversationText(value);
  if (/^Stopped by user\.?$/iu.test(cause)) return "已由你手动停止。";
  const stalled = /No activity for (\d+)\s+(minutes?|seconds?)/iu.exec(cause);
  if (stalled) return "执行已停止：" + stalled[1] + (/^minute/iu.test(stalled[2]!) ? " 分钟" : " 秒") + "无活动"
    + (/no tool calls/iu.test(cause) ? "，期间未调用工具。" : "。");
  const localVm = /^The Local VM desktop failed to start\b\s*[.：:]?\s*(.*)/isu.exec(cause);
  if (localVm) return "本地虚拟机桌面启动失败" + (localVm[1] ? "：" + localVm[1].replace(/^Command failed:\s*/iu, "命令执行失败 · ").split("\n", 1)[0] : "。");
  const mcpFail = /^The MCP server '([^']+)' failed to initialize\b\s*[.：:]?\s*(.*)/isu.exec(cause);
  if (mcpFail) return "工具服务 " + mcpFail[1] + " 初始化失败" + (mcpFail[2] ? "：" + firstTopic(mcpFail[2]) : "。");
  if (/\b(?:timed out|time[- ]?out|ETIMEDOUT)\b/iu.test(cause)) return "执行超时：" + firstTopic(cause);
  return cause ? "执行失败：" + (paragraph(cause) || cause) : "任务执行失败。";
}

function mapChildState(node: HandoffView, hasOpenCard: boolean): TaskBoardAssigneeChip["state"] {
  if (hasOpenCard || node.status === "waiting" && Boolean(node.question)) return "needs_input";
  if (node.status === "running" || node.status === "resume") return "running";
  if (node.status === "queued") return "queued";
  if (node.status === "waiting") return "waiting";
  if (node.status === "failed") return "failed";
  if (node.status === "cancelled") return "cancelled";
  return "completed";
}

function isLiveChildState(state: TaskBoardAssigneeChip["state"]): boolean {
  return state === "running" || state === "queued" || state === "needs_input" || state === "waiting";
}

type TaskHistory = ReturnType<typeof currentTask>;

function rootRequest(root?: HandoffView): string | undefined {
  return root?.origin?.kind === "user" ? root.origin.request : root?.text;
}

function recentFailure(rows: readonly Message[]): string | undefined {
  for (const message of [...rows].reverse()) {
    if (message.kind === "activity" && message.tool?.ok === false && !message.tool.partial) {
      const cause = failedTurnCause(message.tool.name);
      if (cause) return cause;
    }
    if (botText(message) && message.turnSucceeded === true) break;
  }
  return undefined;
}

function threadProgress(
  phase: TaskBoardPhase,
  publisher: string | null,
  task: TaskHistory,
  assignees: TaskBoardAssigneeChip[],
  assignment: (chip: TaskBoardAssigneeChip) => HandoffView | undefined,
  failed: string | undefined,
  root?: HandoffView,
  stoppedByUser = false,
): string {
  const owner = publisher ? "@" + publisher : "主控";
  const latestReply = task.latestRows.findLast(botText)?.text;
  switch (phase) {
    case "needs_input": {
      const child = assignees.find((chip) => chip.state === "needs_input");
      const detail = waitingText(openPersonWait(task.rows)?.label || root?.question || child?.summary
        || /(?:^|\n)\s*NEEDS INPUT:[ \t]*([^\n]+)/iu.exec(latestReply ?? "")?.[1]);
      return detail ? "待你确认/补充：" + detail : "待你确认或补充信息。";
    }
    case "running": {
      const child = assignees.find((chip) => chip.state === "running");
      const step = child ? child.summary || assignment(child)?.text
        : paragraph(latestReply) || task.additions.at(-1) || rootRequest(root) || task.request?.text;
      const topic = firstTopic(cleanConversationText(step));
      return (child ? "@" + child.botName : owner) + " 正在执行" + (topic ? "：" + topic : "当前任务。");
    }
    case "queued": {
      const child = assignees.find((chip) => chip.state === "queued");
      const topic = firstTopic(cleanConversationText(child ? assignment(child)?.text : task.request?.text || rootRequest(root)));
      return (child ? "@" + child.botName : owner) + " 排队等待执行" + (topic ? "：" + topic : "。");
    }
    case "verifying":
      return (assignees.some((chip) => chip.state === "completed") ? "专员已交卷，" : "") + owner + " 正在核验汇总。";
    case "failed": {
      const child = assignees.find((chip) => chip.state === "failed");
      const node = child && assignment(child);
      return failureText(failed || root?.outcomeDetail || root?.result || (node && (node.outcomeDetail || node.result)));
    }
    case "completed": {
      const chiefChip = assignees.find((chip) => chip.state === "cancelled" && chip.interruptedByChief);
      if (root?.stoppedBy?.kind === "chief") {
        const by = root.stoppedBy.botName ? `@${root.stoppedBy.botName}` : "主控";
        const label = root.stoppedBy.intervened ? "打断并干预" : "打断";
        return root.stoppedBy.reason ? `已被主控 ${by} ${label}：${root.stoppedBy.reason}` : `已被主控 ${by} ${label}。`;
      }
      if (stoppedByUser || root?.status === "cancelled" || isStoppedByUser(failed)) {
        return "已由你手动停止。";
      }
      if (chiefChip?.interruptedByChief && assignees.every((chip) => chip.state === "cancelled")) {
        const by = chiefChip.interruptedByChief.botName ? `@${chiefChip.interruptedByChief.botName}` : "主控";
        const label = chiefChip.interruptedByChief.intervened ? "打断并干预" : "打断";
        return chiefChip.interruptedByChief.reason ? `已被主控 ${by} ${label}：${chiefChip.interruptedByChief.reason}` : `已被主控 ${by} ${label}。`;
      }
      const earlierReply = task.rows.findLast((m) => botText(m) && Boolean(paragraph(m.text)))?.text;
      return paragraph(latestReply) || paragraph(earlierReply) || paragraph(root?.result)
        || (/^\s*NOTHING NEW\.?\s*$/iu.test(latestReply ?? "") ? "例行检查已完成，暂无新异常。" : "任务已完成。");
    }
    case "planning":
      return owner + " 正在拆解规格与派工规划。";
    case "manual":
      return "手动待办，等待处理。";
  }
}

function threadCopy({
  store, phase, publisher, task, texts, fallbackTitle, assignees = [], assignment = () => undefined,
  failed, manualNote, root, stoppedByUser = false,
}: {
  store: TaskBoardBuildDeps["store"];
  phase: TaskBoardPhase;
  publisher: string | null;
  task: TaskHistory;
  texts: BoardText;
  fallbackTitle?: string;
  assignees?: TaskBoardAssigneeChip[];
  assignment?: (chip: TaskBoardAssigneeChip) => HandoffView | undefined;
  failed?: string;
  manualNote?: string;
  root?: HandoffView;
  stoppedByUser?: boolean;
}): Pick<TaskBoardItem, "title" | "taskBrief" | "progressText" | "progressStep" | "summary"> {
  const { request, additions, rows } = task;
  const requestText = request?.text || texts.read(rootRequest(root));
  const requestTopic = firstTopic(requestText);
  const vague = VAGUE_QUESTION.test(texts.key(requestTopic));
  const diagnostic = vague ? diagnosticTopic(rows) : "";
  const childTitles = assignees.flatMap((chip) => {
    const saved = texts.read(store.taskByThread(chip.botId, chip.threadId)?.title);
    return saved && !VAGUE_QUESTION.test(texts.key(saved)) ? [firstTopic(saved)] : [];
  });
  const childTitle = childTitles[0];
  const conversationalAsk = /^(?:有没有|你(?:们|或者))|(?:有办法|能不能|怎么|如何|有什么|啥mcp|[吗呢？?])$/iu.test(requestTopic);
  const relatedTitle = childTitle && (!requestTopic || vague || conversationalAsk || requestTopic.includes(childTitle) || childTitle.includes(requestTopic))
    ? childTitle : "";
  const legacyTitle = request || task.freshAt ? "" : firstTopic(texts.read(fallbackTitle));
  const diagnosticTitle = diagnostic ? "排查报错：" + diagnostic : "";
  const title = clipText(request?.title || diagnosticTitle || (request
    ? relatedTitle || requestTopic
    : (root?.origin?.kind === "user" && requestTopic) || legacyTitle || relatedTitle || requestTopic) || "对话任务", 36);

  const overview = assignees.map((chip) => {
    const rawAssign = texts.read(assignment(chip)?.text)
      .replace(/^(?:请)?先(?:完整|仔细)?阅读[^，,。；;\n]*[，,。；;\s]*/iu, "");
    const savedStep = firstTopic(texts.read(store.taskByThread(chip.botId, chip.threadId)?.title));
    const assignStep = firstTopic(rawAssign);
    const step = (!rawAssign || /^(?:在独立|按规格书|主人)/.test(assignStep)) && savedStep ? savedStep : (assignStep || savedStep);
    const cleanStep = step.replace(/^负责\s*/u, "");
    return "@" + chip.botName + (cleanStep ? " 负责" + clipText(cleanStep, 24) : "");
  }).join("、");
  const supplemental = additions.filter((text) => text !== requestText).at(-1);
  const details = clipText([supplemental, overview].filter(Boolean).join("，"), 72);
  const goal = requestText || legacyTitle || relatedTitle;
  let taskBrief = clipText(goal, details ? 138 - details.length : 140);
  if (details) taskBrief = [taskBrief.replace(/[。！？!?]+$/u, ""), details].filter(Boolean).join("。");
  if (taskBrief === title) taskBrief = clipText("任务目标：" + taskBrief, 140);

  const progressText = clipText(threadProgress(phase, publisher, task, assignees, assignment, failed, root, stoppedByUser), 150);
  const progressStep = assignees.length
    ? { completed: assignees.filter((chip) => chip.state === "completed").length, total: assignees.length }
    : null;
  return { title, taskBrief, progressText, progressStep, summary: progressText || taskBrief || clipText(manualNote) };
}

function phasePriority(phase: TaskBoardPhase): number {
  switch (phase) {
    case "needs_input":
      return 0;
    case "running":
      return 1;
    case "verifying":
      return 2;
    case "planning":
      return 2;
    case "queued":
      return 3;
    case "manual":
      return 4;
    case "failed":
      return 5;
    case "completed":
      return 6;
  }
}

export function buildTaskBoard(deps: TaskBoardBuildDeps, auth: RequestAuth, now = Date.now(), options?: {
  detailId?: string; excerptLimit?: number; includeAllCompleted?: boolean;
}): TaskBoardResponse {
  const { store, db, handoffs, threadBusy, groupTurnBusy, isThreadVisible, botAvatarUrl } = deps;
  const { active, awaitingThreads, cardThreads } = deps.boardActivity();
  const cards = new Map<string, boolean>();
  const openPersonCard = (threadId: string) => {
    if (cardThreads && !cardThreads.has(threadId)) return false;
    if (!cards.has(threadId)) cards.set(threadId, deps.openPersonCard(threadId));
    return cards.get(threadId)!;
  };
  const placeholders = new Set([...store.bots, ...store.groups].map((owner) => taskKey(owner.name)));
  const key = memoizeText(taskKey);
  const texts = { key, read: memoizeText(raw => taskText(raw, placeholders, key)) };
  const database = db();
  const detailProject = options?.detailId
    ? getTaskProjectRow(database, options.detailId) ?? getTaskProjectByLeadThread(database, options.detailId)
    : null;
  const allHandoffs = handoffs({ now, detailId: options?.detailId, active });
  const storedRows = listTaskBoardRows(database);
  const rawHistoryCache = new Map<string, Message[]>();
  const filteredHistoryCache = new Map<string, Message[]>();
  const getHistory = (threadId: string) => threadHistory(store, threadId, rawHistoryCache, filteredHistoryCache);
  const singleWindowThreads = collectSingleWindowThreads(store);
  const { rows: projectRows, coveredThreads: projectThreads } = syncTaskProjects(
    { ...deps, openPersonCard, awaitingThreads }, database, allHandoffs, now, rawHistoryCache,
    detailProject ? { leadThreadId: detailProject.leadThreadId } : undefined,
  );
  const coveredThreads = new Set(projectThreads);
  const suppressThread = (threadId: string) => projectThreads.has(threadId) || singleWindowThreads.has(threadId);
  const visible = (threadId: string) => isThreadVisible(auth, threadId);
  const storedById = new Map<string, TaskBoardStoredRow>();
  for (const row of storedRows) storedById.set(row.id, row);

  const byId = new Map<string, HandoffView>();
  for (const h of allHandoffs) byId.set(h.id, h);

  // Group entire assignment trees by their root node's originThreadId (1 user conversation = 1 card).
  const rootGroups = new Map<string, {
    originThreadId: string;
    roots: HandoffView[];
    descendants: HandoffView[];
  }>();

  for (const node of allHandoffs) {
    const root = byId.get(node.rootId) ?? (!node.parentId ? node : undefined);
    if (!root) continue;
    const originThreadId = root.threadId;
    if (!originThreadId || suppressThread(originThreadId) || !visible(originThreadId)) continue;
    let bucket = rootGroups.get(originThreadId);
    if (!bucket) {
      bucket = {
        originThreadId,
        roots: [],
        descendants: [],
      };
      rootGroups.set(originThreadId, bucket);
    }
    if (!node.parentId) {
      bucket.roots.push(node);
    } else {
      bucket.descendants.push(node);
    }
  }

  const defaultExcerptLimit = options?.detailId ? 8_000 : 0;
  const items: TaskBoardItem[] = projectRows.flatMap(row => {
    if (options?.detailId && options.detailId !== row.id && options.detailId !== row.leadThreadId) return [];
    try {
      const leadCwd = store.taskByThread(row.leadBotId, row.leadThreadId)?.cwd;
      const extraSpecRoots = leadCwd ? [leadCwd] : [];
      const item = projectBoardItem(row, visible, options?.excerptLimit ?? defaultExcerptLimit, now, RECENT_COMPLETED_WINDOW_MS, extraSpecRoots);
      return item ? [item] : [];
    } catch (error) {
      console.warn(`[task-board] Failed to build project item ${row.id}:`, error);
      return [];
    }
  });
  const isLiveRootStatus = (st?: string) => st === "running" || st === "resume" || st === "queued" || st === "waiting";

  for (const bucket of rootGroups.values()) {
    const { originThreadId, roots, descendants } = bucket;
    coveredThreads.add(originThreadId);
    for (const child of descendants) {
      if (child.threadId) coveredThreads.add(child.threadId);
    }
    try {
    const storedPre = storedById.get(originThreadId);
    const stickyPre = Boolean(storedPre && (storedPre.pinned || storedPre.customTitle || storedPre.archivedAt || storedPre.manualNote));
    if (!stickyPre && !options?.detailId) {
      const hasLiveNode = roots.some((r) => isLiveRootStatus(r.status)) || descendants.some((d) => isLiveRootStatus(d.status));
      const latestNodeAt = Math.max(
        ...roots.map((r) => r.lastProgressAt ?? r.createdAt),
        ...descendants.map((d) => d.lastProgressAt ?? d.createdAt),
        0,
      );
      if (!hasLiveNode && latestNodeAt > 0 && now - latestNodeAt > RECENT_COMPLETED_WINDOW_MS && !openPersonCard(originThreadId) && !awaitingThreads.has(originThreadId)) {
        const preBotId = roots[0]?.botId ?? descendants[0]?.botId ?? "";
        const preGroupId = roots[0]?.groupId ?? descendants[0]?.groupId ?? null;
        const preBusy = preGroupId ? Boolean(groupTurnBusy?.(preGroupId, originThreadId)) : Boolean(preBotId && threadBusy(preBotId, originThreadId));
        if (!preBusy) continue;
      }
    }
    const history = getHistory(originThreadId);
    const task = currentTask(history, texts);
    const taskStart = task.request?.message.at ?? task.freshAt;
    const currentRoots = roots.filter((root) => root.createdAt >= taskStart
      && (!task.request || root.origin?.kind !== "user" || task.originQuotes.has(root.origin.request)));
    currentRoots.sort(task.request
      ? (a, b) => b.createdAt - a.createdAt || (b.lastProgressAt ?? b.createdAt) - (a.lastProgressAt ?? a.createdAt)
      : (a, b) => (b.lastProgressAt ?? b.createdAt) - (a.lastProgressAt ?? a.createdAt));
    const primaryRoot = currentRoots[0];
    const threadRoot = primaryRoot ?? roots.reduce<HandoffView | undefined>(
      (latest, root) => !latest || root.createdAt > latest.createdAt ? root : latest, undefined);
    const publisherBotId = threadRoot?.botId ?? descendants[0]?.botId ?? "";
    const groupId = threadRoot?.groupId ?? descendants[0]?.groupId ?? null;
    if (roots.length > 1 && roots.some((r) => (r.groupId ?? null) !== groupId)) {
      console.warn(`[task-board] Roots for thread ${originThreadId} have differing groupId; using root ${threadRoot?.id ?? "unknown"} (${groupId ?? "none"})`);
    }
    const stored = storedById.get(originThreadId);
    const publisherBot = publisherBotId ? store.bot(publisherBotId) : undefined;
    const group: GroupRecord | null = groupId ? (store.group(groupId) ?? null) : null;
    const publisher = publisherBot?.name ?? (publisherBotId || group?.name || null);
    const currentRootIds = new Set(currentRoots.map((root) => root.id));

    // Aggregate descendants by (botId + threadId) so repeated re-delegations to the same subthread keep latest state.
    const chipBySubthread = new Map<string, TaskBoardAssigneeChip>();
    const sortedDesc = descendants.filter((child) => currentRootIds.has(child.rootId) && visible(child.threadId) && !suppressThread(child.threadId))
      .sort((a, b) => (a.lastProgressAt ?? a.createdAt) - (b.lastProgressAt ?? b.createdAt));
    for (const child of sortedDesc) {
      const childBot = store.bot(child.botId);
      const childHasCard = isLiveRootStatus(child.status) && (openPersonCard(child.threadId) || awaitingThreads.has(child.threadId));
      const state = mapChildState(child, childHasCard);
      const key = `${child.botId}:${child.threadId}`;
      const lastActivityAt = child.lastProgressAt ?? child.startedAt ?? child.createdAt;
      const childHistory = childHasCard || state === "running"
        ? getHistory(child.threadId).filter((message) => message.at >= child.createdAt)
        : [];
      const chiefStopped = state === "cancelled" && child.stoppedBy?.kind === "chief" ? child.stoppedBy : undefined;
      const detail = chiefStopped
        ? `已被主控 ${chiefStopped.botName ? `@${chiefStopped.botName}` : ""} ${chiefStopped.intervened ? "打断并干预" : "打断"}${chiefStopped.reason ? `：${chiefStopped.reason}` : ""}`.replace(/\s+/g, " ").trim()
        : state === "needs_input" ? waitingText(child.question || openPersonWait(childHistory)?.label)
        : state === "running" ? paragraph(childHistory.findLast(botText)?.text) || child.result : child.result;
      const summary = clipText(detail || (state !== "needs_input" ? cleanConversationText(child.text) : ""), 100);
      chipBySubthread.set(key, {
        assignmentId: child.id,
        botId: child.botId,
        botName: childBot?.name ?? child.botId,
        ...(childBot?.color ? { botColor: childBot.color } : {}),
        ...(childBot && botAvatarUrl ? { botAvatarUrl: botAvatarUrl(childBot) } : {}),
        threadId: child.threadId,
        ...(child.groupId ? { groupId: child.groupId } : {}),
        state,
        ...(child.startedAt !== undefined ? { startedAt: child.startedAt } : {}),
        lastActivityAt,
        ...(summary ? { summary } : {}),
        ...(chiefStopped ? { interruptedByChief: { ...(chiefStopped.botId ? { botId: chiefStopped.botId } : {}), botName: chiefStopped.botName ?? "主控", ...(chiefStopped.reason ? { reason: chiefStopped.reason } : {}), ...(chiefStopped.intervened ? { intervened: true } : {}) } } : {}),
      });
    }

    const assignees = deduplicateAssigneeChips([...chipBySubthread.values()]).sort((a, b) => {
      const aLive = isLiveChildState(a.state) ? 0 : 1;
      const bLive = isLiveChildState(b.state) ? 0 : 1;
      if (aLive !== bLive) return aLive - bLive;
      return b.lastActivityAt - a.lastActivityAt;
    });

    const originBusy = groupId
      ? Boolean(groupTurnBusy?.(groupId, originThreadId))
      : Boolean(publisherBotId && threadBusy(publisherBotId, originThreadId));
    const originNeedsInput = openPersonCard(originThreadId) || (Boolean(primaryRoot) && awaitingThreads.has(originThreadId));
    const rootNeedsInput = primaryRoot?.status === "waiting" && Boolean(primaryRoot.question);
    const failed = recentFailure(task.latestRows);

    const anyChildNeedsInput = assignees.some((c) => c.state === "needs_input");
    const anyChildRunning = assignees.some((c) => c.state === "running");
    const anyChildQueued = assignees.some((c) => c.state === "queued");
    const anyChildFailed = assignees.some((c) => c.state === "failed");
    const allChildrenCompleted = assignees.length > 0 && assignees.every((c) => c.state === "completed");
    const anyLiveChild = assignees.some((c) => isLiveChildState(c.state));

    let phase: TaskBoardPhase;
    let status: TaskBoardStatus;
    if (originNeedsInput || anyChildNeedsInput || rootNeedsInput) {
      phase = "needs_input";
      status = "needs_input";
    } else if (anyChildRunning || (originBusy && !anyLiveChild && !allChildrenCompleted)) {
      phase = "running";
      status = "active";
    } else if (anyChildQueued || primaryRoot?.status === "queued" || primaryRoot?.status === "resume") {
      phase = "queued";
      status = "active";
    } else if (originBusy || isLiveRootStatus(primaryRoot?.status) || anyLiveChild) {
      phase = "verifying";
      status = "active";
    } else if (
      primaryRoot?.status === "cancelled"
      || (failed && isStoppedByUser(failed))
    ) {
      phase = "completed";
      status = "completed";
    } else if (
      failed || primaryRoot?.status === "failed"
      || (anyChildFailed && primaryRoot?.status !== "completed")
    ) {
      phase = "failed";
      status = "needs_input";
    } else {
      phase = "completed";
      status = "completed";
    }

    const realTimestamps = [
      ...(currentRoots.map((r) => r.lastProgressAt ?? r.createdAt)),
      ...(assignees.map((a) => a.lastActivityAt)),
      history.at(-1)?.at ?? 0,
    ].filter((t) => Number.isFinite(t) && t > 0);
    const realLastActivityAt = realTimestamps.length > 0 ? Math.max(...realTimestamps) : now;
    const allTimestamps = [...realTimestamps, ...(stored?.updatedAt && Number.isFinite(stored.updatedAt) ? [stored.updatedAt] : [])];
    const lastActivityAt = allTimestamps.length > 0 ? Math.max(...allTimestamps) : now;
    const createdAt = Math.min(...roots.map((r) => r.createdAt), stored?.createdAt ?? now);
    const effectiveArchivedAt = stored?.archivedAt && realLastActivityAt > stored.archivedAt
      ? null
      : (stored?.archivedAt ?? null);

    // Filter stale completed threads unless user pinned, custom-titled, manual-noted, or still archived
    const sticky = Boolean(
      stored && (stored.pinned || stored.customTitle || effectiveArchivedAt || stored.manualNote)
    );
    if ((status === "completed" || phase === "failed") && !sticky && now - lastActivityAt > RECENT_COMPLETED_WINDOW_MS) {
      continue;
    }

    const finalStatus: TaskBoardStatus = effectiveArchivedAt ? "archived" : status;
    const fallbackTitle = groupId ? group?.tasks?.find((item) => item.threadId === originThreadId)?.title
      : store.taskByThread(publisherBotId, originThreadId)?.title;

    items.push({
      id: originThreadId,
      kind: "thread",
      status: finalStatus,
      phase,
      ...threadCopy({
        store, phase, publisher, task, texts, fallbackTitle, assignees, failed, root: primaryRoot,
        assignment: (chip) => chip.assignmentId ? byId.get(chip.assignmentId) : undefined,
        manualNote: stored?.manualNote,
        stoppedByUser: (primaryRoot?.status === "cancelled" && primaryRoot.stoppedBy?.kind !== "chief") || isStoppedByUser(failed),
      }),
      customTitle: stored?.customTitle ?? null,
      manualNote: stored?.manualNote ?? "",
      publisherBotId: publisherBotId || null,
      publisherBotName: publisher,
      ...(publisherBot?.color ? { publisherBotColor: publisherBot.color } : {}),
      ...(publisherBot && botAvatarUrl ? { publisherBotAvatarUrl: botAvatarUrl(publisherBot) } : {}),
      originThreadId,
      groupId,
      ...(group ? { groupName: group.name } : {}),
      pinned: stored?.pinned ?? false,
      archivedAt: effectiveArchivedAt,
      createdAt,
      updatedAt: stored?.updatedAt ?? lastActivityAt,
      lastActivityAt,
      completedAt: finalStatus === "completed" ? lastActivityAt : null,
      assignees,
      assignmentCount: assignees.length,
    });
    } catch (error) {
      console.warn(`[task-board] Failed to build thread item ${originThreadId}:`, error);
    }
  }

  // Also capture currently active direct 1:1 turns or group turns that haven't delegated via coordinator yet!
  for (const bot of store.bots) {
    const tasks = store.tasks(bot.id);
    const directTasks = tasks.some((task) => task.threadId === bot.threadId) ? tasks
      : [...tasks, { threadId: bot.threadId, title: "", createdAt: bot.createdAt, updatedAt: undefined }];
    for (const task of directTasks) {
      if (coveredThreads.has(task.threadId) || isSingleWindowThread(bot, task.threadId)) continue;
      if (!isThreadVisible(auth, task.threadId)) continue;
      const busy = threadBusy(bot.id, task.threadId);
      const needsInput = openPersonCard(task.threadId) || awaitingThreads.has(task.threadId);
      const stored = storedById.get(task.threadId);
      if (!busy && !needsInput && !stored) continue;
      coveredThreads.add(task.threadId);
      try {
      const history = getHistory(task.threadId);
      const current = currentTask(history, texts);
      const failed = recentFailure(current.latestRows);
      const stopped = isStoppedByUser(failed);
      const lastActivityAt = Math.max(history.at(-1)?.at ?? 0, task.updatedAt ?? task.createdAt ?? now);
      const effectiveArchivedAt = stored?.archivedAt && (lastActivityAt > stored.archivedAt || busy || needsInput)
        ? null
        : (stored?.archivedAt ?? null);
      const phase: TaskBoardPhase = needsInput ? "needs_input" : busy ? "running" : stopped ? "completed" : failed ? "failed" : "completed";
      const status: TaskBoardStatus = effectiveArchivedAt ? "archived" : phase === "completed" ? "completed" : busy && !needsInput ? "active" : "needs_input";
      const sticky = Boolean(stored && (stored.pinned || stored.customTitle || effectiveArchivedAt || stored.manualNote));
      if ((status === "completed" || phase === "failed") && !sticky && now - lastActivityAt > RECENT_COMPLETED_WINDOW_MS) {
        continue;
      }
      items.push({
        id: task.threadId,
        kind: "thread",
        status,
        phase,
        ...threadCopy({
          store, phase, publisher: bot.name, task: current, texts, fallbackTitle: task.title,
          failed, manualNote: stored?.manualNote, stoppedByUser: stopped,
        }),
        customTitle: stored?.customTitle ?? null,
        manualNote: stored?.manualNote ?? "",
        publisherBotId: bot.id,
        publisherBotName: bot.name,
        ...(bot.color ? { publisherBotColor: bot.color } : {}),
        ...(botAvatarUrl ? { publisherBotAvatarUrl: botAvatarUrl(bot) } : {}),
        originThreadId: task.threadId,
        groupId: null,
        pinned: stored?.pinned ?? false,
        archivedAt: effectiveArchivedAt,
        createdAt: task.createdAt ?? stored?.createdAt ?? now,
        updatedAt: Math.max(lastActivityAt, stored?.updatedAt ?? 0),
        lastActivityAt,
        completedAt: status === "completed" ? lastActivityAt : null,
        assignees: [],
        assignmentCount: 0,
      });
      } catch (error) {
        console.warn(`[task-board] Failed to build direct bot task ${task.threadId}:`, error);
      }
    }
  }

  for (const group of store.groups) {
    const tasks = group.tasks?.length ? group.tasks : [{ threadId: group.threadId, title: group.name, createdAt: now, updatedAt: now }];
    for (const task of tasks) {
      if (coveredThreads.has(task.threadId)) continue;
      if (!isThreadVisible(auth, task.threadId)) continue;
      const busy = Boolean(groupTurnBusy?.(group.id, task.threadId));
      const needsInput = openPersonCard(task.threadId) || awaitingThreads.has(task.threadId);
      const stored = storedById.get(task.threadId);
      if (!busy && !needsInput && !stored) continue;
      coveredThreads.add(task.threadId);
      try {
      const history = getHistory(task.threadId);
      const current = currentTask(history, texts);
      const failed = recentFailure(current.latestRows);
      const stopped = isStoppedByUser(failed);
      const lastActivityAt = Math.max(history.at(-1)?.at ?? 0, task.updatedAt ?? task.createdAt ?? now);
      const effectiveArchivedAt = stored?.archivedAt && (lastActivityAt > stored.archivedAt || busy || needsInput)
        ? null
        : (stored?.archivedAt ?? null);
      const phase: TaskBoardPhase = needsInput ? "needs_input" : busy ? "running" : stopped ? "completed" : failed ? "failed" : "completed";
      const status: TaskBoardStatus = effectiveArchivedAt ? "archived" : phase === "completed" ? "completed" : busy && !needsInput ? "active" : "needs_input";
      const sticky = Boolean(stored && (stored.pinned || stored.customTitle || effectiveArchivedAt || stored.manualNote));
      if ((status === "completed" || phase === "failed") && !sticky && now - lastActivityAt > RECENT_COMPLETED_WINDOW_MS) {
        continue;
      }
      items.push({
        id: task.threadId,
        kind: "thread",
        status,
        phase,
        ...threadCopy({
          store, phase, publisher: group.name, task: current, texts, fallbackTitle: task.title,
          failed, manualNote: stored?.manualNote, stoppedByUser: stopped,
        }),
        customTitle: stored?.customTitle ?? null,
        manualNote: stored?.manualNote ?? "",
        publisherBotId: null,
        publisherBotName: group.name,
        originThreadId: task.threadId,
        groupId: group.id,
        groupName: group.name,
        pinned: stored?.pinned ?? false,
        archivedAt: effectiveArchivedAt,
        createdAt: task.createdAt ?? stored?.createdAt ?? now,
        updatedAt: Math.max(lastActivityAt, stored?.updatedAt ?? 0),
        lastActivityAt,
        completedAt: status === "completed" ? lastActivityAt : null,
        assignees: [],
        assignmentCount: 0,
      });
      } catch (error) {
        console.warn(`[task-board] Failed to build group task ${task.threadId}:`, error);
      }
    }
  }

  // Merge remaining persisted rows (manual todos or thread items whose coordinator history aged out).
  for (const stored of storedRows) {
    if (coveredThreads.has(stored.id)) continue;
    if (stored.kind === "thread" && stored.originThreadId && (coveredThreads.has(stored.originThreadId) || suppressThread(stored.originThreadId))) continue;
    if (stored.originThreadId && !isThreadVisible(auth, stored.originThreadId)) continue;

    if (stored.kind === "manual") {
      const bot = stored.publisherBotId ? store.bot(stored.publisherBotId) : null;
      const group = stored.groupId ? store.group(stored.groupId) : null;
      const status: TaskBoardStatus = stored.archivedAt
        ? "archived"
        : stored.completedAt
          ? "completed"
          : "active";
      const progressText = status === "archived" ? "手动待办已归档。" : status === "completed" ? "手动待办已完成。" : "手动待办，等待处理。";
      items.push({
        id: stored.id,
        kind: "manual",
        status,
        phase: status === "completed" ? "completed" : "manual",
        title: clipText(stored.customTitle, 36) || "手动待办",
        customTitle: stored.customTitle,
        taskBrief: "",
        progressText,
        progressStep: null,
        summary: progressText,
        manualNote: stored.manualNote,
        publisherBotId: stored.publisherBotId,
        publisherBotName: bot?.name ?? group?.name ?? null,
        ...(bot?.color ? { publisherBotColor: bot.color } : {}),
        ...(bot && botAvatarUrl ? { publisherBotAvatarUrl: botAvatarUrl(bot) } : {}),
        originThreadId: stored.originThreadId,
        groupId: stored.groupId,
        ...(group ? { groupName: group.name } : {}),
        pinned: stored.pinned,
        archivedAt: stored.archivedAt,
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
        lastActivityAt: stored.updatedAt,
        completedAt: stored.completedAt,
        assignees: [],
        assignmentCount: 0,
      });
    } else if (stored.originThreadId) {
      try {
      const ownerBot = stored.publisherBotId
        ? store.bot(stored.publisherBotId)
        : store.botByThread(stored.originThreadId);
      const ownerGroup = stored.groupId
        ? store.group(stored.groupId)
        : store.groupByThread(stored.originThreadId);
      const task = currentTask(getHistory(stored.originThreadId), texts);
      const failed = recentFailure(task.latestRows);
      const stopped = isStoppedByUser(failed);
      const staleFailure = Boolean(failed && !stopped && now - stored.updatedAt > RECENT_COMPLETED_WINDOW_MS);
      const phase: TaskBoardPhase = stopped || staleFailure ? "completed" : failed ? "failed" : "completed";
      const status: TaskBoardStatus = stored.archivedAt ? "archived" : phase === "failed" ? "needs_input" : "completed";
      const publisher = ownerBot?.name ?? ownerGroup?.name ?? null;
      items.push({
        id: stored.id,
        kind: "thread",
        status,
        phase,
        ...threadCopy({
          store, phase, publisher, task, texts, failed, manualNote: stored.manualNote,
          stoppedByUser: stopped,
          fallbackTitle: ownerGroup?.tasks?.find((item) => item.threadId === stored.originThreadId)?.title
            ?? (ownerBot ? store.taskByThread(ownerBot.id, stored.originThreadId)?.title : undefined),
        }),
        customTitle: stored.customTitle,
        manualNote: stored.manualNote,
        publisherBotId: ownerBot?.id ?? null,
        publisherBotName: publisher,
        ...(ownerBot?.color ? { publisherBotColor: ownerBot.color } : {}),
        ...(ownerBot && botAvatarUrl ? { publisherBotAvatarUrl: botAvatarUrl(ownerBot) } : {}),
        originThreadId: stored.originThreadId,
        groupId: ownerGroup?.id ?? stored.groupId,
        ...(ownerGroup ? { groupName: ownerGroup.name } : {}),
        pinned: stored.pinned,
        archivedAt: stored.archivedAt,
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
        lastActivityAt: stored.updatedAt,
        completedAt: phase === "failed" ? null : stored.completedAt ?? stored.updatedAt,
        assignees: [],
        assignmentCount: 0,
      });
      } catch (error) {
        console.warn(`[task-board] Failed to build stored thread item ${stored.id}:`, error);
      }
    }
  }

  // Sort and trim recent completed list so board stays crisp
  const compareItems = (a: TaskBoardItem, b: TaskBoardItem) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const statusOrder = (s: TaskBoardStatus) => (s === "needs_input" ? 0 : s === "active" ? 1 : s === "completed" ? 2 : 3);
    const so = statusOrder(a.status) - statusOrder(b.status);
    if (so !== 0) return so;
    const po = phasePriority(a.phase) - phasePriority(b.phase);
    if (po !== 0) return po;
    return b.lastActivityAt - a.lastActivityAt;
  };
  items.sort(compareItems);

  let completedSeen = 0;
  const trimmed = items.flatMap((item): TaskBoardItem[] => {
    if (options?.detailId) return item.id === options.detailId || item.leadThreadId === options.detailId ? [item] : [];
    if (item.status !== "completed" || item.pinned) return [item];
    if (item.kind !== "project" && (item.customTitle || item.manualNote)) return [item];
    completedSeen += 1;
    if (options?.includeAllCompleted || completedSeen <= MAX_RECENT_COMPLETED) return [item];
    return item.kind === "project" ? [{
      ...item, status: "archived", archivedAt: item.archivedAt ?? item.completedAt ?? item.lastActivityAt,
    }] : [];
  }).sort(compareItems);

  const counts = {
    active: trimmed.filter((i) => i.status === "active").length,
    needsInput: trimmed.filter((i) => i.status === "needs_input").length,
    completed: trimmed.filter((i) => i.status === "completed").length,
    archived: trimmed.filter((i) => i.status === "archived").length,
  };

  return { items: trimmed, counts, updatedAt: now };
}
