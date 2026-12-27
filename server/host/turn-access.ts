import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { SendTurnInput } from "../contracts.ts";
import { grantSchema, requireGrant, services, type GrantRequest } from "../temporary-tool-policy.ts";

const permanent = grantSchema.omit({ ttl_minutes: true }).extend({ allow: z.array(grantSchema.shape.allow.element).max(256) });
type Capability = z.infer<typeof permanent>;
const ledger = z.object({
  bot_id: z.record(z.string(), permanent).default({}),
  routine_id: z.record(z.string(), permanent).default({}),
  excluded_targets: z.array(z.string()).default([]),
  computer_aliases: z.record(z.string(), z.string()).optional(),
  owner_email: z.string().email().optional(),
}).strict();
export type AccessConfig = z.infer<typeof ledger>;
const key = z.string().regex(/^[\w-]+$/).refine(id => !Object.hasOwn(Object.prototype, id));
const change = z.object({
  action: z.enum(["get", "set", "clear"]), bot_id: key.optional(), routine_id: key.optional(),
  access: permanent.optional(),
}).strict();

export function readAccess(file: string): AccessConfig {
  try { return ledger.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      throw Object.assign(new Error("Tool selection is invalid. Check turn-access.json."), { status: 409, cause: error });
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return ledger.parse({});
  }
}

function exclusions(config: AccessConfig) {
  const ids = Object.entries(config.computer_aliases ?? {}).filter(([, alias]) => config.excluded_targets.includes(alias));
  return [...config.excluded_targets, ...ids.map(([id]) => id)];
}

