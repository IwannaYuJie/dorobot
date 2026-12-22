export const IMPRESSION_CATEGORIES = [
  "personality",
  "interests",
  "habits",
  "workStyle",
  "recentFocus",
] as const;

export type ImpressionCategory = (typeof IMPRESSION_CATEGORIES)[number];

export interface ImpressionDecayRule {
  dormantAfterActiveDays: number;
  deleteAfterDormantActiveDays: number;
}

/**
 * Tiered active-day decay thresholds.
 * null = permanent (never decays or transitions to dormant).
 */
export const IMPRESSION_DECAY_RULES: Record<ImpressionCategory, ImpressionDecayRule | null> = {
  personality: null,
  workStyle: null,
  habits: { dormantAfterActiveDays: 30, deleteAfterDormantActiveDays: 30 },
  interests: { dormantAfterActiveDays: 14, deleteAfterDormantActiveDays: 30 },
  recentFocus: { dormantAfterActiveDays: 7, deleteAfterDormantActiveDays: 14 },
};

export const IMPRESSION_LIMITS = {
  maxItemsPerCategory: 8,
  maxDormantPerCategory: 6,
  maxItemTextLength: 160,
  maxTags: 12,
  maxTagLength: 24,
  maxChangelogEntries: 15,
  maxExcludedEntries: 100,
  maxActiveDays: 120,
  protectionPeriodDays: 14,
  coldStartScanDays: 45,
  maxAnchorsPerItem: 4,
  maxAnchorLength: 24,
  minEvidenceChars: 4,
  maxReinforcementMultiplier: 3,
  reinforcementStep: 0.5,
  manualCooldownMs: 30_000,
  autoUpdateIntervalMs: 24 * 60 * 60 * 1000,
  idleQuietWindowMs: 10 * 60 * 1000,
} as const;

export interface ImpressionItem {
  id: string;
  category: ImpressionCategory;
  text: string;
  locked: boolean;
  source: "auto" | "manual";
  createdAt: string;
  updatedAt: string;
  /** Number of distinct Beijing active days on which this item was observed or reinforced. */
  seenDays?: number;
  /** Latest Beijing date key (YYYY-MM-DD) when this item was mentioned/created/edited/unlocked/resurrected. */
  lastSeenDay?: string;
  /** 2-4 concise entity/domain keywords used solely for dormant anti-deletion scanning. */
  anchors?: string[];
  /** Beijing date key (YYYY-MM-DD) when this item transitioned into dormant state. Undefined when active. */
  dormantSince?: string;
  /** Latest Beijing date key (YYYY-MM-DD) when an anchor matched user text while dormant (blocks deletion without boosting heat). */
  lastKeywordHitDay?: string;
}

export interface ImpressionExcludedEntry {
  id: string;
  category?: ImpressionCategory;
  text: string;
  excludedAt: string;
}

export interface ImpressionChangeOp {
  op: "add" | "update" | "remove";
  category: ImpressionCategory;
  itemId: string;
  before?: string;
  after?: string;
  reason?: string;
}

export interface ImpressionChangeRecord {
  id: string;
  at: string;
  trigger: "auto" | "manual";
  summary?: string;
  ops: ImpressionChangeOp[];
}

export interface ImpressionProfileData {
  version: 1;
  botId: string;
  enabled: boolean;
  updatedAt: string | null;
  lastScannedAt: string | null;
  lastAutoAttemptAt?: string | null;
  autoFailureStreak?: number;
  /** Sorted ascending unique Beijing date keys (YYYY-MM-DD) with real user messages (capped at 120). */
  activeDays?: string[];
  /** ISO timestamp when heat & decay was first activated (starts the 14-day deletion protection window). */
  decayActivatedAt?: string;
  /** ISO timestamp when cold-start migration (anchors + 45-day active-day backfill) completed. */
  migrationCompletedAt?: string;
  tags: string[];
  items: ImpressionItem[];
  excluded: ImpressionExcludedEntry[];
  changelog: ImpressionChangeRecord[];
}

export interface ImpressionProfileResponse {
  available: boolean;
  botId: string | null;
  botName: string | null;
  helperConfigured: boolean;
  helperModel: string | null;
  refreshing: boolean;
  cooldownRemainingMs: number;
  profile: ImpressionProfileData | null;
}

export interface ImpressionRefreshResponse {
  changed: boolean;
  summary: string;
  opsCount: number;
  skippedReason?: string;
  state: ImpressionProfileResponse;
}

export type ImpressionHeatStatus = "permanent" | "active" | "cooling" | "dormant";

export interface ImpressionItemHeatInfo {
  status: ImpressionHeatStatus;
  isPermanent: boolean;
  isDormant: boolean;
  seenDays: number;
  missedActiveDays: number;
  dormantActiveDays: number;
  effectiveWindow: number | null;
  heatScore: number;
}

