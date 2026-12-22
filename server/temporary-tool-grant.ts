import { randomUUID } from "node:crypto";

import { allowsTool, type ToolScope } from "../shared/tool-scope.ts";
import { ownerContextsEnabled } from "./host/owner-contexts.ts";
import { chiefLevel } from "./chief-level.ts";
import type { McpServerSpec } from "./contracts.ts";
import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
import type { Store } from "./store.ts";
import { fingerprint, freezeCatalog, grantPolicy, grantSchema, proxyScope, requireGrant, services, type GrantPolicyDeps } from "./temporary-tool-policy.ts";
import { GRANT_PATH, inspectTools, openTemporary, TemporaryProxy, type FrozenTools, type Open } from "./temporary-tool-proxy.ts";

export { grantSchema, type GrantRequest } from "./temporary-tool-policy.ts";
export { GRANT_PATH } from "./temporary-tool-proxy.ts";

export interface TemporaryToolGrant {
  grantId: string;
  issuerBotId: string;
  issuerThreadId: string;
  rootId: string;
  assignmentId?: string;
  allow: string[];
  targets: string[];
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
  endReason?: string;
  policyFingerprint: string;
}

type Turn = { botId: string; threadId: string; generation: string };
type Binding = { grantId: string; assignmentId: string };
type Credential = Turn & { temporary?: Binding };
type Source = Turn & { rootId: string; messageId: string; completed: Map<string, string> };
type Draft = { scope: string; rework: boolean; renew?: boolean; record: TemporaryToolGrant; frozen: FrozenTools; ttl: number; source: Source; recipient: string };
type Active = {
  scope: string; botId: string; record: TemporaryToolGrant; frozen: FrozenTools; timer: NodeJS.Timeout; renew?: number;
  turn?: { generation: string; token: string; proxy: TemporaryProxy };
};
interface Deps extends GrantPolicyDeps {
  store: Pick<Store, "bots" | "taskByThread" | "setTemporaryToolGrant">;
  node(id: string): HandoffView | undefined;
  active(turn: Turn): boolean;
  verified?(turn: Turn): boolean | undefined;
  validRoot?(id: string, nodeId?: string): boolean;
  folderAllowed?(rootId: string, alias: string, root: string): boolean;
  origin: string;
  mint(turn: Turn & { temporary: Binding }): string;
  retire(token: string): void;
  reset(botId: string, threadId: string): void;
  open?: Open;
}

const terminal = new Set(["completed", "failed", "cancelled"]);
function sameJob(node: HandoffView | undefined, botId: string, threadId: string, record: TemporaryToolGrant) {
  return node && node.id === record.assignmentId && node.rootId === record.rootId && node.parentId === record.rootId &&
    node.botId === botId && node.threadId === threadId && node.mode === "work" && node.reply === "resume" &&
    !node.groupId && !node.stoppedBy && !node.restart && !node.restarts && !node.proactiveOrigin && !node.proactiveExecutor && !terminal.has(node.status);
}

