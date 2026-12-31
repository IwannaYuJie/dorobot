import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { acpDrivers } from "../host/extensions/acp-provider.ts";
import { compatDrivers } from "../host/extensions/provider.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { DRIVER_CATALOG, codexDriver, proprietaryDrivers, sourcePackages } from "./catalog.ts";
import type { AnyProviderDriver } from "../contracts.ts";

export function installedDrivers(root: string, source?: string) {
  const current = () => {
    const available = new Map<string, AnyProviderDriver>();
    const codex = codexDriver(root);
    if (codex) available.set(codex.driverKind, codex);
    const development = sourcePackages(root);
    const acp = development || createExtensionCatalog(root, probeEntry).current("executor", "acp") ? acpDrivers(root) : [];
    for (const driver of [...compatDrivers(root, development ? source : undefined), ...acp, ...proprietaryDrivers(root)]) {
      available.set(driver.driverKind, driver);
    }
    const ordered: AnyProviderDriver[] = [];
    for (const { driverKind } of DRIVER_CATALOG) {
      const driver = available.get(driverKind);
      if (driver) ordered.push(driver);
      available.delete(driverKind);
    }
    return [...ordered, ...available.values()];
  };
  return Object.assign(current(), { current });
}

export const BUILT_IN_DRIVERS = installedDrivers(join(DATA_DIR, "extensions"),
  import.meta.url.endsWith(".ts") ? join(import.meta.dirname, "../../extensions/compat") : undefined);
