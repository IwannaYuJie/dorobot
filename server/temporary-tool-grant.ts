import { randomUUID } from "node:crypto";

import { canDelegate, checkChild, serviceTargets, type TurnAccess } from "./host/turn-access.ts";
import type { McpServerSpec } from "./contracts.ts";
import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
import type { Store } from "./store.ts";
import { customSelector, freezeCatalog, grantPolicy, grantSchema, requireGrant, services, type GrantPolicyDeps } from "./temporary-tool-policy.ts";
import { GRANT_PATH, inspectTools, openTemporary, TemporaryProxy, type FrozenTools, type Open } from "./temporary-tool-proxy.ts";

export { grantSchema, type GrantRequest } from "./temporary-tool-policy.ts";
export { GRANT_PATH } from "./temporary-tool-proxy.ts";

export interface TemporaryToolGrant {
  grantId: string;
  issuerBotId: string;
  issuerThreadId: string;
  rootId: string;
  assignmentId?: string;
  parentId?: string;
  directories?: import("./temporary-tool-policy.ts").GrantRequest["directories"];
  owners?: Record<string, string>;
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
type Source = Turn & { rootId: string; parentId: string; access: TurnAccess };
type Draft = { record: TemporaryToolGrant; frozen: FrozenTools; ttl: number; source: Source; recipient: string; reworkThread?: string };
type Active = {
  botId: string; record: TemporaryToolGrant; frozen: FrozenTools; timer: NodeJS.Timeout;
  turn?: { generation: string; token: string; proxy: TemporaryProxy };
};
interface Deps extends GrantPolicyDeps {
  store: Pick<Store, "bots" | "taskByThread" | "setTemporaryToolGrant">;
  node(id: string): HandoffView | undefined;
  active(turn: Turn): boolean;
  access(turn: Turn): TurnAccess | undefined;
  validRoot?(id: string, nodeId?: string): boolean;
  origin: string;
  mint(turn: Turn & { temporary: Binding }): string;
  retire(token: string): void;
  reset(botId: string, threadId: string, revoked?: boolean): void;
  open?: Open;
}

const terminal = new Set(["completed", "failed", "cancelled"]);
function sameJob(node: HandoffView | undefined, botId: string, threadId: string, record: TemporaryToolGrant) {
  return node && node.id === record.assignmentId && node.rootId === record.rootId && node.parentId === record.parentId &&
    node.botId === botId && node.threadId === threadId && node.mode === "work" && node.reply === "resume" &&
    !node.groupId && !node.stoppedBy && !node.restart && !node.restarts && !node.proactiveOrigin && !node.proactiveExecutor && !terminal.has(node.status);
}

// All authority lives in memory. Persisted rows are for display and revocation only.
export function createTemporaryToolGrants(deps: Deps) {
  const { store, open = openTemporary } = deps;
  const grants = new Map<string, Active>();
  const sources = new Map<string, Source>();
  const scoped = new Map<string, { proxy: TemporaryProxy; servers: Record<string, McpServerSpec>; token: string; threadId: string }>();

  async function scopeTargets(turn: Turn, access: TurnAccess, custom: Record<string, McpServerSpec>) {
    if (access.root) return;
    const servers: Record<string, McpServerSpec> = {};
    const frozen: FrozenTools = new Map();
    for (const name of ["vps", "mumu-lite"]) {
      const server = custom[name];
      if (!server) continue;
      const listed = await inspectTools(open, server);
      const selectors = access.allow.filter(s => s.startsWith("mcp:" + name + ":"));
      selectors.sort((a, b) => Number(b.endsWith(":*")) - Number(a.endsWith(":*")));
      for (const selector of selectors) {
        const { targets, directories } = serviceTargets(access, name, selector);
        for (const [id, item] of freezeCatalog(name, [selector], targets, listed, directories)) frozen.set(id, item);
      }
      servers[name] = server;
    }
    if (!Object.keys(servers).length) return;
    requireGrant(deps.active(turn));
    const token = deps.mint({ ...turn, temporary: { grantId: turn.generation, assignmentId: turn.generation } });
    scoped.set(turn.generation, { proxy: new TemporaryProxy(open, frozen), servers, token, threadId: turn.threadId });
    for (const name of Object.keys(servers)) {
      custom[name] = { type: "http", url: deps.origin + GRANT_PATH + name, headers: { authorization: "Bearer " + token } };
    }
  }
  for (const bot of store.bots) {
    for (const task of bot.tasks ?? []) {
      const row = task.temporaryToolGrant;
      if (row && row.revokedAt === undefined) {
        store.setTemporaryToolGrant(bot.id, task.threadId, { ...row, revokedAt: Date.now(), endReason: "restart" });
      }
    }
  }

  function endTurn(threadId: string, generation?: string) {
    for (const [id, state] of scoped) if (state.threadId === threadId && (!generation || generation === id)) {
      deps.retire(state.token);
      state.proxy.close();
      scoped.delete(id);
    }
    const current = grants.get(threadId);
    if (!current?.turn || (generation && current.turn.generation !== generation)) return;
    const turn = current.turn;
    delete current.turn;
    deps.retire(turn.token);
    turn.proxy.close();
    deps.reset(current.botId, threadId, current.record.revokedAt !== undefined);
  }

  function revoke(threadId: string, reason: string) {
    const current = grants.get(threadId);
    if (!current) return;
    const { record, botId } = current;
    for (const [id, child] of grants) if (child.record.parentId === record.assignmentId) revoke(id, "parent ended");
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
    const current = grantPolicy(deps, record.issuerBotId, recipient, record.allow, record.issuerThreadId, threadId, record.owners);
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
        (!record.parentId || terminal.has(deps.node(record.parentId)?.status ?? "failed")) || !issuer || issuer.closedBy || issuer.archivedAt !== undefined || !sameJob(node, botId, threadId, record)) {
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

  function begin(turn: Turn, input: { assignment?: string; resumed?: boolean; excluded: boolean }) {
    const { botId, threadId, generation } = turn;
    const current = grants.get(threadId);
    const parentId = input.assignment ?? generation;
    const parent = deps.node(parentId);
    if (current) {
      const sender = parent?.parentId ? deps.node(parent.parentId) : undefined;
      const addition = sender?.botId === current.record.issuerBotId && sender.threadId === current.record.issuerThreadId &&
        (parent!.rootId === current.record.rootId || (parent!.origin?.kind === "user" && !parent!.proactiveOrigin &&
          !parent!.proactiveExecutor && deps.validRoot?.(parent!.rootId) !== false));
      if (input.excluded || botId !== current.botId || (current.record.assignmentId !== input.assignment && !addition)) revoke(threadId, "different request");
    }
    sources.delete(threadId);
    const access = deps.access(turn);
    if (!access || input.excluded || !canDelegate(access)) return;
    if (input.assignment && !parent) return;
    if (access.root && input.assignment && (!input.resumed || parent?.parentId || parent?.origin?.kind !== "user" ||
      deps.validRoot?.(parent.rootId) === false)) return;
    sources.set(threadId, { ...turn, rootId: parent?.rootId ?? generation, parentId, access });
  }

  function prove(turn: Turn) {
    const source = sources.get(turn.threadId);
    requireGrant(source && source.botId === turn.botId && turn.generation === source.generation &&
      deps.active(turn) && deps.access(turn) === source.access, "Requires the current authorized turn");
    const parent = deps.node(source.parentId);
    const task = store.taskByThread(turn.botId, turn.threadId);
    requireGrant(task && !task.closedBy && task.archivedAt === undefined && !task.botApi &&
      parent && parent.rootId === source.rootId && !parent.groupId && parent.botId === turn.botId && parent.threadId === turn.threadId &&
      !parent.proactiveOrigin && !parent.restart && !parent.restarts && !parent.goalRunId &&
      (parent.status === "source" || parent.status === "running"), "This request cannot issue temporary access");
    if (source.access.root) requireGrant(deps.validRoot?.(source.rootId) !== false, "Invalid owner request");
    if (source.access.temporary) requireGrant(check(turn.threadId)?.current.record === source.access.temporary, "Parent grant ended");
    return source;
  }

  async function prepare(turn: Turn, call: CoordinateBotsCall, recipient: string) {
    const request = grantSchema.parse(call.temporary_tool_grant);
    const reworkThread = call.rework && call.thread !== "standing" && call.thread !== "new" ? call.thread : undefined;
    requireGrant((call.thread === "new" || reworkThread) && call.botIds.length === 1 && call.botIds[0] === recipient && !call.groupId && !call.consult &&
      !call.answers && !call.post && call.reply === "resume", "Use one new assignment or rework by thread ID");
    const source = prove(turn);
    requireGrant(call.ownThread ? source.access.root && recipient === turn.botId : recipient !== turn.botId);
    request.allow = request.allow.flatMap(selector => {
      if (source.access.root || !selector.endsWith(":*") || source.access.allow.includes(selector)) return [selector];
      const matches = source.access.allow.filter(entry => entry.startsWith(selector.slice(0, -1)));
      requireGrant(matches.length, "No matching tools in parent");
      return matches;
    });
    checkChild(source.access, request);
    const targets = [...new Set(request.targets ?? [])];
    const parent = grants.get(turn.threadId)?.record;
    const owners = Object.fromEntries(services(request.allow).map(name => [name, parent?.owners?.[name] ?? turn.botId]));
    const { servers, hash } = grantPolicy(deps, turn.botId, recipient, request.allow, turn.threadId, undefined, owners);
    const frozen: FrozenTools = new Map();
    for (const [name, server] of Object.entries(servers)) {
      const listed = await inspectTools(open, server);
      requireGrant(prove(turn) === source);
      for (const [selector, item] of freezeCatalog(name, request.allow, targets, listed, request.directories)) {
        frozen.set(selector, item);
      }
    }
    const allow = [...frozen.keys(), ...request.allow.filter(s => !customSelector(s))].sort();
    requireGrant(allow.length > 0 && allow.length <= 256, "Temporary tool list is empty or too large");
    const record: TemporaryToolGrant = { grantId: randomUUID(), issuerBotId: turn.botId, issuerThreadId: turn.threadId,
      rootId: source.rootId, parentId: source.parentId, allow, owners, directories: request.directories,
      targets, policyFingerprint: hash, issuedAt: 0, expiresAt: 0 };
    policy(record, recipient);
    return { record, frozen, ttl: (request.ttl_minutes ?? 120) * 60_000, source, recipient, reworkThread };
  }

  function pending(draft: Draft, threadId: string) {
    const task = store.taskByThread(draft.recipient, threadId);
    const previous = task?.temporaryToolGrant;
    if (draft.reworkThread) {
      const last = previous?.assignmentId && deps.node(previous.assignmentId);
      requireGrant(draft.reworkThread === threadId && !grants.has(threadId) &&
        (!previous || (previous.revokedAt !== undefined && last && terminal.has(last.status))), "Previous assignment is still active");
    } else requireGrant(!previous);
    requireGrant(task && task.openedBy?.botId === draft.source.botId &&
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
    record.assignmentId = node.id;
    record.issuedAt = Date.now();
    record.expiresAt = Math.min(record.issuedAt + draft.ttl, draft.source.access.expiresAt ?? Infinity);
    requireGrant(record.expiresAt > record.issuedAt, "Parent grant expired");
    const timer = setTimeout(() => revoke(threadId, "expired"), record.expiresAt - record.issuedAt);
    timer.unref?.();
    grants.set(threadId, { botId: recipient, record, frozen, timer });
    store.setTemporaryToolGrant(recipient, threadId, record);
  }

  function discard(draft: Draft, threadId: string) {
    if (grants.get(threadId)?.record === draft.record) revoke(threadId, "failed");
    else if (store.taskByThread(draft.recipient, threadId)?.temporaryToolGrant?.grantId === draft.record.grantId) {
      store.setTemporaryToolGrant(draft.recipient, threadId, { ...draft.record, revokedAt: Date.now(), endReason: "failed" });
    }
  }

  function mount(turn: Turn, assignmentId: string | undefined) {
    const state = check(turn.threadId);
    if (!state || state.current.record.assignmentId !== assignmentId) return;
    const { current, servers } = state;
    const { record } = current;
    requireGrant(state.running && assignmentId && current.botId === turn.botId && deps.active(turn) && !current.turn);
    const token = deps.mint({ ...turn, temporary: { grantId: record.grantId, assignmentId } });
    current.turn = { generation: turn.generation, token, proxy: new TemporaryProxy(open, current.frozen) };
    const custom: Record<string, McpServerSpec> = {};
    for (const name of services(record.allow)) {
      requireGrant(Object.hasOwn(servers, name));
      custom[name] = { type: "http", url: deps.origin + GRANT_PATH + name, headers: { authorization: "Bearer " + token } };
    }
    return { custom };
  }

  function nodeMatches(row: TemporaryToolGrant, threadId: string) {
    const issued = store.taskByThread(grants.get(threadId)!.botId, threadId)?.temporaryToolGrant;
    return issued?.grantId === row.grantId && issued.assignmentId === row.assignmentId && issued.rootId === row.rootId &&
      issued.policyFingerprint === row.policyFingerprint && JSON.stringify(issued.allow) === JSON.stringify(row.allow) &&
      JSON.stringify(issued.targets) === JSON.stringify(row.targets) && issued.revokedAt === undefined;
  }

  async function respond(turn: Credential, server: string, frame: unknown) {
    const { threadId } = turn;
    const permanent = scoped.get(turn.generation);
    if (permanent && turn.temporary?.grantId === turn.generation && permanent.threadId === threadId) {
      return permanent.proxy.respond(server, frame, () => deps.active(turn) && Object.hasOwn(permanent.servers, server)
        ? permanent.servers[server] : undefined);
    }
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
        return state.servers[server];
      }
    });
    if (result && "error" in result && result.error.code === -32001 && current.turn?.proxy === proxy) revoke(turn.threadId, "unavailable");
    return result;
  }