// All authority lives in memory. Persisted rows are for display and revocation only.
export function createTemporaryToolGrants(deps: Deps) {
  const { store, open = openTemporary } = deps;
  const grants = new Map<string, Active>();
  const sources = new Map<string, Source>();
  for (const bot of store.bots) {
    for (const task of bot.tasks ?? []) {
      const row = task.temporaryToolGrant;
      if (row && row.revokedAt === undefined) {
        store.setTemporaryToolGrant(bot.id, task.threadId, { ...row, revokedAt: Date.now(), endReason: "restart" });
      }
    }
  }

  function endTurn(threadId: string, generation?: string) {
    const current = grants.get(threadId);
    if (!current?.turn || (generation && current.turn.generation !== generation)) return;
    const turn = current.turn;
    delete current.turn;
    deps.retire(turn.token);
    turn.proxy.close();
    deps.reset(current.botId, threadId);
  }

  function revoke(threadId: string, reason: string) {
    const current = grants.get(threadId);
    if (!current) return;
    const { record, botId } = current;
    const source = sources.get(record.issuerThreadId);
    if (reason === "completed" && source?.rootId === record.rootId && record.assignmentId &&
        deps.node(record.assignmentId)?.status === "completed" && record.expiresAt > Date.now()) {
      source.completed.set(botId, current.scope);
    }
    record.revokedAt = Date.now();
    record.endReason = reason;
    clearTimeout(current.timer);
    endTurn(threadId);
    grants.delete(threadId);
    if (store.taskByThread(botId, threadId)?.temporaryToolGrant?.grantId === record.grantId) {
      store.setTemporaryToolGrant(botId, threadId, record);
    }
  }

  function policy(record: TemporaryToolGrant, recipient: string, threadId?: string) {
    const current = grantPolicy(deps, record.issuerBotId, recipient, record.allow, record.issuerThreadId, threadId);
    requireGrant(current.hash === record.policyFingerprint, "Temporary tool policy changed");
    return current.servers;
  }

  function check(threadId: string) {
    const current = grants.get(threadId);
    if (!current) return;
    const { botId, record } = current;
    const task = store.taskByThread(botId, threadId);
    const issuer = store.taskByThread(record.issuerBotId, record.issuerThreadId);
    const node = deps.node(record.assignmentId!);
    if (record.revokedAt !== undefined || Date.now() >= record.expiresAt) {
      revoke(threadId, "expired");
    } else if (!task || task.temporaryToolGrant?.grantId !== record.grantId || task.archivedAt !== undefined || task.closedBy ||
        deps.validRoot?.(record.rootId, record.assignmentId) === false || !issuer || issuer.closedBy || issuer.archivedAt !== undefined || !sameJob(node, botId, threadId, record)) {
      revoke(threadId, node && terminal.has(node.status) ? node.status : "closed");
    } else {
      try {
        const servers = policy(record, botId, threadId);
        if (node?.status !== "running") endTurn(threadId);
        return { current, servers, running: node?.status === "running" };
      } catch {
        revoke(threadId, "policy");
      }
    }
  }

  function reconcile() {
    for (const threadId of grants.keys()) check(threadId);
    for (const [threadId, source] of sources) {
      const root = deps.node(source.rootId);
      if (!root || terminal.has(root.status) || root.restart || root.restarts) sources.delete(threadId);
    }
  }

  function begin(turn: Turn, input: { typed: boolean; messageId?: string; assignment?: string; resumed?: boolean; excluded: boolean }) {
    const { botId, threadId, generation } = turn;
    const current = grants.get(threadId);
    if (current && (input.excluded || !input.assignment || current.record.assignmentId !== input.assignment || botId !== current.botId)) {
      revoke(threadId, "different request");
    }
    const previous = sources.get(threadId);
    sources.delete(threadId);
    if (input.excluded || !input.messageId || !chiefLevel(deps.bot(botId)) || current) return;
    if (input.typed && !input.assignment) {
      sources.set(threadId, { ...turn, rootId: generation, messageId: input.messageId, completed: new Map() });
    } else if (input.resumed && input.assignment && previous && previous.rootId === input.assignment &&
        previous.messageId === input.messageId && previous.botId === botId) {
      sources.set(threadId, { ...previous, generation });
    }
  }

  function prove(turn: Turn) {
    const source = sources.get(turn.threadId);
    requireGrant(source && source.botId === turn.botId && turn.generation === source.generation &&
      deps.active(turn) && !grants.has(turn.threadId), "Requires the current turn of a verified direct request");
    const root = deps.node(source.rootId);
    const task = store.taskByThread(turn.botId, turn.threadId);
    const verified = deps.verified?.(turn);
    requireGrant(task && !task.closedBy && task.archivedAt === undefined && !task.routineRunId && !task.botApi &&
      (!task.outside || verified === true) && verified !== false &&
      root && root.id === root.rootId && !root.parentId && !root.groupId && root.botId === turn.botId && root.threadId === turn.threadId &&
      !root.proactiveOrigin && !root.restart && !root.restarts && !root.goalRunId && root.origin?.kind !== "outside" &&
      (root.status === "source" || root.status === "running"), "This request cannot issue temporary access");
    return source;
  }

  async function prepare(turn: Turn, call: CoordinateBotsCall, recipient: string) {
    const request = grantSchema.parse(call.temporary_tool_grant);
    requireGrant(call.thread === "new" && call.botIds.length === 1 && !call.groupId && !call.consult &&
      !call.answers && !call.ownThread && !call.post && call.reply === "resume", "Only one new work assignment can receive temporary tools");
    const source = prove(turn);
    const earlier = source.completed.get(recipient);
    if (call.rework) requireGrant(ownerContextsEnabled() && earlier && deps.verified?.(turn) === true &&
      deps.validRoot?.(source.rootId) === true, "返工需要同一主人请求和已完成的原派单");
    const targets = [...new Set(request.targets ?? [])];
    const { servers, hash } = grantPolicy(deps, turn.botId, recipient, request.allow, turn.threadId);
    const frozen: FrozenTools = new Map();
    if (request.directories) {
      requireGrant(ownerContextsEnabled() && !!servers.vps && request.directories.every(d => targets.includes(d.alias) &&
        deps.folderAllowed?.(source.rootId, d.alias, d.root) === true), "原任务没有开放这个个人目录");
    }
    for (const [name, server] of Object.entries(servers)) {
      requireGrant(name !== "vps" || targets.length, "VPS requires exact target aliases");
      const listed = await inspectTools(open, server);
      requireGrant(prove(turn) === source);
      for (const [selector, item] of freezeCatalog(name, request.allow, targets, listed, request.directories)) {
        if (item.upstream !== item.entry.name) requireGrant(allowsTool(deps.bot(turn.botId)?.toolScope,
          { kind: "mcp", server: name, name: item.upstream }), "主控没有受控运维权限");
        frozen.set(selector, item);
      }
    }
    requireGrant(frozen.size > 0 && frozen.size <= 256, "Temporary tool list is empty or too large");
    const record: TemporaryToolGrant = { grantId: randomUUID(), issuerBotId: turn.botId, issuerThreadId: turn.threadId,
      rootId: source.rootId, allow: [...frozen.keys()].sort(), targets, policyFingerprint: hash, issuedAt: 0, expiresAt: 0 };
    policy(record, recipient);
    const scope = fingerprint([source.rootId, source.messageId, recipient, hash, request,
      record.allow.map(key => [key, frozen.get(key)!.hash])]);
    if (call.rework) requireGrant(earlier === scope, "返工的工具、目录、有效期或设备范围已改变");
    return { record, frozen, scope, rework: call.rework === true, renew: request.renew === true && ownerContextsEnabled(), ttl: (request.ttl_minutes ?? 60) * 60_000, source, recipient };
  }

  function pending(draft: Draft, threadId: string) {
    const task = store.taskByThread(draft.recipient, threadId);
    requireGrant(task && !task.temporaryToolGrant && task.openedBy?.botId === draft.source.botId &&
      task.openedBy.threadId === draft.source.threadId && prove(draft.source) === draft.source);
    policy(draft.record, draft.recipient, threadId);
    store.setTemporaryToolGrant(draft.recipient, threadId, draft.record);
  }

  function activate(draft: Draft, threadId: string, node: HandoffView, duplicate: boolean) {
    const { recipient, record, frozen } = draft;
    const task = store.taskByThread(recipient, threadId);
    requireGrant(duplicate === false && !!node.id && task?.temporaryToolGrant?.grantId === record.grantId &&
      !task.temporaryToolGrant.assignmentId && task.temporaryToolGrant.revokedAt === undefined && !grants.has(threadId) &&
      sameJob(node, recipient, threadId, { ...record, assignmentId: node.id }) && prove(draft.source) === draft.source,
    "Temporary access cannot attach to a duplicate or different assignment");
    policy(record, recipient, threadId);
    if (draft.rework) requireGrant(draft.source.completed.get(recipient) === draft.scope &&
      deps.verified?.(draft.source) === true && deps.validRoot?.(record.rootId) === true);
    draft.source.completed.delete(recipient);
    record.assignmentId = node.id;
    record.issuedAt = Date.now();
    record.expiresAt = record.issuedAt + draft.ttl;
    const timer = setTimeout(() => revoke(threadId, "expired"), draft.ttl);
    timer.unref?.();
    grants.set(threadId, { botId: recipient, scope: draft.scope, record, frozen, timer, renew: draft.renew ? draft.ttl : undefined });
    store.setTemporaryToolGrant(recipient, threadId, record);
  }

  function discard(draft: Draft, threadId: string) {
    if (grants.get(threadId)?.record === draft.record) revoke(threadId, "failed");
    else if (store.taskByThread(draft.recipient, threadId)?.temporaryToolGrant?.grantId === draft.record.grantId) {
      store.setTemporaryToolGrant(draft.recipient, threadId, { ...draft.record, revokedAt: Date.now(), endReason: "failed" });
    }
  }

  function mount(turn: Turn, assignmentId: string | undefined, scope: ToolScope | undefined) {
    const state = check(turn.threadId);
    if (!state) return;
    const { current, servers } = state;
    const { record } = current;
    requireGrant(state.running && assignmentId && record.assignmentId === assignmentId && current.botId === turn.botId && deps.active(turn) && !current.turn);
    const token = deps.mint({ ...turn, temporary: { grantId: record.grantId, assignmentId } });
    current.turn = { generation: turn.generation, token, proxy: new TemporaryProxy(open, current.frozen) };
    const custom: Record<string, McpServerSpec> = {};
    for (const name of services(record.allow)) {
      requireGrant(Object.hasOwn(servers, name));
      custom[name] = { type: "http", url: deps.origin + GRANT_PATH + name, headers: { authorization: "Bearer " + token } };
    }
    return { custom, scope: proxyScope(scope, record.allow) };
  }

  function nodeMatches(row: TemporaryToolGrant, threadId: string) {
    const issued = store.taskByThread(grants.get(threadId)!.botId, threadId)?.temporaryToolGrant;
    return issued?.grantId === row.grantId && issued.assignmentId === row.assignmentId && issued.rootId === row.rootId &&
      issued.policyFingerprint === row.policyFingerprint && JSON.stringify(issued.allow) === JSON.stringify(row.allow) &&
      JSON.stringify(issued.targets) === JSON.stringify(row.targets) && issued.revokedAt === undefined;
  }

  async function respond(turn: Credential, server: string, frame: unknown) {
    const { threadId } = turn;
    const current = grants.get(threadId);
    const proxy = current?.turn?.proxy;
    if (!current || !proxy || !turn.temporary || current.botId !== turn.botId || current.turn?.generation !== turn.generation ||
        current.record.grantId !== turn.temporary.grantId || current.record.assignmentId !== turn.temporary.assignmentId) {
      return { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Grant ended" } };
    }
    const result = await proxy.respond(server, frame, () => {
      const state = check(turn.threadId);
      if (state?.running && state.current === current && nodeMatches(current.record, turn.threadId) && current.turn?.proxy === proxy &&
          deps.active(turn) && Object.hasOwn(state.servers, server)) {
        if (current.renew && current.record.expiresAt - Date.now() <= current.renew / 2 &&
            deps.validRoot?.(current.record.rootId, current.record.assignmentId) === true &&
            nodeMatches(current.record, threadId)) {
          clearTimeout(current.timer);
          current.record.expiresAt = Date.now() + current.renew;
          current.timer = setTimeout(() => revoke(threadId, "expired"), current.renew);
          current.timer.unref?.();
          store.setTemporaryToolGrant(current.botId, threadId, current.record);
        }
        return state.servers[server];
      }
    });
    if (result && "error" in result && result.error.code === -32001 && current.turn?.proxy === proxy) revoke(turn.threadId, "unavailable");
    return result;
  }

  function unverifiedInput(threadId: string) {
    sources.delete(threadId);
    revoke(threadId, "unverified input");
  }

  function beforeAddition(threadId: string, senderId: string, senderThreadId: string, assignmentId?: string, rootId?: string) {
    const source = sources.get(threadId);
    if (source && source.rootId !== rootId) sources.delete(threadId);
    const record = grants.get(threadId)?.record;
    if (record && (senderId !== record.issuerBotId || senderThreadId !== record.issuerThreadId ||
      assignmentId !== record.assignmentId || rootId !== record.rootId || sources.get(senderThreadId)?.rootId !== record.rootId)) {
      revoke(threadId, "unrelated message");
    }
  }

  return { begin, prepare, pending, activate, discard, mount, respond, beforeAddition, unverifiedInput, endTurn, revoke, reconcile,
    disconnect: () => { sources.clear(); for (const id of grants.keys()) endTurn(id); },
    protectedTurn: (threadId: string) => grants.has(threadId) || [...grants.values()].some(g => g.record.issuerThreadId === threadId),
    issuing: (turn: Turn) => sources.get(turn.threadId)?.generation === turn.generation,
    granted: (threadId: string) => grants.has(threadId) };
}
