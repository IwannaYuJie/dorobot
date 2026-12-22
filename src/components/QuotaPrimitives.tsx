import { useId } from "react";
import { RefreshCw, Clock } from "lucide-react";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";

export type QuotaTone = "healthy" | "caution" | "critical" | "neutral";

export function quotaTone(remainingPercent: number | null | undefined): QuotaTone {
  if (remainingPercent === null || remainingPercent === undefined || !Number.isFinite(remainingPercent)) {
    return "neutral";
  }
  if (remainingPercent < 15) return "critical";
  if (remainingPercent < 50) return "caution";
  return "healthy";
}

const TONE_PALETTE: Record<
  QuotaTone,
  {
    frontStart: string;
    frontEnd: string;
    backFill: string;
    ring: string;
    glow: string;
    textClass: string;
    barClass: string;
    orbStateClass: string;
  }
> = {
  healthy: {
    frontStart: "#10b981",
    frontEnd: "#06b6d4",
    backFill: "rgba(16, 185, 129, 0.42)",
    ring: "#0ea5a4",
    glow: "rgba(16, 185, 129, 0.22)",
    textClass: "text-emerald-600 dark:text-emerald-400",
    barClass: "quota-bar-healthy",
    orbStateClass: "quota-orb-healthy",
  },
  caution: {
    frontStart: "#f59e0b",
    frontEnd: "#ea580c",
    backFill: "rgba(245, 158, 11, 0.42)",
    ring: "#d97706",
    glow: "rgba(245, 158, 11, 0.28)",
    textClass: "text-amber-600 dark:text-amber-400",
    barClass: "quota-bar-caution",
    orbStateClass: "quota-orb-caution",
  },
  critical: {
    frontStart: "#f43f5e",
    frontEnd: "#dc2626",
    backFill: "rgba(244, 63, 94, 0.44)",
    ring: "#e11d48",
    glow: "rgba(244, 63, 94, 0.34)",
    textClass: "text-rose-600 dark:text-rose-400",
    barClass: "quota-bar-critical",
    orbStateClass: "quota-orb-critical",
  },
  neutral: {
    frontStart: "#94a3b8",
    frontEnd: "#64748b",
    backFill: "rgba(148, 163, 184, 0.32)",
    ring: "#94a3b8",
    glow: "rgba(148, 163, 184, 0.16)",
    textClass: "text-ink-secondary",
    barClass: "quota-bar-neutral",
    orbStateClass: "quota-orb-neutral",
  },
};

export function clampQuotaPercent(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function formatQuotaCountdown(resetsAt: string | null | undefined, now: number): string | null {
  if (!resetsAt) return null;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return null;
  const diffMs = target - now;
  if (diffMs <= 0) return t("quota.resetSoon");
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return t("quota.resetLessThanMin");
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0
      ? t("quota.countdownDaysHours", { days, hours })
      : t("quota.countdownDays", { days });
  }
  if (hours > 0) {
    return minutes > 0
      ? t("quota.countdownHoursMins", { hours, minutes })
      : t("quota.countdownHours", { hours });
  }
  return t("quota.countdownMins", { minutes });
}

export function formatQuotaExactReset(resetsAt: string | null | undefined, now: number): string | null {
  if (!resetsAt) return null;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return null;
  const date = new Date(target);
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  const locale = intlLocale();
  try {
    if (sameDay) {
      return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
    }
    return new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(5, 16).replace("T", " ");
  }
}

export function formatQuotaUpdatedAgo(fetchedAt: string | null | undefined, now: number): string {
  if (!fetchedAt) return t("quota.updatedNever");
  const at = Date.parse(fetchedAt);
  if (!Number.isFinite(at)) return t("quota.updatedNever");
  const diffSec = Math.max(0, Math.floor((now - at) / 1_000));
  if (diffSec < 30) return t("quota.updatedJustNow");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t("quota.updatedMinsAgo", { minutes: Math.max(1, mins) });
  const hours = Math.floor(mins / 60);
  return t("quota.updatedHoursAgo", { hours });
}

/**
 * Animated miniature liquid energy orb:
 * - Inner clipped SVG glass sphere with dual counter-flowing sinusoidal liquid waves
 *   whose liquid height maps smoothly to the 5-hour remaining quota.
 * - Outer precision progress arc reflecting the weekly remaining quota.
 * - Dynamic emotion palette and wave rhythm (>=50% calm emerald-cyan, 15-49% warm amber, <15% urgent coral).
 */
