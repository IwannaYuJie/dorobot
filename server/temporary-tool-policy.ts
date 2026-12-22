import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";

import { RESERVED_MCP_NAMES } from "../shared/mcp-name.ts";
import { allowsTool, canUseMcpServer, parseToolScope, type ToolScope } from "../shared/tool-scope.ts";
import { folders, personalAlias as alias, personalOperation } from "./personal-tools.ts";
import { ownerContextsEnabled } from "./host/owner-contexts.ts";
import { chiefLevel } from "./chief-level.ts";
import type { McpServerSpec } from "./contracts.ts";
import { compileServerToolSchema } from "./mcp-schema-validator.ts";
import { canManage } from "./peer-roster.ts";
import type { BotRecord } from "./store.ts";


const service = /^[a-z][a-z0-9_-]{0,31}$/;
const tool = /^[a-zA-Z0-9_.-]{1,128}$/;
const reserved = new Set([...RESERVED_MCP_NAMES, "hooks", "connectors", "shell", "native"]);
export const grantSchema = z.object({
  allow: z.array(z.string().refine(value => {
    const [kind, name, entry, ...rest] = value.split(":");
    return kind === "mcp" && !!name && service.test(name) && !reserved.has(name) && !!entry && (entry === "*" || tool.test(entry)) && !rest.length;
  })).min(1).max(64),
  targets: z.array(alias).min(1).max(64).optional(),
  directories: folders.optional(),
  renew: z.boolean().optional(),
  ttl_minutes: z.number().int().min(1).max(240).optional(),
}).strict();

export type GrantRequest = z.infer<typeof grantSchema>;
export type CatalogTool = { name: string; inputSchema: Record<string, unknown>; description?: string };
type Servers = Record<string, McpServerSpec>;
export interface GrantPolicyDeps {
  bot(id: string): BotRecord | undefined | null;
  mounted(bot: BotRecord): Servers;
  supported(bot: BotRecord, threadId?: string): boolean;
  personal(name: string): boolean;
}

export function requireGrant(condition: unknown, why = "Temporary tool access is unavailable"): asserts condition {
  if (!condition) throw new Error(why);
}

export const services = (allow: string[]) => [...new Set(allow.map(entry => entry.split(":")[1]))].sort();
const key = randomBytes(32);
export const fingerprint = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");

// Only mounted() resolves Vault ownership, health, installation, service ownership and managed policy.
// Never use a turn's augmented catalog here, even when both bots are Chiefs.
export function grantPolicy(deps: GrantPolicyDeps, issuer: string, recipient: string, selectors: string[], issuerThreadId: string, threadId?: string) {
  const from = deps.bot(issuer), to = deps.bot(recipient);
  requireGrant(from && to && issuer !== recipient && !from.hidden && !to.hidden && chiefLevel(from) && canManage(from, to), "Only a managing Chief can lend tools");
  requireGrant(deps.supported(from, issuerThreadId) && deps.supported(to, threadId), "当前模型不支持隔离临时工具");
  const parsed = parseToolScope(to.toolScope);
  requireGrant(parsed.ok && allowsTool(from.toolScope, { kind: "mcp", server: "agents", name: "coordinate_bots" }));
  const ceiling = parsed.scope?.allow ? { allow: parsed.scope.allow } : undefined;
  const mine = deps.mounted(from), theirs = deps.mounted(to);
  const servers: Servers = {};
  for (const name of services(selectors)) {
    requireGrant(canUseMcpServer(from.toolScope, name) && canUseMcpServer(ceiling, name) &&
      !reserved.has(name) && !deps.personal(name) && Object.hasOwn(mine, name) && Object.hasOwn(theirs, name) &&
      fingerprint(mine[name]) === fingerprint(theirs[name]), "Service unavailable to one or both bots");
    for (const bot of [from, to]) {
      const off: readonly string[] = bot.toolsOff ?? [];
      requireGrant((!bot.mcpServers || bot.mcpServers.includes(name)) && !off.includes(name) && !off.includes("mcp") && !off.includes("mcp:" + name));
    }
    servers[name] = mine[name];
  }
  for (const selector of selectors) {
    const [, server, name] = selector.split(":");
    if (name === "*") continue;
    const id = { kind: "mcp", server, name } as const;
    requireGrant(allowsTool(from.toolScope, id) && allowsTool(ceiling, id), "Tool exceeds static permissions");
  }
  return { servers, hash: fingerprint([servers, from.toolScope, to.toolScope, from.toolsOff, to.toolsOff]) };
}

