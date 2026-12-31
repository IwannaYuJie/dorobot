export const EXTENSION_HOST_API = 1;

export type ExtensionKind = "ui" | "executor";

export interface ExtensionVersion {
  kind: ExtensionKind;
  id: string;
  version: string;
}

export interface ExtensionManifest extends ExtensionVersion {
  /** Inclusive host interface revisions, independent of the package version. */
  hostApi: { min: number; max: number };
  /** File relative to this version's directory, under the corresponding kind. */
  entry: string;
}

export type ActiveExtensions = Record<ExtensionKind, Record<string, string>>;