export function QuotaOrb({
  fiveHourPercent,
  weeklyPercent,
  size = 18,
  loading = false,
  className,
}: {
  fiveHourPercent: number | null | undefined;
  weeklyPercent?: number | null | undefined;
  size?: number;
  loading?: boolean;
  className?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const clipId = `quota-orb-clip-${uid}`;
  const gradId = `quota-orb-grad-${uid}`;

  const value = fiveHourPercent ?? weeklyPercent;
  const tone = quotaTone(fiveHourPercent != null && weeklyPercent != null ? Math.min(fiveHourPercent, weeklyPercent) : value);
  const palette = TONE_PALETTE[tone];
  const fillPct = loading && value == null ? 46 : clampQuotaPercent(value);
  // Inner circle spans y=4..20 (height 16). Top of liquid maps from y=19.8 (0%) to y=4.2 (100%).
  const waveBaseY = 19.8 - (fillPct / 100) * 15.6;

  const hasWeekly = fiveHourPercent != null && weeklyPercent != null && Number.isFinite(weeklyPercent);
  const ringRadius = 10.6;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringPct = hasWeekly ? clampQuotaPercent(weeklyPercent) : fillPct;
  const ringOffset = ringCircumference * (1 - ringPct / 100);

  return (
    <span
      data-quota-orb
      data-quota-tone={tone}
      className={cn(
        "quota-orb relative inline-flex shrink-0 items-center justify-center rounded-full",
        palette.orbStateClass,
        loading && "quota-orb-loading",
        className,
      )}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className="overflow-visible"
      >
        <defs>
          <clipPath id={clipId}>
            <circle cx="12" cy="12" r="8.2" />
          </clipPath>
          <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={palette.frontStart} />
            <stop offset="100%" stopColor={palette.frontEnd} />
          </linearGradient>
        </defs>

        {/* Outer weekly progress track & arc */}
        <circle
          cx="12"
          cy="12"
          r={ringRadius}
          stroke="currentColor"
          strokeOpacity="0.16"
          strokeWidth="1.5"
        />
        <circle
          cx="12"
          cy="12"
          r={ringRadius}
          stroke={palette.ring}
          strokeOpacity={hasWeekly ? "0.85" : "0.45"}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={ringCircumference}
          strokeDashoffset={ringOffset}
          transform="rotate(-90 12 12)"
          className="quota-ring"
        />

        {/* Inner glass sphere background */}
        <circle cx="12" cy="12" r="8.2" fill={palette.glow} />

        {/* Dual flowing liquid waves inside clipped sphere */}
        <g clipPath={`url(#${clipId})`}>
          <g className="quota-level" style={{ transform: `translateY(${waveBaseY.toFixed(2)}px)` }}>
            {/* Back translucent wave drifting right */}
            <path
              className="quota-wave-back"
              d="M 0 0.8 Q 4 -0.9 8 0.8 T 16 0.8 T 24 0.8 T 32 0.8 T 40 0.8 T 48 0.8 V 22 H 0 Z"
              fill={palette.backFill}
            />
            {/* Front vibrant wave drifting left */}
            <path
              className="quota-wave-front"
              d="M 0 0 Q 4 1.6 8 0 T 16 0 T 24 0 T 32 0 T 40 0 T 48 0 V 22 H 0 Z"
              fill={`url(#${gradId})`}
            />
          </g>

          {/* Subtle rising energy bubble when healthy & sufficiently filled */}
          {tone === "healthy" && fillPct >= 40 && !loading && (
            <circle
              cx="13.5"
              cy="15.5"
              r="0.95"
              fill="#ffffff"
              fillOpacity="0.72"
              className="quota-sparkle"
            />
          )}

          {/* Curved glass specular highlight */}
          <path
            d="M 7.4 8.6 A 5.8 5.8 0 0 1 11.4 5.8"
            stroke="#ffffff"
            strokeOpacity="0.55"
            strokeWidth="1.15"
            strokeLinecap="round"
          />
        </g>

        {/* Crisp inner rim */}
        <circle
          cx="12"
          cy="12"
          r="8.2"
          stroke="currentColor"
          strokeOpacity="0.14"
          strokeWidth="0.7"
        />
      </svg>
    </span>
  );
}

/**
 * Animated liquid progress bar with smooth width interpolation and translucent flowing sheen.
 */
export function LiquidQuotaBar({
  remainingPercent,
  label,
  size = "md",
  className,
}: {
  remainingPercent: number | null | undefined;
  label: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const pct = clampQuotaPercent(remainingPercent);
  const tone = quotaTone(remainingPercent);
  const palette = TONE_PALETTE[tone];

  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      data-liquid-quota-bar
      data-quota-tone={tone}
      className={cn(
        "relative w-full overflow-hidden rounded-full bg-inset ring-1 ring-inset ring-hairline/40",
        size === "sm" ? "h-1.5" : "h-2",
        className,
      )}
    >
      <div
        className={cn(
          "quota-bar-fill relative h-full overflow-hidden rounded-full",
          palette.barClass,
        )}
        style={{ width: `${pct > 0 ? Math.max(pct, 3) : 0}%` }}
      >
        <span className="quota-bar-shimmer pointer-events-none absolute inset-0" aria-hidden="true" />
      </div>
    </div>
  );
}

export interface QuotaBucketDisplay {
  remainingPercent: number | null;
  resetsAt: string | null;
  disabled?: boolean;
  disabledReason?: string | null;
  remainingAmount?: number | null;
  resetRaw?: string | null;
}

export function BucketRow({
  bucket,
  label,
  now,
}: {
  bucket: QuotaBucketDisplay;
  label: string;
  now: number;
}) {
  const tone = quotaTone(bucket.remainingPercent);
  const countdown = formatQuotaCountdown(bucket.resetsAt, now);
  const exact = formatQuotaExactReset(bucket.resetsAt, now);

  if (bucket.disabled) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2 text-[12px] leading-4">
          <span className="text-ink-secondary">{label}</span>
          <span className="text-[11px] text-ink-tertiary">
            {bucket.disabledReason || t("quota.disabled")}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] leading-4 text-ink-secondary">{label}</span>
        <span className={cn("text-[12px] font-semibold leading-4 tabular-nums", TONE_PALETTE[tone].textClass)}>
          {bucket.remainingPercent !== null
            ? `${Math.round(bucket.remainingPercent)}%`
            : bucket.remainingAmount != null
              ? `${bucket.remainingAmount.toLocaleString()}`
              : t("quota.available")}
        </span>
      </div>
      {bucket.remainingPercent !== null && (
        <LiquidQuotaBar remainingPercent={bucket.remainingPercent} label={label} size="md" />
      )}
      {(countdown || exact || bucket.resetRaw) && (
        <div className="flex items-center justify-between gap-2 text-[11px] leading-4 text-ink-tertiary tabular-nums">
          <span className="inline-flex min-w-0 items-center gap-1 truncate">
            <Clock size={10} strokeWidth={1.75} className="shrink-0 opacity-75" aria-hidden="true" />
            <span className="truncate">
              {countdown ? t("quota.resetsIn", { when: countdown }) : (bucket.resetRaw ?? "")}
            </span>
          </span>
          {exact && <span className="shrink-0 opacity-85">{exact}</span>}
        </div>
      )}
    </div>
  );
}

