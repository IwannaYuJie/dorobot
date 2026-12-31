/** The saved choice survives a missing driver package. Running means at least one active turn. */
export interface ProviderCatalogInstance {
  instanceId: string;
  displayName: string;
  enabled: boolean;
  running: boolean;
}

/** Installation refers to the driver package, independent of CLI sign-in or account readiness. */
export interface ProviderCatalogEntry {
  driverKind: string;
  displayName: string;
  browsable: boolean;
  installed: boolean;
  enabled: boolean;
  running: boolean;
  instances: ProviderCatalogInstance[];
}