export function setBotAccess(file: string, root: boolean, input: unknown) {
  requireGrant(root, "Only the Chief's main conversation can manage access");
  const { action, bot_id, routine_id, access } = change.parse(input);
  requireGrant(!!bot_id !== !!routine_id, "Specify exactly one bot_id or routine_id");
  const config = readAccess(file);
  const table = bot_id ? config.bot_id : config.routine_id;
  const id = bot_id ?? routine_id!;
  if (action === "get") return table[id] ?? null;
  if (action === "set") {
    requireGrant(access, "Missing access");
    checkTargets(access, exclusions(config));
    table[id] = access;
  } else delete table[id];
  writeFileAtomic(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return table[id] ?? null;
}

const unique = (values: string[]) => [...new Set(values)];
function expand(entry: string): string[] {
  switch (entry) {
    case "browser": return ["mcp:browser:*"];
    case "shared_computer": return ["mcp:agents:list_shared_computers", "mcp:agents:shared_computer"];
    case "agents:coordinate_bots": return ["mcp:agents:list_bots", "mcp:agents:coordinate_bots"];
    default: return [entry];
  }
}

export function turnAccess(config: AccessConfig, context: {
  botId: string; chief: boolean; main: boolean; ownerRequest: boolean; routineId?: string;
  external?: boolean; webhook?: boolean; selfThread?: boolean; temporary?: Capability & { expiresAt: number }; now?: number;
}) {
  const { botId, chief, main, ownerRequest, routineId, external } = context;
  const root = !!(chief && main && ownerRequest && !routineId && !external && !context.temporary);
  const temp = !external && context.temporary && context.temporary.expiresAt > (context.now ?? Date.now()) ? context.temporary : undefined;
  const base = external || root || context.webhook || (chief && (context.selfThread || routineId)) ? undefined : config.bot_id[botId];
  const job = !external && routineId ? config.routine_id[routineId] : undefined;
  const permanent = [base, job].filter((item): item is Capability => !!item);
  const layers = temp ? [...permanent, temp] : permanent;
  const replaced = new Set(services(temp?.allow ?? []));
  const allow = unique([...permanent.flatMap(item => item.allow).filter(s => !s.startsWith("mcp:") || !replaced.has(s.split(":")[1])),
    ...temp?.allow ?? []]);
  const excluded = exclusions(config);
  const targets = unique(layers.flatMap(item => item.targets ?? [])).filter(t => !excluded.includes(t));
  const directories = layers.flatMap(item => item.directories ?? []).filter(d => targets.includes(d.alias));
  const scope: ToolScope | undefined = root ? undefined : { allow: unique(allow.flatMap(expand)) };
  return { root, allow, layers, targets, directories, scope, expiresAt: temp?.expiresAt, excluded, aliases: config.computer_aliases,
    email: config.owner_email, temporary: temp };
}
export type TurnAccess = ReturnType<typeof turnAccess>;

const shared = (s: string) => s === "shared_computer" || s === "mcp:agents:shared_computer";

export function serviceTargets(access: TurnAccess, service: string) {
  const matches = (layer: Capability) => service === "shared_computer"
    ? layer.allow.some(shared) : services(layer.allow).includes(service);
  const layers = access.temporary && matches(access.temporary) ? [access.temporary] : access.layers.filter(matches);
  const targets = unique(layers.flatMap(layer => layer.targets ?? [])).filter(t => !access.excluded.includes(t));
  const directories = layers.flatMap(layer => layer.directories ?? []).filter(d => targets.includes(d.alias));
  return { targets, directories };
}

function checkTargets(child: Capability, excluded: string[]) {
  const targets = child.targets ?? [];
  requireGrant(!targets.some(t => excluded.includes(t)), "Excluded target");
  requireGrant(!child.allow.some(shared) || targets.length, "Missing targets");
  requireGrant(child.directories?.every(d => targets.includes(d.alias)) ?? true, "Directory target missing");
}

export function canDelegate(access: TurnAccess) {
  return access.root || access.scope?.allow?.includes("mcp:agents:coordinate_bots");
}

export function checkChild(parent: TurnAccess, child: GrantRequest, now = Date.now()) {
  checkTargets(child, parent.excluded);
  if (parent.root) return;
  requireGrant(canDelegate(parent), "Delegation unavailable");
  requireGrant(child.allow.every(s => parent.allow.includes(s) ||
    (s.startsWith("mcp:") && parent.allow.includes(s.slice(0, s.lastIndexOf(":")) + ":*"))), "Tool outside parent scope");
  const requested = services(child.allow);
  if (child.allow.some(shared)) requested.push("shared_computer");
  for (const service of requested.length ? requested : [undefined]) {
    const { targets, directories } = service ? serviceTargets(parent, service) : parent;
    requireGrant(child.targets?.every(t => targets.includes(t) ||
      (service === "shared_computer" && Object.hasOwn(parent.aliases ?? {}, t) && targets.includes(parent.aliases![t]))) ?? true,
      "Target outside parent scope");
    for (const d of child.directories ?? []) {
      const path = /^[A-Za-z]:/.test(d.root) ? win32 : posix;
      requireGrant(directories.some(p => {
        const relative = path.relative(p.root, d.root);
        return d.alias === p.alias && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
      }), "Directory outside parent scope");
    }
  }
  if (parent.expiresAt !== undefined) requireGrant(parent.expiresAt > now &&
    (!child.ttl_minutes || now + child.ttl_minutes * 60000 <= parent.expiresAt), "Exceeds parent deadline");
}

export function computerAllowed(access: TurnAccess, device: { id: string; name: string }) {
  if ([device.id, device.name].some(t => access.excluded.includes(t))) return false;
  if (access.root) return true;
  const { targets } = serviceTargets(access, "shared_computer");
  return access.allow.some(shared) &&
    [device.id, device.name, access.aliases?.[device.id]].some(t => t && targets?.includes(t));
}

export function mailAllowed(access: TurnAccess, body: { method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } }) {
  if (access.root || body.method === "tools/list") return true;
  const { name, arguments: args } = body.params ?? {};
  if (!access.allow.includes("mcp:email:" + name) && !access.allow.includes("mcp:email:*")) return false;
  if (name !== "EMAIL_SEND_MESSAGE") return true;
  return !!access.email && Array.isArray(args?.to) && args.to.length === 1 && args.to[0] === access.email &&
    !args.cc && !args.bcc && !args.reply_to_uid;
}

export function selectIntegrations(integrations: NonNullable<SendTurnInput["integrations"]>, scope?: ToolScope) {
  if (!scope) return;
  for (const key of Object.keys(integrations) as Array<keyof typeof integrations>) {
    if (key === "custom" || key === "customResultBudgets" || key === "mcpApps") {
      const map = integrations[key]!;
      for (const name of Object.keys(map)) if (!canUseMcpServer(scope, name)) delete map[name];
      if (!Object.keys(map).length) delete integrations[key];
    } else if (!canUseMcpServer(scope, key === "localComputer" ? "computer" : key)) delete integrations[key];
  }
}
