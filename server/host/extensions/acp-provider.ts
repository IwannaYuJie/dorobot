import { createRequire } from "node:module";
import { join } from "node:path";
import { ATTACHMENTS_DIR } from "../../attachments.ts";
import { productName } from "../../brand.ts";
import { DATA_DIR, OPENCODE_PROVIDER_ENV } from "../../config.ts";
import type { ProviderDriver } from "../../contracts.ts";
import { createAcpDriver, decodeAcpConfig, type AcpConfig } from "../../drivers/acp/core.ts";
import { providerKeysAllowed } from "../../drivers/catalog-helpers.ts";
import { applyStandaloneSpawnEnv } from "../../engine-install.ts";
import { currentEngineCatalog } from "../../model-manifest/manifest.ts";
import { execCli, execCliBoxed, killCliTree, resolveCli, spawnCli } from "../../procs.ts";
import { packageDrivers } from "./provider.ts";

export interface AcpMapping {
  driverKind: string;
  displayName: string;
  adapter: string;
  factory: string;
  cli: string;
  access?: "custom" | "subscription";
  install?: ProviderDriver["install"];
}

const host = {
  ATTACHMENTS_DIR, DATA_DIR, OPENCODE_PROVIDER_ENV, applyStandaloneSpawnEnv, productName,
  createAcpDriver, currentEngineCatalog, providerKeysAllowed: () => providerKeysAllowed(),
  execCli, execCliBoxed, killCliTree, resolveCli, spawnCli,
};
export type AcpHost = typeof host;
export type AcpFactory = (row: AcpMapping, context: AcpHost) => ProviderDriver<AcpConfig>;

const load = createRequire(import.meta.url);
const source = import.meta.url.endsWith(".ts") ? join(import.meta.dirname, "../../../extensions/acp") : undefined;

function describe(entry: string, row: AcpMapping): ProviderDriver<AcpConfig> {
  const { driverKind, displayName, access = "subscription", cli } = row;
  const defaults = decodeAcpConfig(cli);
  let loaded: ProviderDriver<AcpConfig> | undefined;
  const factory = () => {
    if (loaded) return loaded;
    const extension: { driver: AcpFactory } = load(entry);
    loaded = extension.driver(row, host);
    return loaded;
  };
  return {
    driverKind,
    metadata: {
      displayName, access, supportsMultipleInstances: true,
      get cliVersion() { return factory().metadata.cliVersion; },
    },
    get install() { return entry.endsWith(".ts") ? factory().install : row.install; },
    get models() { return factory().models; },
    defaultConfig: () => defaults({}),
    decodeConfig: raw => factory().decodeConfig({ cli, ...raw as object }),
    async create(input) {
      const mapped = { ...input, driverKind };
      return factory().create(mapped);
    },
  };
}

export function acpDrivers(root: string) {
  return packageDrivers(root, "acp", source, describe);
}
