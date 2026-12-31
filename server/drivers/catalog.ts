import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "../config.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { openProprietary } from "../host/extensions/proprietary-provider.ts";
import type { AnyProviderDriver } from "../contracts.ts";
import { resolveClaudeConfigDir } from "./catalog-helpers.ts";
import { CLAUDE_MODEL_ID, STATIC_CLAUDE_MODELS } from "./claude-model-extras.ts";
import type { ProviderCatalogEntry, ProviderCatalogInstance } from "../../shared/plugin-api/provider.ts";

export { codexDriver } from "../host/extensions/codex-provider.ts";

export const DRIVER_CATALOG = [
  { driverKind: "grok", displayName: "Grok (API)" },
  { driverKind: "grokAgent", displayName: "Grok" },
  { driverKind: "geminiAgent", displayName: "Gemini" },
  { driverKind: "kimiAgent", displayName: "Kimi" },
  { driverKind: "droidAgent", displayName: "Droid" },
  { driverKind: "cursorAgent", displayName: "Cursor" },
  { driverKind: "opencodeGo", displayName: "OpenCode" },
  { driverKind: "qwenAgent", displayName: "Qwen" },
  { driverKind: "hermesAgent", displayName: "Hermes" },
  { driverKind: "clineAgent", displayName: "Cline" },
  { driverKind: "copilotAgent", displayName: "GitHub Copilot" },
  { driverKind: "commandCodeAgent", displayName: "Command Code" },
  { driverKind: "kiroAgent", displayName: "Kiro" },
  { driverKind: "devinAgent", displayName: "Devin" },
  { driverKind: "ompAgent", displayName: "OMP" },
  { driverKind: "mistralVibeAgent", displayName: "Mistral (Vibe)" },
  { driverKind: "customAcp", displayName: "Custom (ACP)" },
  { driverKind: "piAgent", displayName: "pi" },
  { driverKind: "openai-compat", displayName: "Other (OpenAI-compatible)" },
  { driverKind: "claudeAgent", displayName: "Claude" },
  { driverKind: "codex", displayName: "Codex" },
  { driverKind: "minimax", displayName: "MiniMax (API)" },
  { driverKind: "mistral", displayName: "Mistral (API)" },
  { driverKind: "cerebras", displayName: "Cerebras (API)" },
  { driverKind: "groq", displayName: "Groq (API)" },
  { driverKind: "greenference", displayName: "Greenference (API)" },
  { driverKind: "modelgo", displayName: "ModelGo (API)" },
  { driverKind: "meta", displayName: "Meta Muse (API)" },
  { driverKind: "museCode", displayName: "Muse Code" },
  { driverKind: "deepseekAgent", displayName: "DeepSeek Harness" },
] as const;

export function driverName(kind: string): string | undefined {
  return DRIVER_CATALOG.find((driver) => driver.driverKind === kind)?.displayName;
}

export function providerCatalog(
  installed: ReadonlyMap<string, { metadata: { displayName: string } }>,
  instances: readonly (ProviderCatalogInstance & { driverKind: string })[],
): ProviderCatalogEntry[] {
  const additions = Array.from(installed, ([driverKind, driver]) => ({ driverKind, displayName: driver.metadata.displayName }))
    .filter(({ driverKind }) => !driverName(driverKind));
  return [...DRIVER_CATALOG, ...additions].map(({ driverKind, displayName }) => {
    const accounts = instances.filter((instance) => instance.driverKind === driverKind);
    return {
      driverKind, displayName, browsable: true, installed: installed.has(driverKind),
      enabled: accounts.some((instance) => instance.enabled),
      running: accounts.some((instance) => instance.running),
      instances: accounts,
    };
  });
}

function claudeTools(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(tool => typeof tool !== "string" || !tool.trim())) {
    throw new Error(`claude: ${field} must be an array of non-empty strings`);
  }
  return [...new Set(value.map((tool: string) => tool.trim()))];
}