export function QuotaFooter({ fetchedAt, now, refreshing, cooldownRemainingMs, onRefresh, codex }: {
  fetchedAt?: string | null;
  now: number;
  refreshing: boolean;
  cooldownRemainingMs: number;
  onRefresh: () => void;
  codex?: boolean;
}) {
  const cooldownSeconds = Math.ceil(cooldownRemainingMs / 1_000);
  const refreshDisabled = refreshing || cooldownSeconds > 0;

  return (
    <div className="flex items-center justify-between gap-2 border-t border-hairline/40 pt-2">
      <span className="truncate text-[11px] leading-4 text-ink-tertiary tabular-nums">
        {t("quota.lastUpdated", {
          when: formatQuotaUpdatedAgo(fetchedAt, now),
        })}
      </span>
      <button
        type="button"
        data-quota-refresh={codex ? undefined : true}
        data-codex-quota-refresh={codex || undefined}
        onClick={onRefresh}
        disabled={refreshDisabled}
        className={cn(
          "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline/55 px-2.5 py-1 text-[11px] font-medium leading-4 transition-colors tabular-nums",
          refreshDisabled
            ? "cursor-not-allowed bg-inset/60 text-ink-tertiary opacity-75"
            : "bg-control text-ink hover:border-hairline hover:bg-raised",
        )}
      >
        <RefreshCw
          size={11}
          strokeWidth={2}
          className={cn("shrink-0", refreshing && "animate-spin")}
          aria-hidden="true"
        />
        <span>
          {refreshing
            ? t("quota.refreshing")
            : cooldownSeconds > 0
              ? t("quota.refreshCooldown", { seconds: cooldownSeconds })
              : t("quota.refreshNow")}
        </span>
      </button>
    </div>
  );
}
