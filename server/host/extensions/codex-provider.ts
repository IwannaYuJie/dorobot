import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DriverCreateInput, ProviderDriver, ProviderInstance } from "../../contracts.ts";
import { createExtensionCatalog, probeEntry } from "./catalog.ts";
import { codexDescriptor, type CodexConfig } from "./codex-descriptor.ts";

async function hostModules() {
  return {
    procs: await import("../../procs.ts"), homes: await import("../../engine-homes/engine-homes.ts"),
    contracts: await import("../../contracts.ts"), config: await import("../../config.ts"),
    native: await import("../../drivers/native.ts"),
    proxies: await import("../../proxy-paths.ts"), box: await import("../../bot-box/box.ts"),
    keys: await import("../../key-rejections.ts"),
    startup: await import("../../startup-model-catalog.ts"), versions: await import("../../engine-versions.ts"),
  };
}

export type CodexHost = Awaited<ReturnType<typeof hostModules>>;
type Input = DriverCreateInput<CodexConfig>;
type Native = ProviderInstance & { idle(): boolean };
export interface CodexPackage {
  cursorFormat: string;
  create(input: Input, expectedCli?: string): Promise<Native>;
}

function selected(root: string) {
  const catalog = createExtensionCatalog(root, probeEntry);
  const version = catalog.current("executor", "codex");
  if (version) return catalog.installed({ kind: "executor", id: "codex", version }).entry;
  if (catalog.versions().some(row => row.kind === "executor" && row.id === "codex")) return;
  const source = import.meta.url.endsWith(".ts")
    ? join(import.meta.dirname, "../../../extensions/codex/index.ts")
    : join(import.meta.dirname, "../extensions/codex/1.0.0/index.mjs");
  if (existsSync(source)) return source;
}

async function load(entry: string) {
  const pkg: { open(host: CodexHost): CodexPackage } = await import(pathToFileURL(entry).href);
  return pkg.open(await hostModules());
}

export async function codexPackage(root: string) {
  const entry = selected(root);
  if (entry) return load(entry);
}

export interface CodexRevision {
  version: string;
  cli: string;
  cliVersion: string;
}

export type CodexInstance = Native & {
  /** The caller keeps the active instance until it can adopt a compatible candidate at an idle boundary. */
  prepareRevision(target: CodexRevision): Promise<"busy" | "incompatible" | CodexInstance>;
};

async function open(root: string, pkg: CodexPackage, input: Input, expectedCli?: string): Promise<CodexInstance> {
  const instance = await pkg.create(input, expectedCli);
  return Object.assign(instance, {
    async prepareRevision({ version, cli, cliVersion }: CodexRevision): Promise<"busy" | "incompatible" | CodexInstance> {
      if (!instance.idle()) return "busy";
      const catalog = createExtensionCatalog(root, probeEntry);
      const { entry } = await catalog.check({ kind: "executor", id: "codex", version });
      const next = await load(entry);
      if (next.cursorFormat !== pkg.cursorFormat) return "incompatible";
      if (!instance.idle()) return "busy";
      const candidate = await open(root, next, { ...input, config: { ...input.config, cli } }, cliVersion);
      if (instance.idle()) return candidate;
      await candidate.dispose();
      return "busy";
    },
  });
}

export function codexDriver(root: string) {
  try {
    const entry = selected(root);
    if (entry) return {
      ...codexDescriptor,
      create: async (input: Input) => open(root, await load(entry), input),
    } satisfies ProviderDriver<CodexConfig>;
  } catch (error) {
    console.warn("Codex package unavailable", error);
  }
}
