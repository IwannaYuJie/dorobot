import { existsSync } from "node:fs";
import { join } from "node:path";
import { instanceConfigs, loadConfig, saveConfig } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { acquireDataDirLeaseForProcess } from "../data-dir-lease.ts";
import { dataFormatAtStart } from "../data-format.ts";
import { markEngineRunClean, startEngineRecords } from "../engine-records.ts";
import { serverVersion } from "../environment.ts";
import { createGracefulShutdown, type GracefulShutdownOptions } from "../graceful-shutdown.ts";
import type { EventBus } from "../harness/bus.ts";
import { hostedModelPolicy } from "../hosted-models.ts";
import { RESTART_EXIT_CODE } from "../restart.ts";
import { applyPendingWorkspaceRestore, readLastWorkspaceRestore, type WorkspaceRestoreResult } from "../workspace-backup.ts";

export function openWorkspace(dataDir: string, ensureDirs: () => void) {
  dataFormatAtStart("check", dataDir, serverVersion());
  ensureDirs();
  const lease = acquireDataDirLeaseForProcess(dataDir);
  void startEngineRecords(dataDir);
  let released = false;
  function release() {
    if (released) return;
    released = true;
    process.off("exit", release);
    try {
      lease.release();
    } catch (error) {
      console.error(`[data-directory] lease release failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  process.once("exit", release);
  try {
    let workspaceRestore: WorkspaceRestoreResult = { restored: false };
    let restoredAtStart: string | undefined;
    if (existsSync(join(dataDir, ".backups"))) {
      workspaceRestore = applyPendingWorkspaceRestore(dataDir);
      if (workspaceRestore.restored) restoredAtStart = workspaceRestore.id;
      if (!workspaceRestore.restored && !workspaceRestore.rolledBack) workspaceRestore = readLastWorkspaceRestore(dataDir) ?? workspaceRestore;
    }
    dataFormatAtStart("stamp", dataDir, serverVersion());
    return { workspaceRestore, restoredAtStart, release };
  } catch (error) {
    release();
    throw error;
  }
}

export function loadBootConfig(dataDir: string) {
  const cfg = loadConfig();
  const hostedModels = hostedModelPolicy(dataDir);
  const providerConfigs = () => hostedModels ? hostedModels.configs() : instanceConfigs(cfg);
  const decorateHostedProvider = hostedModels ? (instance: ProviderInstance) => hostedModels.decorate(instance) : undefined;
  if (hostedModels) {
    const selection = hostedModels.select(cfg.defaultModelSelection);
    if (selection.instanceId && JSON.stringify(selection) !== JSON.stringify(cfg.defaultModelSelection)) saveConfig({ defaultModelSelection: selection });
    cfg.defaultModelSelection = selection;
  }
  return { cfg, hostedModels, providerConfigs, decorateHostedProvider };
}

export function attachProviders(bus: Pick<EventBus, "attach" | "subscribe">, instances: ProviderInstance[], observe: Parameters<EventBus["subscribe"]>[0]) {
  bus.attach(instances);
  bus.subscribe(observe);
}

// Called from listen. A fresh workspace starts synchronously, an existing one waits for the engine read.
export async function startAfterEngineRead(read: Promise<void> | null, shuttingDown: () => boolean, start: () => void) {
  if (read) {
    await read;
    if (shuttingDown()) return;
  }
  start();
}

export function serverShutdown(jobs: {
  cleanup: GracefulShutdownOptions["cleanup"];
  closeExtensions?: () => Promise<void>;
  flushWithin: (ms: number) => Promise<boolean>;
  closeSessions: () => void;
  closeMessageDb: () => void;
  disposeOAuth: () => void;
  release: () => void;
  restarting: () => boolean;
  exit: (code: number) => void;
}) {
  return createGracefulShutdown({
    cleanup: jobs.closeExtensions ? [...jobs.cleanup, jobs.closeExtensions] : jobs.cleanup,
    exit: async (code) => {
      try {
        if (!await jobs.flushWithin(1_000)) console.error("bus: the canonical event log did not finish writing at exit; the newest thread history may be incomplete.");
      } catch (error) {
        console.error("bus: canonical event log flush failed; the newest thread history may be incomplete.", error);
      }
      try { jobs.closeSessions(); }
      catch {
        console.error("Session persistence failed during shutdown; account sign-in will be required again.");
        code = 1;
      }
      jobs.closeMessageDb();
      jobs.disposeOAuth();
      markEngineRunClean(); // Before release so a successor never sweeps this run.
      jobs.release();
      jobs.exit(jobs.restarting() && code === 0 ? RESTART_EXIT_CODE : code);
    },
  });
}
