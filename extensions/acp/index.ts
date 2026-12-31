import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ExecutorRequest } from "../../shared/plugin-api/executor.ts";
import type { AcpFactory, AcpHost, AcpMapping } from "../../server/host/extensions/acp-provider.ts";

const load = createRequire(import.meta.url);
const source = import.meta.url.endsWith(".ts");
const rows: AcpMapping[] = JSON.parse(readFileSync(join(import.meta.dirname, "providers.json"), "utf8"));
const path = (adapter: string) => source ? `../../server/drivers/acp/${adapter}.ts` : `./adapters/${adapter}.mjs`;

export let createAcpDriver: AcpHost["createAcpDriver"];
export let currentEngineCatalog: AcpHost["currentEngineCatalog"];
export let ATTACHMENTS_DIR: string;
export let DATA_DIR: string;
export let productName: AcpHost["productName"];
export let OPENCODE_PROVIDER_ENV: AcpHost["OPENCODE_PROVIDER_ENV"];
export let applyStandaloneSpawnEnv: AcpHost["applyStandaloneSpawnEnv"];
export let execCli: AcpHost["execCli"];
export let execCliBoxed: AcpHost["execCliBoxed"];
export let killCliTree: AcpHost["killCliTree"];
export let resolveCli: AcpHost["resolveCli"];
export let spawnCli: AcpHost["spawnCli"];

export const driver: AcpFactory = (row, context) => {
  ({ createAcpDriver, currentEngineCatalog, ATTACHMENTS_DIR, DATA_DIR, OPENCODE_PROVIDER_ENV, applyStandaloneSpawnEnv, productName,
    execCli, execCliBoxed, killCliTree, resolveCli, spawnCli } = context);
  const module = load(path(row.adapter));
  if (!source) module.setOpenCodeProviderKeyPolicy?.(context.providerKeysAllowed);
  return module[row.factory];
};

export function check() {
  return rows.length > 0 && new Set(rows.map(row => row.driverKind)).size === rows.length
    && rows.every(row => row.driverKind && row.factory && load.resolve(path(row.adapter)));
}

function receive(request: ExecutorRequest) {
  const { type, requestId } = request;
  if (type === "cancel") return;
  if (type === "dispose") {
    process.send?.({ type: "result", requestId, ok: true, value: true });
    process.disconnect?.();
    return;
  }
  try {
    if (request.type !== "invoke" || request.method !== "check") throw new Error("Unknown ACP method");
    process.send?.({ type: "result", requestId, ok: true, value: check() });
  } catch (error) {
    process.send?.({ type: "result", requestId, ok: false, error: String(error) });
  }
}

if (process.send && (import.meta.main || process.argv[1] === join(import.meta.dirname, "index.mjs"))) {
  process.on("message", receive);
}