  function browserGranted(turn: Turn): boolean {
    const grant = deps.access(turn)?.temporary;
    if (!grant?.allow.includes("browser") || !deps.active(turn)) return false;
    const state = check(turn.threadId);
    return !!state?.running && state.current.botId === turn.botId && state.current.turn?.generation === turn.generation &&
      state.current.record === grant && nodeMatches(state.current.record, turn.threadId);
  }

  function unverifiedInput(threadId: string) {
    sources.delete(threadId);
    revoke(threadId, "unverified input");
  }

  function beforeAddition(threadId: string, senderId: string, senderThreadId: string, assignmentId?: string, rootId?: string) {
    const record = grants.get(threadId)?.record;
    const issuer = sources.get(senderThreadId);
    if (record && senderId === record.issuerBotId && senderThreadId === record.issuerThreadId &&
      assignmentId === record.assignmentId && issuer && issuer.rootId === rootId && (rootId === record.rootId || issuer.access.root)) return;
    if (sources.get(threadId)?.rootId !== rootId) sources.delete(threadId);
    if (record) revoke(threadId, "unrelated message");
  }

  return { scopeTargets, browserGranted, activeRecord: (threadId: string) => check(threadId)?.current.record, begin, prepare, pending, activate, discard, mount, respond, beforeAddition, unverifiedInput, endTurn, revoke, reconcile,
    disconnect: () => { sources.clear(); for (const state of scoped.values()) endTurn(state.threadId); for (const id of grants.keys()) endTurn(id); },
    protectedTurn: (threadId: string) => grants.has(threadId) || [...grants.values()].some(g => g.record.issuerThreadId === threadId),
    issuing: (turn: Turn) => sources.get(turn.threadId)?.generation === turn.generation,
    granted: (threadId: string) => grants.has(threadId) };
}
