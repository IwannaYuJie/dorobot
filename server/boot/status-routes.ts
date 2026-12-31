import { createStatusRoutes, type StatusRouteDeps } from "../routes/status.ts";
import type { ProviderRegistry } from "../harness/registry.ts";

type StatusHost = Omit<StatusRouteDeps, "planStatus" | "boxOn" | "browserEngineInstall" | "browserEngineInstallError"> & {
  registry: Pick<ProviderRegistry, "lastSnapshot">;
  botBox: { enabled(): boolean };
  install: () => Promise<void> | null;
  setInstall: (install: Promise<void> | null) => void;
  setInstallError: (error: string | null) => void;
};

export function statusRoutes({ registry, botBox, install, setInstall, setInstallError, ...reads }: StatusHost) {
  return createStatusRoutes({
    ...reads,
    boxOn: () => botBox.enabled(),
    planStatus: (id) => registry.lastSnapshot(id),
    browserEngineInstall: { get: install, set: setInstall },
    browserEngineInstallError: { set: setInstallError },
  });
}
