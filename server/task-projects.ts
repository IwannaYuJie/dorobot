import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { redactSecretsInText } from "../shared/redact.ts";
import { deduplicateAssigneeChips, type TaskBoardAssigneeChip, type TaskBoardItem, type TaskBoardPhase } from "../shared/task-board.ts";
import { ATTACHMENTS_DIR } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import type { HandoffView } from "./coordinator.ts";
import { captureVerbatimRequest, VERBATIM_MAX } from "./runtime/verbatim-request.ts";
import { resolveSingleWindowThreadId, type BotRecord, type Message, type TaskRecord } from "./store.ts";
import {
  dismissedTaskProjectThreads, getTaskBoardRow, listTaskProjectRows, purgeGhostTaskProjectRow, upsertTaskProjectRow, type TaskProjectRow,
} from "./task-board-db.ts";
import type { TaskBoardBuildDeps } from "./task-board.ts";

const GENERIC_TITLE = /^(?:new\s+thread|untitled(?:\s+(?:task|thread|chat))?|(?:新(?:建)?|未命名)(?:会话|对话|线程|任务)|subtask|@.+?\s*[·•]\s*(?:work|consult|assignment|notify))$/iu;
const VERSION = /\bv?\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?/iu;
const PROJECT_SPEC = /(?<![A-Za-z0-9:._/-])\/(?:[^\s"'\x60<>]+\/)*projects\/[^\s"'\x60<>]+\.md\b/iu;

export function isProjectLeadBot(bot: Pick<BotRecord, "id" | "name" | "title">): boolean {
  const configuredLeadId = process.env.DORO_PROJECT_LEAD_ID?.trim();
  return (Boolean(configuredLeadId) && bot.id === configuredLeadId)
    || /项目主管|project\s*lead/iu.test(bot.name)
    || /项目主管/u.test(bot.title ?? "");
}

export function isSingleWindowThread(bot: BotRecord | undefined | null, threadId: string): boolean {
  return Boolean(bot?.singleWindowMode && resolveSingleWindowThreadId(bot) === threadId);
}

export function collectSingleWindowThreads(store: Pick<ProjectStore, "bots" | "tasks">): Set<string> {
  const singleWindowThreads = new Set<string>();
  for (const bot of store.bots) {
    if (!bot.singleWindowMode) continue;
    const resolved = resolveSingleWindowThreadId(bot);
    if (resolved) singleWindowThreads.add(resolved);
    if (bot.pinnedMainThreadId) singleWindowThreads.add(bot.pinnedMainThreadId);
    if (bot.threadId) singleWindowThreads.add(bot.threadId);
    for (const task of store.tasks(bot.id)) {
      if (isSingleWindowThread(bot, task.threadId)) singleWindowThreads.add(task.threadId);
    }
  }
  return singleWindowThreads;
}

function isWithin(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return Boolean(suffix && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

export function allowedSpecRoots(extraRoots: readonly string[] = []): string[] {
  const dataDir = resolve(DATA_DIR);
  const roots = [join(dataDir, "projects"), join(dataDir, "task-workspaces"), join(dataDir, "workspaces")];
  const fsRoot = resolve("/");
  for (const extra of extraRoots) {
    if (!extra || !isAbsolute(extra)) continue;
    const resolved = resolve(extra);
    if (resolved === dataDir || resolved === fsRoot) continue;
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

export function isAllowedSpecPath(path: string | null | undefined, extraRoots: readonly string[] = []): boolean {
  if (!path || !isAbsolute(path) || !/\.md$/iu.test(path)) return false;
  const roots = allowedSpecRoots(extraRoots);
  const lexical = resolve(path);
  const root = roots.find(one => isWithin(one, lexical));
  if (!root) return false;
  if (!existsSync(root)) return true;
  try {
    const realRoot = realpathSync(root);
    if (existsSync(lexical)) {
      return isWithin(realRoot, realpathSync(lexical));
    }
    let parent = dirname(lexical);
    while (parent !== dirname(parent) && !existsSync(parent)) parent = dirname(parent);
    if (!existsSync(parent)) return false;
    const realParent = realpathSync(parent);
    return realParent === realRoot || isWithin(realRoot, realParent);
  } catch {
    return false;
  }
}

export function projectSpecExcerpt(path: string | null, limit: number, extraRoots: readonly string[] = []): string {
  if (!path || !isAbsolute(path) || !/\.md$/iu.test(path) || limit <= 0) return "";
  const roots = allowedSpecRoots(extraRoots);
  const lexical = resolve(path);
  const root = roots.find(one => isWithin(one, lexical));
  if (!root) return "";
  let fd: number | undefined;
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(lexical);
    if (!isWithin(realRoot, real)) return "";
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const openedPath = process.platform === "linux" ? realpathSync(`/proc/self/fd/${fd}`) : realpathSync(lexical);
    if (openedPath !== real || !fstatSync(fd).isFile()) return "";
    const buffer = Buffer.alloc(limit * 4);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return redactSecretsInText(buffer.toString("utf8", 0, bytes)).slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface ProjectTask { bot: BotRecord; task: TaskRecord }
type ProjectStore = TaskBoardBuildDeps["store"];
type ProjectDeps = Pick<TaskBoardBuildDeps, "store" | "threadBusy" | "openPersonCard" | "botAvatarUrl"> & { awaitingThreads: ReadonlySet<string> };
type ProjectRound = TaskProjectRow["iterations"][number];

const timeOf = (node: HandoffView) => node.lastProgressAt ?? node.startedAt ?? node.createdAt;

function isLiveHandoff(node: HandoffView): boolean {
  return ["source", "queued", "running", "waiting", "resume"].includes(node.status);
}

function latestHandoff(nodes: readonly HandoffView[]): HandoffView | undefined {
  return nodes.reduce<HandoffView | undefined>((best, node) =>
    !best || timeOf(node) >= timeOf(best) ? node : best, undefined);
}

function selectHandoff(nodes: readonly HandoffView[]): HandoffView | undefined {
  const live = nodes.filter(isLiveHandoff);
  return latestHandoff(live.filter(node => node.question)) ?? latestHandoff(live) ?? latestHandoff(nodes);
}

function latestCompletedRound(rounds: readonly ProjectRound[]): ProjectRound | undefined {
  return rounds.reduce<ProjectRound | undefined>((best, round) =>
    round.completedAt != null && round.completedAt >= (best?.completedAt ?? 0) ? round : best, undefined);
}

function activeSince(rounds: readonly ProjectRound[]): number {
  const newestFirst = rounds.toSorted((a, b) => b.requestedAt - a.requestedAt);
  let since = newestFirst[0]?.requestedAt ?? 0;
  for (const round of newestFirst) {
    if (round.completedAt == null || round.completedAt >= since) since = round.requestedAt;
  }
  return since;
}

function isChief(bot: BotRecord | undefined | null): boolean {
  return Boolean(bot && (bot.chiefOfStaff || bot.singleWindowMode));
}

function shortText(text: string | undefined, limit: number): string {
  return redactSecretsInText(text ?? "").replace(/\s+/gu, " ").trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

type ThreadMessageCache = Map<string, Message[]>;

function threadMessages(store: ProjectStore, threadId: string, cache?: ThreadMessageCache): Message[] {
  const cached = cache?.get(threadId);
  if (cached) return cached;
  const messages = store.activePathTail?.(threadId, 40) ?? store.activePath?.(threadId) ?? store.messagesTail?.(threadId, 40).messages ?? [];
  cache?.set(threadId, messages);
  return messages;
}

function hasProjectRequest(store: ProjectStore, threadId: string, cache?: ThreadMessageCache): boolean {
  return threadMessages(store, threadId, cache).some(message =>
    (message.role === "user" || message.roomRequest?.phase === "request") &&
    Boolean(message.text?.trim() || message.attachments?.length));
}

function historyState(deps: ProjectDeps, { bot, task }: ProjectTask, since: number, cache?: ThreadMessageCache): Pick<TaskBoardAssigneeChip, "state" | "summary" | "lastActivityAt"> {
  const { threadId } = task;
  const lastActivityAt = task.updatedAt ?? task.createdAt;
  if (deps.openPersonCard(threadId) || deps.awaitingThreads.has(threadId)) return { state: "needs_input", lastActivityAt };
  if (deps.threadBusy(bot.id, threadId)) return { state: "running", lastActivityAt };
  if (lastActivityAt < since) return { state: "waiting", lastActivityAt };
  const history = threadMessages(deps.store, threadId, cache);
  const request = history.findLast(message => message.at >= since && (message.role === "user" || message.roomRequest?.phase === "request"));
  const result = history.findLast(message => message.at >= (request?.at ?? since) && message.role === "bot" &&
    message.kind === "text" && message.text && !message.peerAsk && !message.sentInTurn && message.roomRequest?.phase !== "request");
  if (request?.requestPending === true) return { state: "waiting", lastActivityAt };
  const failure = history.findLast(message => message.at >= (request?.at ?? since) && message.tool?.ok === false && !message.tool.partial);
  if (failure && failure.at >= (result?.at ?? 0)) return { state: "failed", lastActivityAt, summary: shortText(failure.text, 160) };
  return task.closedBy || result
    ? { state: "completed", lastActivityAt, summary: shortText(result?.text, 160) }
    : { state: "waiting", lastActivityAt };
}

function handoffState(deps: ProjectDeps, node: HandoffView): Pick<TaskBoardAssigneeChip, "state" | "summary" | "lastActivityAt" | "startedAt" | "interruptedByChief"> {
  const live = isLiveHandoff(node);
  const state = (live && (node.question || deps.openPersonCard(node.threadId) || deps.awaitingThreads.has(node.threadId))) ? "needs_input"
    : node.status === "source" || node.status === "resume" ? "running" : node.status;
  const chiefStopped = state === "cancelled" && node.stoppedBy?.kind === "chief" ? node.stoppedBy : undefined;
  return {
    state,
    summary: shortText(node.question || node.outcomeDetail || node.result || node.text, 160),
    lastActivityAt: timeOf(node),
    startedAt: node.startedAt,
    ...(chiefStopped ? { interruptedByChief: { ...(chiefStopped.botId ? { botId: chiefStopped.botId } : {}), botName: chiefStopped.botName ?? "主控", ...(chiefStopped.reason ? { reason: chiefStopped.reason } : {}), ...(chiefStopped.intervened ? { intervened: true } : {}) } } : {}),
  };
}

function chip(deps: ProjectDeps, thread: ProjectTask, depth: number, parentAssignmentId: string | null, node?: HandoffView, since = 0, cache?: ThreadMessageCache): TaskBoardAssigneeChip {
  const { bot, task } = thread;
  return {
    ...(node ? handoffState(deps, node) : historyState(deps, thread, since, cache)),
    assignmentId: node?.id ?? task.openedBy?.delegationId ?? task.threadId,
    parentAssignmentId,
    role: depth === 0 ? "lead" : "specialist",
    depth,
    botId: bot.id,
    botName: bot.name,
    botColor: bot.color,
    ...(deps.botAvatarUrl ? { botAvatarUrl: deps.botAvatarUrl(bot) } : {}),
    threadId: task.threadId,
    startedAt: node?.startedAt ?? task.openedBy?.at ?? task.createdAt,
  };
}

function specPathFor(task: TaskRecord, source: string): string | null {
  return PROJECT_SPEC.exec(source)?.[0] ?? (task.cwd && isAbsolute(task.cwd) ? join(task.cwd, "spec.md") : null);
}

function fallbackRequest(lead: ProjectTask, chiefThreadId: string | undefined, at: number, store: ProjectStore, cache?: ThreadMessageCache) {
  if (chiefThreadId) {
    const history = threadMessages(store, chiefThreadId, cache).filter(message => message.at <= at);
    const request = history.findLast(message => message.role === "user" && message.kind === "text" && Boolean(message.text?.trim()));
    const snapshot = request && captureVerbatimRequest(history, chiefThreadId, request.id);
    if (snapshot?.verbatimText) return snapshot;
  }
  const text = threadMessages(store, lead.task.threadId, cache).find(message =>
    message.roomRequest?.phase === "request" || (message.role === "user" && message.kind === "text" && Boolean(message.text?.trim())))?.text ?? "";
  return { verbatimText: redactSecretsInText(text).slice(0, VERBATIM_MAX) };
}

function hasUserProjectData(row: TaskProjectRow): boolean {
  return Boolean(
    row.customTitle?.trim()
    || row.manualNote.trim()
    || row.verificationSummary.trim()
    || row.pinned
    || row.iterations.length > 0,
  );
}

function projectPhase(lead: TaskBoardAssigneeChip, specialists: TaskBoardAssigneeChip[], manuallyCompleted: boolean): TaskBoardPhase {
  if (lead.state === "needs_input" || specialists.some(person => person.state === "needs_input")) return "needs_input";
  if (specialists.some(person => person.state === "running")) return "running";
  if (specialists.some(person => person.state === "queued")) return "queued";
  if (manuallyCompleted || lead.state === "completed") return "completed";
  if (lead.state === "failed") return "failed";
  if (lead.state === "cancelled") return "completed";
  if (specialists.some(person => person.state === "failed")) return "failed";
  if (specialists.length && specialists.every(person => person.state === "completed" || person.state === "cancelled")) {
    return specialists.some(person => person.state === "completed") ? "verifying" : "completed";
  }
  if (lead.state === "queued") return "queued";
  if (lead.state === "running") return "running";
  if (specialists.some(person => person.state === "waiting")) return "running";
  return specialists.length ? "needs_input" : "planning";
}

function persistedProject(row: TaskProjectRow, previous: TaskProjectRow | undefined, db: DatabaseSync): TaskProjectRow {
  if (previous && JSON.stringify(row) === JSON.stringify(previous)) return previous;
  return upsertTaskProjectRow(db, row);
}

export function syncTaskProjects(
  deps: ProjectDeps,
  db: DatabaseSync,
  handoffs: readonly HandoffView[],
  now: number,
  messageCache: ThreadMessageCache = new Map(),
  options?: { leadThreadId?: string },
): {
  rows: TaskProjectRow[]; coveredThreads: Set<string>;
} {
  const scopedLeadThreadId = options?.leadThreadId;
  const stored = new Map(listTaskProjectRows(db).map(row => [row.leadThreadId, row]));
  const storedLeadBotIds = new Set([...stored.values()].map(row => row.leadBotId));
  const dismissed = dismissedTaskProjectThreads(db);
  const threads = new Map<string, ProjectTask>();
  const candidateLeads = new Map<string, ProjectTask>();
  for (const bot of deps.store.bots) {
    const lead = isProjectLeadBot(bot) || storedLeadBotIds.has(bot.id);
    for (const task of deps.store.tasks(bot.id)) {
      if (task.routineRunId) continue;
      const value = { bot, task };
      threads.set(task.threadId, value);
      if (lead) candidateLeads.set(task.threadId, value);
    }
  }
  const coveredThreads = new Set([...candidateLeads.keys(), ...dismissed]);
  const byId = new Map(handoffs.map(node => [node.id, node]));
  const byThread = new Map<string, HandoffView[]>();
  for (const node of handoffs) {
    if (node.mode === "consult" || node.groupId) continue;
    const nodes = byThread.get(node.threadId) ?? [];
    nodes.push(node);
    byThread.set(node.threadId, nodes);
  }
  for (const nodes of byThread.values()) nodes.sort((a, b) => a.createdAt - b.createdAt);

  const externalHandoff = (nodes: readonly HandoffView[], botId: string) => nodes.find(node => {
    const sender = node.parentId ? byId.get(node.parentId) : undefined;
    return sender && sender.botId !== botId;
  });
  const leads = new Map<string, ProjectTask>();
  for (const [threadId, candidate] of candidateLeads) {
    if (scopedLeadThreadId && threadId !== scopedLeadThreadId) {
      if (stored.has(threadId)) leads.set(threadId, candidate);
      continue;
    }
    const { bot, task } = candidate;
    const external = externalHandoff(byThread.get(threadId) ?? [], bot.id);
    const openedBy = task.openedBy;
    const prev = stored.get(threadId);
    if (openedBy?.botId === bot.id && !external && !(prev && hasUserProjectData(prev))) continue;
    const historical = Boolean(prev && (
      hasUserProjectData(prev)
      || prev.verbatimRequest.trim()
      || prev.taskBrief.trim()
      || prev.assignees.length > 1
      || prev.completedAt !== null
    ));
    if (external || openedBy || historical || hasProjectRequest(deps.store, threadId, messageCache)) leads.set(threadId, candidate);
  }
  const hiddenRows = new Set<string>();
  if (!scopedLeadThreadId) for (const [threadId, row] of stored) {
    if (leads.has(threadId)) continue;
    coveredThreads.add(threadId);
    // Never physically delete rows with user-authored fields during a read-path sync; only purge empty ghost rows.
    if (!hasUserProjectData(row)) {
      purgeGhostTaskProjectRow(db, row.id);
      stored.delete(threadId);
    } else {
      hiddenRows.add(threadId);
    }
  }

  const singleWindowThreads = collectSingleWindowThreads(deps.store);
  const parentFor = (thread: ProjectTask): string | undefined => {
    const { task } = thread;
    if (singleWindowThreads.has(task.threadId)) return undefined;
    const nodes = byThread.get(task.threadId);
    for (const node of [...(nodes ?? [])].reverse()) {
      if (!node.parentId) continue;
      const parentThread = byId.get(node.parentId)?.threadId
        ?? (threads.has(node.parentId) ? node.parentId : undefined) ?? task.openedBy?.threadId
        ?? byId.get(node.rootId)?.threadId ?? (threads.has(node.rootId) ? node.rootId : undefined);
      if (parentThread && parentThread !== task.threadId) return parentThread;
    }
    const opener = task.openedBy;
    if (opener?.threadId) return opener.threadId;
    if (!opener) return undefined;
    const delegation = opener.delegationId && byId.get(opener.delegationId);
    const parent = delegation && delegation.parentId && byId.get(delegation.parentId);
    if (parent) return parent.threadId;
    const eligibleLeads = [...leads.values()].filter(lead => lead.bot.id === opener.botId && lead.task.createdAt <= opener.at);
    if (opener.botId === thread.bot.id) {
      const source = [...candidateLeads.values()].find(candidate => candidate.bot.id === opener.botId &&
        candidate.task.threadId !== task.threadId && candidate.task.createdAt <= opener.at &&
        threadMessages(deps.store, candidate.task.threadId, messageCache).some(message => message.at >= opener.at &&
          message.threadRef?.botId === thread.bot.id && message.threadRef.threadId === task.threadId));
      return source?.task.threadId ?? (eligibleLeads.length === 1 ? eligibleLeads[0]?.task.threadId : undefined);
    }
    return eligibleLeads.sort((a, b) => b.task.createdAt - a.task.createdAt)[0]?.task.threadId;
  };
  const children = new Map<string, ProjectTask[]>();
  for (const thread of threads.values()) {
    const { threadId, openedBy, closedBy } = thread.task;
    if (leads.has(threadId) || singleWindowThreads.has(threadId)) continue;
    if (candidateLeads.has(threadId) && openedBy?.botId === thread.bot.id && !closedBy && !byThread.has(threadId) &&
        !deps.threadBusy(thread.bot.id, threadId) && !deps.openPersonCard(threadId) && !deps.awaitingThreads.has(threadId) &&
        !hasProjectRequest(deps.store, threadId, messageCache)) continue;
    const parent = parentFor(thread);
    if (!parent || singleWindowThreads.has(parent)) continue;
    const descendants = children.get(parent) ?? [];
    descendants.push(thread);
    children.set(parent, descendants);
  }

  const singleChief = deps.store.bots.filter(bot => bot.singleWindowMode);
  db.exec("SAVEPOINT sync_task_projects");
  try {
  for (const [threadId, lead] of leads) {
    if (scopedLeadThreadId && threadId !== scopedLeadThreadId) continue;
    try {
    const seen = new Set([threadId]);
    const prev = stored.get(threadId);
    const leadNodes = byThread.get(threadId) ?? [];
    const initial = externalHandoff(leadNodes, lead.bot.id) ?? leadNodes.find(node => node.parentId && !byId.has(node.parentId));
    const parent = initial?.parentId ? byId.get(initial.parentId) : undefined;
    const openedBy = lead.task.openedBy;
    const legacy = prev ? null : getTaskBoardRow(db, threadId);
    const chiefId = prev?.chiefBotId ?? parent?.botId ?? openedBy?.botId ?? (singleChief.length === 1 ? singleChief[0]!.id : null);
    const chief = chiefId ? deps.store.bot(chiefId) : undefined;
    const chiefThreadId = prev?.chiefMainThreadId ?? initial?.requestSnapshot?.sourceThreadId ?? parent?.threadId ?? openedBy?.threadId
      ?? (chief?.singleWindowMode ? resolveSingleWindowThreadId(chief) : null);
    const dispatches = leadNodes.filter(node => {
      if (!node.parentId) return false;
      const sender = byId.get(node.parentId);
      return node === initial || (sender && sender.botId !== lead.bot.id && (isChief(deps.store.bot(sender.botId)) || sender.botId === chiefId));
    });
    const brief = initial?.text ?? threadMessages(deps.store, threadId, messageCache).find(message =>
      message.roomRequest?.phase === "request" || (message.role === "user" && message.kind === "text"))?.text ?? "";
    const request = initial?.requestSnapshot;
    const firstAt = initial?.createdAt ?? lead.task.createdAt;
    const fallback = prev?.verbatimRequest || request?.verbatimText ? undefined
      : fallbackRequest(lead, parent?.threadId ?? openedBy?.threadId, firstAt, deps.store, messageCache);
    const original = prev?.verbatimRequest || request?.verbatimText || fallback?.verbatimText
      || (initial?.origin?.kind === "user" ? initial.origin.request : "") || redactSecretsInText(brief).slice(0, VERBATIM_MAX);
    const title = shortText(lead.task.title, 200);
    const recentDispatch = dispatches.at(-1);
    const version = VERSION.exec([recentDispatch?.requestSnapshot?.verbatimText, recentDispatch?.text, title, brief, original].join("\n"))?.[0] ?? null;
    const iterations = (prev?.iterations ?? []).map(round => ({ ...round }));
    let newRound = false;
    for (const dispatch of dispatches) {
      const userPrompt = dispatch.requestSnapshot?.verbatimText || (dispatch.origin?.kind === "user" ? dispatch.origin.request : "") || redactSecretsInText(dispatch.text);
      let round = iterations.find(one => one.assignmentId === dispatch.id || (!one.assignmentId && one.requestedAt === dispatch.createdAt));
      if (!round && iterations.length === 1 && !iterations[0]!.assignmentId && iterations[0]!.completedAt == null) {
        round = iterations[0]!;
        Object.assign(round, { requestedAt: dispatch.createdAt, userPrompt });
        newRound = true;
      }
      if (!round) {
        round = { round: iterations.length + 1, assignmentId: dispatch.id, requestedAt: dispatch.createdAt, userPrompt };
        iterations.push(round);
        newRound = true;
      }
      round.assignmentId = dispatch.id;
      if (isLiveHandoff(dispatch)) {
        delete round.completedAt;
      } else {
        round.completedAt = timeOf(dispatch);
        const result = dispatch.result || dispatch.outcomeDetail;
        if (result) round.summary = shortText(result, 500);
      }
    }
    if (!iterations.length) iterations.push({ round: 1, requestedAt: firstAt, userPrompt: original });
    const since = activeSince(iterations);
    const leadNode = selectHandoff(leadNodes);
    const liveLead = leadNode && isLiveHandoff(leadNode);
    const leadBusy = deps.threadBusy(lead.bot.id, threadId);
    const pendingDispatch = iterations.some(round => round.assignmentId && round.completedAt == null);
    const leader = chip(deps, lead, 0, null, leadNode, since, messageCache);
    if (!leadNode && prev?.assignees[0]?.assignmentId) leader.assignmentId = prev.assignees[0].assignmentId;
    const savedByThread = new Map(prev?.assignees.map(person => [person.threadId, person]));
    const savedLead = savedByThread.get(threadId);
    if (!leadNode && savedLead?.state === "completed" && leader.state === "waiting") {
      leader.state = savedLead.state;
      leader.summary = savedLead.summary;
      leader.lastActivityAt = Math.max(leader.lastActivityAt, savedLead.lastActivityAt);
    }
    if (leadBusy || (!liveLead && pendingDispatch)) {
      leader.state = leader.state === "needs_input" || deps.openPersonCard(threadId) || deps.awaitingThreads.has(threadId)
        ? "needs_input" : "running";
    }
    const blockedThreads = new Set(singleWindowThreads);
    if (chiefThreadId) blockedThreads.add(chiefThreadId);
    if (prev?.chiefMainThreadId) blockedThreads.add(prev.chiefMainThreadId);
    const specialists = new Map<string, TaskBoardAssigneeChip>();
    const visit = (parentChip: TaskBoardAssigneeChip) => {
      if (blockedThreads.has(parentChip.threadId)) return;
      for (const child of children.get(parentChip.threadId) ?? []) {
        const id = child.task.threadId;
        if (seen.has(id) || blockedThreads.has(id)) continue;
        seen.add(id);
        coveredThreads.add(id);
        const node = selectHandoff(byThread.get(id) ?? []);
        const next = chip(deps, child, (parentChip.depth ?? 0) + 1, parentChip.assignmentId ?? null, node, 0, messageCache);
        const saved = savedByThread.get(id);
        if (!node && saved) {
          next.assignmentId = saved.assignmentId ?? next.assignmentId;
          if (next.state === "waiting" && (saved.state === "completed" || saved.state === "failed" || saved.state === "cancelled")) {
            next.state = saved.state;
            next.summary = saved.summary;
            next.lastActivityAt = Math.max(next.lastActivityAt, saved.lastActivityAt);
          }
        }
        specialists.set(id, next);
        visit(next);
      }
    };
    visit(leader);
    const savedSpecialists = (prev?.assignees ?? []).filter(saved => saved.role === "specialist");
    const rejectedThreads = new Set<string>();
    const droppedAssignmentIds = new Set<string>();
    const droppedSpecialists: TaskBoardAssigneeChip[] = [];
    const rejectSaved = (saved: TaskBoardAssigneeChip) => {
      rejectedThreads.add(saved.threadId);
      droppedSpecialists.push(saved);
      if (saved.assignmentId) droppedAssignmentIds.add(saved.assignmentId);
    };
    for (const saved of savedSpecialists) {
      if (specialists.has(saved.threadId)) continue;
      const thread = threads.get(saved.threadId);
      const externalParent = thread ? parentFor(thread) : undefined;
      if (
        blockedThreads.has(saved.threadId)
        || !thread
        || leads.has(saved.threadId)
        || (externalParent && !seen.has(saved.threadId))
      ) {
        rejectSaved(saved);
      }
    }
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const saved of savedSpecialists) {
        if (specialists.has(saved.threadId) || rejectedThreads.has(saved.threadId)) continue;
        if (saved.parentAssignmentId && droppedAssignmentIds.has(saved.parentAssignmentId)) {
          rejectSaved(saved);
          propagated = true;
        }
      }
    }
    for (const saved of savedSpecialists) {
      if (specialists.has(saved.threadId) || rejectedThreads.has(saved.threadId)) continue;
      specialists.set(saved.threadId, saved);
      coveredThreads.add(saved.threadId);
    }
    if (dismissed.has(threadId)) continue;
    const all = [...specialists.values()];
    const activeChildren = all.filter(child => child.lastActivityAt >= since);
    const latestMsgAt = threadMessages(deps.store, threadId, messageCache).at(-1)?.at ?? 0;
    const wokeFromArchive = Boolean(prev?.archivedAt != null && (newRound || liveLead || leadBusy || pendingDispatch || latestMsgAt > prev.archivedAt));
    const directFollowUp = Boolean(prev?.completedAt != null && threadMessages(deps.store, threadId, messageCache).some(
      message => message.at > prev.completedAt! && (message.role === "user" || message.roomRequest?.phase === "request"),
    ));
    if (directFollowUp && !liveLead && !leadBusy) {
      const directState = historyState(deps, lead, prev!.completedAt! + 1, messageCache);
      leader.state = directState.state;
      if (directState.summary) leader.summary = directState.summary;
      leader.lastActivityAt = Math.max(leader.lastActivityAt, directState.lastActivityAt, latestMsgAt);
    }
    const storedCompletedAt = newRound || liveLead || leadBusy || pendingDispatch || (directFollowUp && leader.state !== "completed")
      ? null : prev?.completedAt ?? legacy?.completedAt ?? null;
    const phase = projectPhase(leader, activeChildren, storedCompletedAt !== null);
    const lastIteration = iterations.at(-1)!;
    const latestRound = latestCompletedRound(iterations);
    const completedAt = phase === "completed" ? Math.max(storedCompletedAt ?? 0, latestRound?.completedAt ?? 0, leader.lastActivityAt) : null;
    if (completedAt !== null) {
      if (lastIteration.completedAt == null) {
        lastIteration.completedAt = completedAt;
        if (leader.summary) lastIteration.summary = leader.summary;
      }
      if (latestRound?.summary && latestRound.completedAt != null && latestRound.completedAt >= leader.lastActivityAt) {
        leader.summary = shortText(latestRound.summary, 160);
        leader.lastActivityAt = latestRound.completedAt;
      }
    }

    const slug = prev?.slug || (title && !GENERIC_TITLE.test(title) ? title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/gu, "") : "") || threadId;
    const row: TaskProjectRow = {
      id: prev?.id ?? "proj_" + threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16),
      slug,
      chiefBotId: chiefId,
      chiefMainThreadId: chiefThreadId,
      leadBotId: lead.bot.id,
      leadThreadId: threadId,
      title: title && !GENERIC_TITLE.test(title) ? title : prev?.title || shortText(brief.trim().split("\n", 1)[0], 200) || version || "项目",
      customTitle: prev ? prev.customTitle : legacy?.customTitle ?? null,
      versionTag: prev && !newRound ? prev.versionTag : version ?? prev?.versionTag ?? null,
      verbatimRequest: original,
      verbatimAttachments: prev?.verbatimAttachments.length ? prev.verbatimAttachments
        : request?.verbatimAttachments ?? fallback?.verbatimAttachments ?? [],
      specPath: prev ? prev.specPath : specPathFor(lead.task, brief + "\n" + original),
      taskBrief: prev?.taskBrief || shortText(brief || original, 700),
      verificationSummary: prev?.verificationSummary ?? "",
      manualNote: prev?.manualNote ?? legacy?.manualNote ?? "",
      iterations,
      assignees: [leader, ...all],
      pinned: prev?.pinned ?? legacy?.pinned ?? false,
      archivedAt: (newRound || wokeFromArchive) && prev ? null : prev ? prev.archivedAt : legacy?.archivedAt ?? lead.task.archivedAt ?? null,
      completedAt,
      createdAt: prev?.createdAt ?? lead.task.createdAt,
      updatedAt: (() => {
        const maxDroppedActivity = droppedSpecialists.reduce((max, person) => Math.max(max, person.lastActivityAt), 0);
        const baseUpdatedAt = prev && maxDroppedActivity > 0 && prev.updatedAt <= maxDroppedActivity + 1_000
          ? 0
          : prev?.updatedAt ?? legacy?.updatedAt ?? 0;
        return Math.max(baseUpdatedAt, leader.lastActivityAt, completedAt ?? 0, ...all.map(person => person.lastActivityAt));
      })(),
    };
    if (newRound && prev) row.updatedAt = Math.max(row.updatedAt, now);
    stored.set(threadId, persistedProject(row, prev, db));
    } catch (error) {
      console.warn(`[task-projects] Failed to sync project thread ${threadId}:`, error);
    }
  }
  db.exec("RELEASE sync_task_projects");
  } catch (error) {
    db.exec("ROLLBACK TO sync_task_projects; RELEASE sync_task_projects");
    throw error;
  }
  const visibleRows: TaskProjectRow[] = [];
  for (const [threadId, row] of stored) {
    coveredThreads.add(threadId);
    for (const person of row.assignees) coveredThreads.add(person.threadId);
    if (!hiddenRows.has(threadId)) visibleRows.push(row);
  }
  return { rows: visibleRows, coveredThreads };
}

const PHASE_COPY: Record<TaskBoardPhase, string> = {
  planning: "主管正在规划项目。",
  running: "项目执行中。",
  queued: "专员委托排队中。",
  verifying: "专员已完成，等主管核验。",
  needs_input: "项目有问题待处理。",
  completed: "项目已完成。",
  failed: "项目执行遇到问题。",
  manual: "",
};

export function projectBoardItem(
  row: TaskProjectRow, visible: (threadId: string) => boolean, excerptLimit: number, now = Date.now(), recentCompletedWindowMs?: number, extraSpecRoots: readonly string[] = [],
): TaskBoardItem | null {
  if (!visible(row.leadThreadId) || (row.chiefMainThreadId && !visible(row.chiefMainThreadId))) return null;
  const lead = row.assignees[0];
  if (!lead) return null;
  const visibleAssignments = new Set<string>();
  const assignees = row.assignees.filter(person => {
    if (person.role === "specialist" && row.chiefMainThreadId && person.threadId === row.chiefMainThreadId) return false;
    if (!visible(person.threadId) || (person.parentAssignmentId && !visibleAssignments.has(person.parentAssignmentId))) return false;
    if (person.assignmentId) visibleAssignments.add(person.assignmentId);
    return true;
  });
  const children = assignees.slice(1);
  const dedupedChildren = deduplicateAssigneeChips(children);
  const since = activeSince(row.iterations);
  const activeChildren = children.filter(person => person.lastActivityAt >= since);
  const visiblePhase = projectPhase(lead, activeChildren, row.completedAt !== null);
  const phase = visiblePhase === "completed" && row.completedAt === null ? "running" : visiblePhase;
  const lastActivityAt = Math.max(row.updatedAt, ...assignees.map(person => person.lastActivityAt));
  const autoArchive = phase === "completed" && !row.pinned && recentCompletedWindowMs !== undefined &&
    now - lastActivityAt > recentCompletedWindowMs;
  const archivedAt = row.archivedAt ?? (autoArchive ? row.completedAt ?? lastActivityAt : null);
  const status = archivedAt !== null ? "archived" : phase === "completed" ? "completed"
    : phase === "needs_input" || phase === "failed" ? "needs_input" : "active";
  const latestRoundSummary = phase === "completed" ? latestCompletedRound(row.iterations.filter(round => round.summary))?.summary : undefined;
  const summary = row.verificationSummary || latestRoundSummary || lead.summary || PHASE_COPY[phase];
  const progressText = phase === "completed" ? summary : PHASE_COPY[phase];
  const specExcerpt = projectSpecExcerpt(row.specPath, excerptLimit, extraSpecRoots);
  return {
    id: row.id, kind: "project", status, phase, title: row.title, customTitle: row.customTitle,
    taskBrief: row.taskBrief, progressText, summary,
    progressStep: dedupedChildren.length
      ? { total: dedupedChildren.length, completed: dedupedChildren.filter(person => person.state === "completed").length }
      : null,
    manualNote: row.manualNote, publisherBotId: lead.botId, publisherBotName: lead.botName, publisherBotColor: lead.botColor,
    publisherBotAvatarUrl: lead.botAvatarUrl, originThreadId: row.leadThreadId, groupId: null, pinned: row.pinned,
    archivedAt, createdAt: row.createdAt, updatedAt: row.updatedAt, completedAt: row.completedAt,
    lastActivityAt, assignees, assignmentCount: dedupedChildren.length,
    projectSlug: row.slug, versionTag: row.versionTag, chiefBotId: row.chiefBotId, chiefMainThreadId: row.chiefMainThreadId,
    leadBotId: row.leadBotId, leadBotName: lead.botName, leadBotColor: lead.botColor, leadBotAvatarUrl: lead.botAvatarUrl,
    leadThreadId: row.leadThreadId, verbatimRequest: row.verbatimRequest,
    verbatimAttachments: row.verbatimAttachments.map(file => ({
      ...file,
      ...(file.path && isWithin(ATTACHMENTS_DIR, file.path) ? { url: `/api/attachments/${encodeURIComponent(basename(file.path))}` } : {}),
    })),
    specPath: row.specPath, specExcerpt, verificationSummary: row.verificationSummary,
    iterations: row.iterations.map(({ assignmentId: _id, ...round }) => round),
  };
}
