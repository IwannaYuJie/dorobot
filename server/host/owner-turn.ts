import type { Coordinator, HandoffView } from "../coordinator.ts";
import { routineFingerprint } from "../cloud-lending.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { WorkOrigin } from "../peer-provenance.ts";
import type { OwnServer } from "../person-key.ts";
import { batchSaves } from "../save-batch.ts";
import type { Message, Store } from "../store.ts";
import { externalLine, type OwnerContexts } from "./owner-contexts.ts";
import { checkedChain, cleanOwnerHistory, proactiveWork, type DeviceTurn, type OwnerTasks } from "./owner-tasks.ts";

type Wait = NonNullable<ReturnType<OwnerTasks["match"]>>;
interface Dependencies {
  ledger: OwnerTasks;
  contexts: OwnerContexts;
  own: NonNullable<OwnServer>;
  admins: ReadonlySet<string>;
  messages(thread: string, id: string): Message | null;
  wait(run: RoutineRun | null): Wait | undefined;
  run(thread: string): RoutineRun | null;
  node(id: string): HandoffView | undefined;
  handed(id: string): { person?: string; lends?: boolean } | undefined;
  eligible(node: HandoffView): boolean;
}

export function matchesLocalRoutine(run: RoutineRun, routine?: Routine) {
  return !!routine && routine.id === run.routineId && routine.target === "bot" && !routine.groupId &&
    routineFingerprint(routine) === routineFingerprint({ ...routine, prompt: run.prompt, target: run.target,
      botId: run.botId, groupId: run.groupId, attachments: run.attachments, runOn: run.runOn });
}

export function ownerRoutine(run: RoutineRun | null, authored: (id: string) => boolean) {
  return !!run && !run.webhookId && !run.eventSource &&
    (run.triggerSource === "schedule" || run.triggerSource === "manual" || run.triggerSource === "startup") && authored(run.routineId);
}

/** Must follow the live generation and node checks. An unrelated turn in the parent's chat is not this task's source. */
export function ownerTurn(deps: Dependencies, node: HandoffView, root: HandoffView, device: DeviceTurn, messageId?: string) {
  const { ledger, contexts, own, admins } = deps;
  const deny = (reason: string) => ({ reason, person: null });
  if (contexts.inactive(node.id) || contexts.inactive(root.id)) return deny("inactive");
  if (device.source === "routine") return deny("unproven");
  const wait = root.origin?.kind === "outside" ? deps.wait(deps.run(root.threadId)) : undefined;
  if ((device.waitId || root.origin?.kind !== "user") &&
      (!wait || wait.claimed !== root.id || (device.waitId && device.waitId !== wait.waitId) || contexts.denied(wait.rootId))) {
    return deny("invalid-wait");
  }
  const lines = deps.messages;
  const proof = wait ? ledger.lookup(wait.rootId, own, admins, lines) : ledger.restore(root, own, admins, lines);
  if (!proof) return deny(ledger.reason(wait?.rootId ?? root.id, admins));
  if (!contexts.matches(root, proof) || proof.botId !== root.botId || proof.threadId !== root.threadId ||
      (!wait && node.id === root.id && proof.messageId !== messageId) ||
      (device.source === "direct" && (node.id !== root.id || device.identity !== proof.device))) return deny("unproven");
  const refusal = checkedChain(node, root, proof.person, { ...deps,
    eligible: n => !contexts.inactive(n.id) && deps.eligible(n) });
  return refusal ? deny(refusal) : { person: proof.person, reason: device.source };
}