export function isImpressionCategory(value: unknown): value is ImpressionCategory {
  return typeof value === "string" && (IMPRESSION_CATEGORIES as readonly string[]).includes(value);
}

/** True when an item is exempt from decay and dormancy (personality/workStyle, locked, or manually authored). */
export function isPermanentImpressionItem(item: Pick<ImpressionItem, "category" | "locked" | "source">): boolean {
  return IMPRESSION_DECAY_RULES[item.category] === null || Boolean(item.locked) || item.source === "manual";
}

/** Reinforcement multiplier: min(1 + 0.5 * (seenDays - 1), 3). */
export function reinforcementMultiplier(seenDays?: number): number {
  const days = typeof seenDays === "number" && Number.isFinite(seenDays) ? Math.max(1, Math.floor(seenDays)) : 1;
  return Math.min(
    1 + IMPRESSION_LIMITS.reinforcementStep * (days - 1),
    IMPRESSION_LIMITS.maxReinforcementMultiplier,
  );
}

/** Effective active-day dormancy window after applying reinforcement multiplier; null for permanent categories. */
export function effectiveDormantWindow(category: ImpressionCategory, seenDays?: number): number | null {
  const rule = IMPRESSION_DECAY_RULES[category];
  if (!rule) return null;
  return rule.dormantAfterActiveDays * reinforcementMultiplier(seenDays);
}

/** Counts how many recorded active days strictly follow `sinceDay` (YYYY-MM-DD lexical comparison). */
export function countActiveDaysAfter(activeDays: readonly string[] | undefined, sinceDay: string | undefined): number {
  if (!activeDays || activeDays.length === 0 || !sinceDay) return 0;
  let count = 0;
  for (const day of activeDays) {
    if (day > sinceDay) count += 1;
  }
  return count;
}

/** Computes heat status, missed active days, effective window, and ranking score for an impression item. */
export function computeImpressionItemHeat(
  item: Pick<ImpressionItem, "category" | "locked" | "source" | "seenDays" | "lastSeenDay" | "dormantSince">,
  activeDays: readonly string[] | undefined,
): ImpressionItemHeatInfo {
  const isDormant = Boolean(item.dormantSince);
  const isPermanent = isPermanentImpressionItem(item);
  const seenDays = typeof item.seenDays === "number" && Number.isFinite(item.seenDays)
    ? Math.max(1, Math.floor(item.seenDays))
    : 1;
  const missedActiveDays = item.lastSeenDay ? countActiveDaysAfter(activeDays, item.lastSeenDay) : 0;
  const dormantActiveDays = item.dormantSince ? countActiveDaysAfter(activeDays, item.dormantSince) : 0;
  const effectiveWindow = isPermanent ? null : effectiveDormantWindow(item.category, seenDays);

  const refWindow = effectiveWindow ?? 30;
  const recency = 1 / (1 + missedActiveDays / Math.max(1, refWindow * 0.5));
  const frequency = 1 + Math.log2(seenDays);
  const heatScore = recency * frequency;

  let status: ImpressionHeatStatus;
  if (isDormant) {
    status = "dormant";
  } else if (isPermanent) {
    status = "permanent";
  } else if (effectiveWindow !== null && missedActiveDays >= Math.max(1, Math.ceil(effectiveWindow * 0.5))) {
    status = "cooling";
  } else {
    status = "active";
  }

  return {
    status,
    isPermanent,
    isDormant,
    seenDays,
    missedActiveDays,
    dormantActiveDays,
    effectiveWindow,
    heatScore,
  };
}

/** Sorts impression items from hottest to coldest (deterministic tie-breaking). */
export function sortImpressionItemsByHeat<T extends ImpressionItem>(
  items: readonly T[],
  activeDays: readonly string[] | undefined,
): T[] {
  const annotated = items.map((item) => ({ item, heat: computeImpressionItemHeat(item, activeDays) }));
  annotated.sort((a, b) => {
    if (Math.abs(b.heat.heatScore - a.heat.heatScore) > 1e-9) {
      return b.heat.heatScore - a.heat.heatScore;
    }
    if (b.heat.seenDays !== a.heat.seenDays) {
      return b.heat.seenDays - a.heat.seenDays;
    }
    if (a.heat.missedActiveDays !== b.heat.missedActiveDays) {
      return a.heat.missedActiveDays - b.heat.missedActiveDays;
    }
    const dayA = a.item.lastSeenDay ?? "";
    const dayB = b.item.lastSeenDay ?? "";
    if (dayA !== dayB) return dayB.localeCompare(dayA);
    return b.item.updatedAt.localeCompare(a.item.updatedAt);
  });
  return annotated.map((entry) => entry.item);
}