function decodeClaude(raw: unknown) {
  const o = (raw ?? {}) as Record<string, unknown>;
  const mode = o.permissionMode;
  if (mode !== undefined && mode !== "acceptEdits" && mode !== "auto" && mode !== "bypassPermissions") {
    throw new Error(`claude: invalid permissionMode ${JSON.stringify(mode)}`);
  }
  const tools = claudeTools(o.tools, "tools");
  const disallowedTools = claudeTools(o.disallowedTools, "disallowedTools");
  if (o.configDir !== undefined && typeof o.configDir !== "string") throw new Error("claude: configDir must be a string");
  const configDir = typeof o.configDir === "string" ? o.configDir.trim() : undefined;
  if (configDir) resolveClaudeConfigDir(configDir);
  if (o.managedModels !== undefined && (o.managed !== true || !Array.isArray(o.managedModels) || !o.managedModels.length
      || o.managedModels.some(model => typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(model)))) {
    throw new Error("Invalid hosted Claude models.");
  }
  if (o.endpointModels !== undefined && (o.managed === true || o.managedModels !== undefined || !Array.isArray(o.endpointModels)
      || !o.endpointModels.length || o.endpointModels.some(model => typeof model !== "string" || !CLAUDE_MODEL_ID.test(model)))) {
    throw new Error("Invalid Claude endpoint models.");
  }
  return {
    cli: typeof o.cli === "string" ? o.cli : "claude",
    ...(configDir ? { configDir } : {}),
    ...(o.managed === true ? { managed: true } : {}),
    ...(o.managedModels ? { managedModels: o.managedModels } : {}),
    ...(o.endpointModels ? { endpointModels: o.endpointModels } : {}),
    permissionMode: mode ?? "acceptEdits",
    ...(tools !== undefined ? { tools } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(o.requireApiKey === true ? { requireApiKey: true } : {}), ...(o.bedrock === true ? { bedrock: true } : {}),
  };
}

function decodePi(raw: unknown) {
  if (raw === null || raw === undefined) return { cli: "pi", fullAuto: false };
  if (typeof raw !== "object") throw new Error("pi config must be an object");
  const obj = raw as { cli?: unknown; fullAuto?: unknown };
  if (obj.cli !== undefined && typeof obj.cli !== "string") throw new Error("pi config `cli` must be a string");
  if (obj.fullAuto !== undefined && typeof obj.fullAuto !== "boolean") throw new Error("pi config `fullAuto` must be a boolean");
  return {
    cli: obj.cli && obj.cli.trim() ? obj.cli.trim() : "pi",
    fullAuto: obj.fullAuto === true,
  };
}

const museConfig = z.object({
  cli: z.string().trim().min(1).default("muse"),
  model: z.string().trim().min(1).optional(),
});

function npmInstall(pkg: string) {
  const command = "npm install -g " + pkg;
  return { command: { darwin: command, linux: command, win32: command }, needsNode: true };
}

const proprietaryProviders = [
  {
    id: "claude", driverKind: "claudeAgent", models: STATIC_CLAUDE_MODELS, decodeConfig: decodeClaude,
    install: { ...npmInstall("@anthropic-ai/claude-code"), docsUrl: "https://claude.com/claude-code", signInCommand: "claude" },
  },
  {
    id: "pi", driverKind: "piAgent", access: "custom", models: { default: "", options: [] }, decodeConfig: decodePi,
    install: { ...npmInstall("@earendil-works/pi-coding-agent"), docsUrl: "https://pi.dev" },
  },
  {
    id: "muse-code", driverKind: "museCode", access: "subscription", decodeConfig: (raw: unknown) => museConfig.parse(raw ?? {}),
    models: {
      default: "muse-wonder-1.0",
      options: [
        { id: "muse-wonder-1.0", label: "Muse Wonder 1.0", contextWindow: 1_048_576 },
        { id: "muse-spark-1.3", label: "Muse Spark 1.3", contextWindow: 1_048_576 },
        { id: "muse-spark-1.2", label: "Muse Spark 1.2", contextWindow: 1_048_576 },
      ],
    },
    install: {
      command: {
        darwin: "curl -fsSL https://dev.meta.ai/install.sh | bash",
        linux: "curl -fsSL https://dev.meta.ai/install.sh | bash",
        win32: "irm https://dev.meta.ai/install.ps1 | iex",
      },
      docsUrl: "https://dev.meta.ai/docs/muse-code", signInCommand: "muse login",
    },
  },
] satisfies (Pick<AnyProviderDriver, "models" | "install" | "decodeConfig"> & {
  id: string; driverKind: "claudeAgent" | "piAgent" | "museCode"; access?: AnyProviderDriver["metadata"]["access"];
})[];

export function driverPackages(mappings: ReadonlyMap<string, readonly { driverKind: string }[]>) {
  const owners = new Map<string, string>();
  for (const { id, driverKind } of proprietaryProviders) owners.set(driverKind, id);
  owners.set("codex", "codex");
  for (const [id, rows] of mappings) {
    for (const { driverKind } of rows) {
      if (owners.has(driverKind)) throw new Error("Duplicate driver mapping: " + driverKind);
      owners.set(driverKind, id);
    }
  }
  return [...new Set([...DRIVER_CATALOG.map(row => row.driverKind), ...owners.keys()])]
    .map(driverKind => ({ driverKind, packageId: owners.get(driverKind) }));
}

export function sourcePackages(root: string) {
  return import.meta.url.endsWith(".ts") && !existsSync(join(root, "active.json"));
}

export function proprietaryDrivers(root: string, id?: string) {
  const catalog = createExtensionCatalog(root, probeEntry);
  const drivers: AnyProviderDriver[] = [];
  for (const row of proprietaryProviders) {
    if (id && id !== row.id) continue;
    const { driverKind, models, install, decodeConfig, access } = row;
    try {
      const version = catalog.current("executor", row.id);
      let entry: string;
      if (version) {
        entry = catalog.installed({ kind: "executor", id: row.id, version }).entry;
      } else {
        if (!sourcePackages(root) || catalog.versions().some(v => v.kind === "executor" && v.id === row.id)) continue;
        entry = join(import.meta.dirname, "../../extensions", row.id, "index.ts");
        if (!existsSync(entry)) continue;
      }
      drivers.push({
        driverKind, models, install, decodeConfig, defaultConfig: () => decodeConfig({}),
        metadata: { displayName: driverName(driverKind)!, supportsMultipleInstances: true, ...(access ? { access } : {}) },
        create: input => openProprietary(entry, driverKind, input, DATA_DIR),
      });
    } catch (error) {
      console.warn(`${row.id} package unavailable`, error);
    }
  }
  return drivers;
}