// The corresponding service is replaced in full by a filtering proxy, never merged
// with its original transport. Keep every other selector, including the allow list.
export function proxyScope(scope: ToolScope | undefined, allow: string[]): ToolScope | undefined {
  if (!scope?.deny) return scope ?? {};
  const replaced = new Set([...allow, ...services(allow).map(name => "mcp:" + name + ":*")]);
  return { ...scope, deny: scope.deny.filter(selector => !replaced.has(selector)) };
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const addressing = /^(?:aliases|hosts?|targets?|machines?|servers?|address|ip|endpoint|ssh|dest(?:ination)?|url|proxy|port|command|cmd|script|shell|args|argv|env|config|session|connection|device|computer)(?:_.*|Id|Name)?$/i;

export function freezeTool(server: string, entry: CatalogTool, targets: string[]) {
  const schema = entry.inputSchema;
  requireGrant(tool.test(entry.name) && object(schema) && schema.type === "object");
  const properties = schema.properties ?? {};
  requireGrant(object(properties));
  const targeted = server === "vps" || targets.length > 0 || Object.hasOwn(properties, "alias");
  const keys = Object.keys(properties);
  requireGrant(!keys.some(key => addressing.test(key)), "Cannot constrain this operation to one host");
  if (targeted) {
    requireGrant(targets.length && object(properties.alias) && properties.alias.type === "string" &&
      Array.isArray(schema.required) && schema.required.includes("alias") &&
      keys.every(key => key === "alias" || (object(properties[key]) && ["integer", "number", "boolean"].includes(String(properties[key].type)))),
    "Requires an exact, mandatory alias and no alternate target or free-form command");
    const { enum: choices, const: fixed } = properties.alias;
    requireGrant(targets.every(name => (choices === undefined || (Array.isArray(choices) && choices.includes(name))) &&
      (fixed === undefined || fixed === name)), "A target is outside the service catalog");
  }
  const validate = compileServerToolSchema(schema);
  return {
    entry, upstream: entry.name, hash: fingerprint(schema),
    call: (args: unknown) => ({ name: entry.name, arguments: args }),
    accepts(args: unknown): boolean {
      if (!object(args) || Object.keys(args).some(key => !Object.hasOwn(properties, key)) || !validate(args)) return false;
      if (targeted && !(typeof args.alias === "string" && targets.includes(args.alias) && alias.safeParse(args.alias).success)) return false;
      return true;
    },
  };
}

export function freezeCatalog(server: string, selectors: string[], targets: string[], listed: CatalogTool[], directories: GrantRequest["directories"] = []) {
  const names = new Set(listed.map(item => item.name));
  requireGrant(names.size === listed.length && names.size > 0, "Empty or ambiguous tool catalog");
  const entries = new Map<string, ReturnType<typeof freezeTool>>();
  for (const selector of selectors) {
    const [, serviceName, name] = selector.split(":");
    if (server !== serviceName) continue;
    const fixed = server === "vps" && ownerContextsEnabled() && personalOperation(name, targets, directories);
    if (fixed) {
      const remote = listed.find(entry => entry.name === "run_command");
      requireGrant(remote, "主机未开放受控运维通道");
      const validate = compileServerToolSchema(remote.inputSchema);
      entries.set(selector, { entry: fixed.entry, upstream: remote.name, hash: fingerprint(remote.inputSchema),
        accepts(args) {
          const call = fixed.call(args);
          return !!call && validate(call.arguments);
        },
        call(args) {
          const call = fixed.call(args);
          requireGrant(call);
          return call;
        } });
      continue;
    }
    requireGrant(name === "*" || names.has(name), "Requested tool is not installed");
    for (const entry of listed) {
      if (name !== "*" && name !== entry.name) continue;
      requireGrant(server !== "vps" || !ownerContextsEnabled() || ["host_info", "host_status", "host_resources", "host_services"].includes(entry.name),
        "仅支持指定主机的查询和受控文件操作");
      entries.set("mcp:" + server + ":" + entry.name, freezeTool(server, entry, targets));
    }
  }
  return entries;
}
