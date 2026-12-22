export interface PlanWindow {
  available: boolean;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
}

/** Money in the provider's minor units: 4631 with exponent 2 is 46.31. */
export interface PlanSpend {
  usedMinor: number;
  limitMinor: number;
  currency: string;
  exponent: number;
}

export interface PlanExtra {
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: string | null;
  /** The amounts behind the percent, on a budget in money. */
  spend?: PlanSpend;
}

export interface PlanModelUsage {
  name: string;
  windows: PlanExtra[];
}

export interface PlanWindows {
  applicableCredits?: number;
  plan: string | null;
  fiveHour: PlanWindow;
  weekly: PlanWindow;
  extra: PlanExtra[];
  models: PlanModelUsage[];
}

export interface CodexQuotaSnapshot {
  instanceId: string;
  status: "ok" | "unsupported" | "unauthenticated" | "unavailable";
  usage: PlanWindows | null;
  stale: boolean;
  fetchedAt: string | null;
  expiresAt: number;
  nextRefreshAt: number;
  creditsAvailable?: boolean;
  creditExpiresAt?: number;
}

export function quotaResets(usage: PlanWindows): number[] {
  return [usage.fiveHour, usage.weekly, ...usage.extra, ...usage.models.flatMap(model => model.windows)]
    .flatMap(window => window.resetsAt ? [Date.parse(window.resetsAt)] : [])
    .filter(Number.isFinite);
}

export type CreditResult = "reset" | "changed" | "rejected" | "pending" | "syncing" | "expired" | "unknown";

export interface ResetCredit {
  creditId: string;
  expiresAt: number;
}

export interface ResetCredits {
  account: string;
  held: number;
  applicable: number | null;
  next: ResetCredit | null;
  autoRedeemBeforeExpiry: boolean;
  last?: CreditResult;
  error?: "login" | "unavailable" | "switched";
  canRedeem: boolean;
}
