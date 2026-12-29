import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";

import { RESERVED_MCP_NAMES } from "../shared/mcp-name.ts";
import { CHIEF_ONLY_TOOL_NAMES } from "./agent-tool-policy.ts";
import { folders, personalAlias as alias, personalOperation, personalToolNames } from "./personal-tools.ts";
import { ownerContextsEnabled } from "./host/owner-contexts.ts";
import type { McpServerSpec } from "./contracts.ts";
import { MAX_GRANT_MINUTES } from "./temporary-tool-timeout.ts";
import { compileServerToolSchema } from "./mcp-schema-validator.ts";
import type { BotRecord } from "./store.ts";

const service = /^[a-z][a-z0-9_-]{0,31}$/;
const tool = /^[a-zA-Z0-9_.-]{1,128}$/;
const reserved = new Set([...RESERVED_MCP_NAMES, "hooks", "connectors", "shell", "native"]);
export const grantSchema = z.object({
  allow: z.array(z.string().refine(value => {
    if (["native:read", "native:workspace", "native:command", "native:web", "native:image", "agents:coordinate_bots", "browser", "shared_computer"].includes(value)) return true;
    const [kind, name, entry, ...rest] = value.split(":");
    if (kind !== "mcp" || !name || !service.test(name) || !entry || rest.length || (entry !== "*" && !tool.test(entry))) return false;
    if (name === "agents") return entry !== "*" && !CHIEF_ONLY_TOOL_NAMES.has(entry);
    return name === "email" || name === "data" || !reserved.has(name);
  })).min(1).max(64),
  targets: z.array(z.string().regex(/^[\w.-]{1,128}$/)).min(1).max(64).optional(),
  directories: folders.optional(),
  ttl_minutes: z.number().int().min(1).max(MAX_GRANT_MINUTES).optional(),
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

export const customSelector = (entry: string) => entry.startsWith("mcp:") && !RESERVED_MCP_NAMES.has(entry.split(":")[1]);
export const services = (allow: string[]) => [...new Set(allow.filter(customSelector).map(entry => entry.split(":")[1]))].sort();
const key = randomBytes(32);
export const fingerprint = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");

export function grantPolicy(deps: GrantPolicyDeps, issuer: string, recipient: string, selectors: string[], issuerThreadId: string,
  threadId?: string, owners: Record<string, string> = {}) {
  const from = deps.bot(issuer), to = deps.bot(recipient);
  requireGrant(from && to && !from.hidden && !to.hidden);
  requireGrant(deps.supported(from, issuerThreadId) && deps.supported(to, threadId), "当前模型不支持隔离临时工具");
  const servers: Servers = {};
  for (const name of services(selectors)) {
    const owner = deps.bot(owners[name] ?? issuer);
    requireGrant(owner && !owner.hidden && !reserved.has(name) && !deps.personal(name));
    const mounted = deps.mounted(owner);
    requireGrant(Object.hasOwn(mounted, name), "Service unavailable to issuer");
    servers[name] = mounted[name];
  }
  return { servers, hash: fingerprint([servers, from.chiefOfStaff, from.defaultBot]) };
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export function freezeTool(server: string, entry: CatalogTool, targets: string[]) {
  const schema = entry.inputSchema;
  requireGrant(tool.test(entry.name) && object(schema) && schema.type === "object");
  const properties = schema.properties ?? {};
  requireGrant(object(properties));
  const field = server === "vps" && Object.hasOwn(properties, "alias") ? "alias"
    : server === "mumu-lite" && Object.hasOwn(properties, "instance") ? "instance" : undefined;
  if (field) requireGrant(targets.length, "Missing explicit service target");
  // An unscoped status query would list every instance. Require a target even when the upstream makes it optional.
  const required = Array.isArray(schema.required) ? schema.required : [];
  const exposed = field && !required.includes(field)
    ? { ...entry, inputSchema: { ...schema, required: [...required, field] } } : entry;
  const validate = compileServerToolSchema(exposed.inputSchema);
  return {
    entry: exposed, upstream: entry.name, hash: fingerprint(schema),
    call: (args: unknown) => ({ name: entry.name, arguments: args }),
    accepts(args: unknown): boolean {
      if (!object(args) || Object.keys(args).some(key => !Object.hasOwn(properties, key)) || !validate(args)) return false;
      if (!field) return true;
      const target = args[field];
      return (field === "alias" ? alias.safeParse(target).success : Number.isInteger(target)) && targets.includes(String(target));
    },
  };
}

export function freezeCatalog(server: string, selectors: string[], targets: string[], listed: CatalogTool[], directories: GrantRequest["directories"] = []) {
  const names = new Set(listed.map(item => item.name));
  requireGrant(names.size === listed.length && names.size > 0, "Empty or ambiguous tool catalog");
  const entries = new Map<string, ReturnType<typeof freezeTool>>();
  const requested = new Set(selectors);
  if (server === "vps" && requested.has("mcp:vps:*") && names.has("run_command") && ownerContextsEnabled()) {
    for (const name of personalToolNames) requested.add("mcp:vps:" + name);
  }
  for (const selector of requested) {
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
      const id = "mcp:" + server + ":" + entry.name;
      if (name !== "*" || !requested.has(id)) entries.set(id, freezeTool(server, entry, targets));
    }
  }
  return entries;
}
