export type SelfUpdateMode = "disabled" | "launcher" | "managed" | "electron" | "development" | "standalone";

export type SelfUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "waiting-idle"
  | "downloading"
  | "verifying"
  | "extracting"
  | "installing-deps"
  | "restarting"
  | "error";

export interface SelfUpdateManifest {
  schemaVersion: 1;
  channel: string;
  version: string;
  build: number;
  publishedAt: string;
  notes: string;
  url: string;
  sha256: string;
  size: number;
  depsHash: string;
  minNodeVersion: string;
  feedUrl?: string;
  signature: string;
}

export interface SelfUpdateLatestInfo {
  version: string;
  build: number;
  publishedAt: string;
  notes: string;
  size: number;
  minNodeVersion: string;
  nodeCompatible: boolean;
}

export interface SelfUpdateProgress {
  stage: string;
  percent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
}

export interface SelfUpdateBusyBot {
  id: string;
  name: string;
}

export interface SelfUpdateLastResult {
  ok: boolean;
  action: "updated" | "rolled-back";
  fromVersion: string;
  toVersion?: string;
  targetVersion?: string;
  toBuild?: number;
  reason?: string;
  at: string;
}

export interface SelfUpdateStatus {
  currentVersion: string;
  currentBuild: number;
  mode: SelfUpdateMode;
  canApply: boolean;
  modeReason?: string;
  phase: SelfUpdatePhase;
  available: boolean;
  checkedAt?: string;
  latest?: SelfUpdateLatestInfo;
  progress?: SelfUpdateProgress;
  busyBots: SelfUpdateBusyBot[];
  error?: string;
  lastResult?: SelfUpdateLastResult;
}