interface OwnerTurnDeps {
  store: Pick<Store, "bots" | "groupByThread" | "messagesFor" | "patchTask">;
  contexts: OwnerContexts;
  ended: ReadonlySet<HandoffView["status"]>;
  coordinator(): Pick<Coordinator, "node" | "inThread">;
  request(id: string): { generation: string; device?: DeviceTurn; origin?: WorkOrigin; stopped?: boolean; automation?: RoutineRun["triggerSource"] } | undefined;
  generation(id: string): string | undefined;
  botApiThread(id: string): boolean;
  mainWindow(id: string): boolean;
  outsideDrivenThread(id: string): boolean;
  confined(id: string): boolean;
  activeRun: Dependencies["run"];
  verifiedWait: Dependencies["wait"];
  ownerWrote(id: string): boolean;
  routine(id: string): Routine | undefined;
  authors(): { writer(id: string): string | undefined; recorded(id: string): boolean } | null | undefined;
  cardAnswerer(card: NonNullable<Message["card"]>): string | undefined;
  ownerStarted(id: string): boolean;
  admins(): ReadonlySet<string> | null;
  otherPeople(admins: ReadonlySet<string>): boolean;
}

export function createOwnerTurns(deps: OwnerTurnDeps) {
  const { store, contexts, mainWindow, outsideDrivenThread, botApiThread, ownerWrote } = deps;
  function trustedRoutine(run: RoutineRun) {
    return ownerRoutine(run, () => trustedDefinition(run));
  }

  function trustedDefinition(run: RoutineRun, repairing?: string) {
    const routine = deps.routine(run.routineId);
    if (!routine) return false;
    if (run.sourceThreadId && run.sourceThreadId !== routine.sourceThreadId &&
        (run.triggerSource !== "manual" || botApiThread(run.sourceThreadId) || store.groupByThread(run.sourceThreadId) ||
          deps.confined(run.sourceThreadId) || run.sourceThreadId !== repairing && outsideDrivenThread(run.sourceThreadId))) return false;
    // Only a finished report can predate an edit. Never use that exception for a live run.
    if (!matchesLocalRoutine(repairing ? { ...run, prompt: routine.prompt } : run, routine)) return false;
    const source = routine.sourceThreadId;
    if (source && (botApiThread(source) || store.groupByThread(source) || deps.confined(source))) return false;
    if (ownerWrote(routine.id)) {
      if (!source || source === repairing || !outsideDrivenThread(source)) return true;
      return !deps.request(source) && !deps.activeRun(source) && !store.messagesFor(source).some(externalLine);
    }
    if (source && source !== repairing && outsideDrivenThread(source)) return false;
    const admins = deps.admins();
    if (!admins || deps.authors()?.writer(routine.id) ||
        (deps.authors()?.recorded(routine.id) && routine.schedule.type !== "limit_reset")) return false;
    return !deps.otherPeople(admins) &&
      (!source || source === repairing || store.messagesFor(source).every(m => !externalLine(m) && (!m.sender?.id || admins.has(m.sender.id))));
  }

  function activeNode(id: string, node = deps.coordinator().node(id)) {
    return !contexts.inactive(id) && !node?.stoppedBy && !(node && deps.ended.has(node.status));
  }

  // A tool level does not confer device access or permission to manage the host.
  function turnTrust(threadId: string): "owner" | "heartbeat" | "outside" {
    const request = deps.request(threadId);
    const device = request?.device;
    if (!request || !device || request.stopped || deps.generation(threadId) !== request.generation ||
        request.automation === "api" || botApiThread(threadId) || store.groupByThread(threadId)) return "outside";
    const node = deps.coordinator().node(device.nodeId);
    const root = node?.parentId ? deps.coordinator().node(node.rootId) : node;
    if (device.proactive || proactiveWork(node, root) || deps.confined(threadId)) return "heartbeat";
    if (!activeNode(device.nodeId, node) ||
        root?.stoppedBy || (root && (root.status === "failed" || root.status === "cancelled" || contexts.inactive(root.id))) ||
        (node?.parentId && (!root || node.mode !== "work" || outsideDrivenThread(threadId)))) return "outside";
    const source = root?.threadId ?? threadId;
    if (!request.automation && request.origin?.kind === "user" && (!node || root?.origin?.kind === "user")) {
      return mainWindow(source) || !outsideDrivenThread(source) ? "owner" : "outside";
    }
    if (node?.parentId && root?.status === "completed" && contexts.routineRoot(root.id)) return "owner";
    if (!request.automation && !node) return "outside";
    const run = deps.activeRun(source);
    if (!run || request.automation && run.triggerSource !== request.automation) return "outside";
    if (run.triggerSource === "webhook") return deps.verifiedWait(run)?.claimed === (node?.rootId ?? device.nodeId) ? "owner" : "outside";
    return trustedRoutine(run) && !outsideDrivenThread(source) &&
      (run.triggerSource !== "manual" || deps.ownerStarted(run.id) || contexts.ownerRun(run, root?.id)) ? "owner" : "outside";
  }

  function repairHistory(runs: readonly RoutineRun[]) {
    const admins = deps.admins();
    if (!admins) return;
    const targets = store.bots.flatMap(bot => (bot.tasks ?? [])
      .filter(task => (task.outside || contexts.needsRepair(task.threadId)) && !task.openedBy && !task.botApi && !task.busy)
      .map(task => ({ botId: bot.id, task, main: mainWindow(task.threadId) })));
    // A routine's thread can depend on the main conversation that scheduled it, regardless of store order.
    for (const { botId, task, main } of targets.sort((a, b) => Number(b.main) - Number(a.main))) {
      const { threadId: id } = task;
      if (store.groupByThread(id) || deps.confined(id) || (main && deps.otherPeople(admins))) continue;
      const history = runs.filter(run => run.threadId === id || run.resultsThreadId === id);
      if (!main && !history.length) continue;
      if (!history.every(run => {
        if (!["completed", "failed", "cancelled", "missed"].includes(run.status)) {
          // 只在别的线程执行、尚未汇报的主人任务，不阻断主窗口启动纠偏。
          return main && !!run.threadId && run.threadId !== id && run.botId === botId &&
            ownerWrote(run.routineId) && trustedRoutine(run);
        }
        if (main && run.triggerSource === "webhook" && run.eventSource === "wait") {
          return run.threadId === id && run.botId === botId && run.target === "bot" && !run.groupId &&
            run.routineId.startsWith("wait:") && run.webhookId === run.routineId;
        }
        return ownerRoutine(run, () => trustedDefinition(run, id));
      })) continue;
      const lines = store.messagesFor(id);
      // 单人主窗口的旧配对可能已过期。这里只恢复历史，不为旧设备授予权限。
      const historicalOwner = (p?: string) => !!p && (admins.has(p) || (main && /^p_[\w-]{22}$/.test(p)));
      if (!history.length && !lines.some(m => m.role === "user" && historicalOwner(m.sender?.id))) continue;
      if (!cleanOwnerHistory(lines, historicalOwner, rid => {
        if (ownerWrote(rid) || history.some(run => run.routineId === rid)) return true;
        const job = main && deps.routine(rid);
        return !!job && job.enabled === false && job.target === "bot" && job.botId === botId && !job.groupId && !deps.authors()?.writer(rid);
      }, deps.cardAnswerer, main)) continue;
      const coordinator = deps.coordinator();
      if (coordinator.inThread(id).some(n => {
        if (n.groupId) return true;
        if (!n.parentId && !proactiveWork(n) && n.origin?.kind === "user") return false;
        if (!deps.ended.has(n.status)) return true;
        if (!n.parentId) return !proactiveWork(n) && !history.length &&
          !(main && lines.some(m => m.peerAsk?.incident && m.text === n.text));
        const root = coordinator.node(n.rootId);
        return !root || root.groupId || botApiThread(root.threadId) || store.groupByThread(root.threadId) ||
          (root.origin?.kind !== "user" && !history.some(run => run.threadId === root.threadId && run.botId === root.botId));
      })) continue;
      contexts.restoreHistory(id);
      if (task.outside) store.patchTask(botId, id, { outside: undefined });
    }
  }

  function restoreOwnerHistory(runs: readonly RoutineRun[]) {
    batchSaves(() => repairHistory(runs));
  }

  return { trustedRoutine, turnTrust, activeNode, restoreOwnerHistory };
}
