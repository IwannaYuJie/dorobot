import { useContext, useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { formatTokens, hasFiniteCost, headlineTokens } from "@/lib/usage";
import { formatCost } from "@/lib/usage-trace";
import { api } from "@/state/store";
import type { LocaleKey } from "@/locales";
import { SIMPLE_CARD, SettingsLook } from "../SettingsPrimitives";
import type { UsageGroup } from "../UsageSection";

interface UsageRangeResponse {
  groupBy: string;
  groups: UsageGroup[];
}

export interface DailyCachePoint {
  key: string;
  date: string;
  shortDate: string;
  turns: number;
  cachedInput: number;
  cacheWrite: number;
  cacheMeasuredInput: number;
  cacheMeasuredTurns: number;
  cacheUnknownTurns: number;
  hitRate: number | null;
}

export const TRIGGER_ORDER = [
  "trigger:user",
  "trigger:owner",
  "trigger:bot",
  "trigger:routine",
  "trigger:helper",
  "trigger:proactive",
] as const;

const TRIGGER_LABEL_KEYS: Readonly<Record<string, LocaleKey>> = {
  "trigger:user": "usage.cache.trigger.user",
  "trigger:owner": "usage.cache.trigger.owner",
  "trigger:bot": "usage.cache.trigger.bot",
  "trigger:routine": "usage.cache.trigger.routine",
  "trigger:helper": "usage.cache.trigger.helper",
  "trigger:proactive": "usage.cache.trigger.proactive",
};

const TRIGGER_COLORS: Readonly<Record<string, string>> = {
  "trigger:user": "var(--color-accent)",
  "trigger:owner": "#10b981",
  "trigger:bot": "#8b5cf6",
  "trigger:routine": "#f59e0b",
  "trigger:helper": "#06b6d4",
  "trigger:proactive": "#ec4899",
};

export function computeCacheHitRate(
  group: Pick<UsageGroup, "cachedInput" | "cacheMeasuredInput">,
): number | null {
  const measured = group.cacheMeasuredInput ?? 0;
  if (!(measured > 0)) return null;
  return Math.min(1, Math.max(0, group.cachedInput / measured));
}

export function formatCacheHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function buildDailyCacheSeries(groups: readonly UsageGroup[]): DailyCachePoint[] {
  return [...groups]
    .filter((group) => group.key.startsWith("day:") || /^\d{4}-\d{2}-\d{2}/.test(group.label))
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((group) => {
      const date = group.label || group.key.replace(/^day:/, "");
      const shortDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(5) : date;
      return {
        key: group.key,
        date,
        shortDate,
        turns: group.turns,
        cachedInput: group.cachedInput,
        cacheWrite: group.cacheWrite ?? 0,
        cacheMeasuredInput: group.cacheMeasuredInput ?? 0,
        cacheMeasuredTurns: group.cacheMeasuredTurns ?? 0,
        cacheUnknownTurns: group.cacheUnknownTurns ?? 0,
        hitRate: computeCacheHitRate(group),
      };
    });
}

export function sortTriggerGroups(groups: readonly UsageGroup[]): UsageGroup[] {
  const orderIndex = new Map<string, number>(TRIGGER_ORDER.map((key, index) => [key, index]));
  return [...groups].sort((left, right) => {
    const leftTokens = headlineTokens(left);
    const rightTokens = headlineTokens(right);
    if (leftTokens !== rightTokens) return rightTokens - leftTokens;
    const leftRank = orderIndex.get(left.key) ?? 99;
    const rightRank = orderIndex.get(right.key) ?? 99;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return left.key.localeCompare(right.key);
  });
}

function triggerDisplayLabel(group: Pick<UsageGroup, "key" | "label">): string {
  const key = TRIGGER_LABEL_KEYS[group.key];
  return key ? t(key) : group.label || group.key.replace(/^trigger:/, "");
}

function triggerTone(key: string): string {
  return TRIGGER_COLORS[key] ?? "var(--color-accent)";
}

const CHART_HEIGHT = 160;
const PAD_LEFT = 36;
const PAD_RIGHT = 14;
const PAD_TOP = 14;
const PAD_BOTTOM = 24;
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

function DailyCacheTrendCard({
  points,
  loading,
  cardClass,
}: {
  points: readonly DailyCachePoint[];
  loading: boolean;
  cardClass: string;
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const summary = useMemo(() => {
    let cached = 0;
    let measuredInput = 0;
    let cacheWrite = 0;
    let measuredTurns = 0;
    let unknownTurns = 0;
    let totalTurns = 0;
    for (const point of points) {
      cached += point.cachedInput;
      measuredInput += point.cacheMeasuredInput;
      cacheWrite += point.cacheWrite;
      measuredTurns += point.cacheMeasuredTurns;
      unknownTurns += point.cacheUnknownTurns;
      totalTurns += point.turns;
    }
    return {
      hitRate: measuredInput > 0 ? Math.min(1, Math.max(0, cached / measuredInput)) : null,
      cacheWrite,
      measuredTurns,
      unknownTurns,
      totalTurns,
    };
  }, [points]);

  const activePoint = useMemo(() => {
    if (!points.length) return null;
    if (activeKey) {
      const match = points.find((point) => point.key === activeKey);
      if (match) return match;
    }
    for (let index = points.length - 1; index >= 0; index -= 1) {
      if (points[index]!.hitRate !== null) return points[index]!;
    }
    return points[points.length - 1] ?? null;
  }, [points, activeKey]);

  const chartWidth = Math.max(320, PAD_LEFT + PAD_RIGHT + points.length * 36);
  const plotWidth = chartWidth - PAD_LEFT - PAD_RIGHT;
  const stepX = points.length > 0 ? plotWidth / points.length : plotWidth;
  const barWidth = Math.min(20, Math.max(8, stepX * 0.46));

  const coords = points.map((point, index) => {
    const cx = PAD_LEFT + stepX * (index + 0.5);
    const cy = point.hitRate !== null
      ? PAD_TOP + PLOT_HEIGHT * (1 - point.hitRate)
      : null;
    return { point, cx, cy, index };
  });

  // Connect consecutive days that have measured hit rates.
  const lineSegments: string[] = [];
  let currentSegment: string[] = [];
  for (const item of coords) {
    if (item.cy === null) {
      if (currentSegment.length > 1) lineSegments.push(currentSegment.join(" "));
      currentSegment = [];
    } else {
      currentSegment.push(`${item.cx.toFixed(1)},${item.cy.toFixed(1)}`);
    }
  }
  if (currentSegment.length > 1) lineSegments.push(currentSegment.join(" "));

  const labelStep = points.length > 16 ? 3 : points.length > 9 ? 2 : 1;

  return (
    <section
      className={cn(cardClass, "min-w-0")}
      aria-label={t("usage.cache.dailyTitle")}
      data-testid="usage-daily-cache-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-medium text-ink">{t("usage.cache.dailyTitle")}</h3>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
            {t("usage.cache.dailySubtitle", {
              cacheWrite: formatTokens(summary.cacheWrite),
              measured: String(summary.measuredTurns),
              total: String(summary.totalTurns),
            })}
          </p>
        </div>
        <div className="flex shrink-0 items-baseline gap-2">
          <span className="text-[11px] uppercase tracking-[0.06em] text-ink-secondary">
            {t("usage.cache.hitRateLabel")}
          </span>
          <span className="text-[20px] font-semibold tabular-nums text-ink">
            {formatCacheHitRate(summary.hitRate)}
          </span>
        </div>
      </div>

      <div className="mt-3 min-w-0">
        {loading && points.length === 0 ? (
          <div className="flex h-[160px] items-center justify-center text-ink-secondary">
            <Loader2 size={15} className="animate-spin" />
          </div>
        ) : points.length === 0 ? (
          <p className="py-6 text-[13px] text-ink-secondary">{t("usage.cache.empty")}</p>
        ) : summary.measuredTurns === 0 ? (
          <p className="py-6 text-[13px] text-ink-secondary">
            {t("usage.cache.noMeasured")}
            {summary.unknownTurns > 0 ? ` (${t("usage.cache.unknownTurns", { count: String(summary.unknownTurns) })})` : ""}
          </p>
        ) : (
          <>
            <div className="w-full overflow-x-auto pb-1">
              <svg
                viewBox={`0 0 ${chartWidth} ${CHART_HEIGHT}`}
                className="block h-[160px] w-full min-w-[300px] select-none"
                role="img"
                aria-label={t("usage.cache.dailyTitle")}
              >
                {[0, 0.5, 1].map((tick) => {
                  const y = PAD_TOP + PLOT_HEIGHT * (1 - tick);
                  return (
                    <g key={tick}>
                      <line
                        x1={PAD_LEFT}
                        x2={chartWidth - PAD_RIGHT}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        strokeOpacity={tick === 0 ? 0.2 : 0.1}
                        strokeDasharray={tick === 0 ? undefined : "3 3"}
                        className="text-ink-secondary"
                      />
                      <text
                        x={PAD_LEFT - 6}
                        y={y + 3}
                        textAnchor="end"
                        fontSize="10"
                        fill="currentColor"
                        className="text-ink-tertiary"
                      >
                        {`${Math.round(tick * 100)}%`}
                      </text>
                    </g>
                  );
                })}

                {coords.map(({ point, cx, cy, index }) => {
                  const selected = activePoint?.key === point.key;
                  const barTop = cy ?? PAD_TOP + PLOT_HEIGHT;
                  const barH = point.hitRate !== null ? Math.max(2, PAD_TOP + PLOT_HEIGHT - barTop) : 0;
                  const titleText = point.hitRate !== null
                    ? t("usage.cache.dayTooltip", {
                        date: point.date,
                        rate: formatCacheHitRate(point.hitRate),
                        cached: formatTokens(point.cachedInput),
                        measured: formatTokens(point.cacheMeasuredInput),
                        write: formatTokens(point.cacheWrite),
                      })
                    : t("usage.cache.dayUnknownOnly", {
                        date: point.date,
                        unknown: String(point.cacheUnknownTurns),
                      });

                  return (
                    <g
                      key={point.key}
                      className="cursor-pointer"
                      onMouseEnter={() => setActiveKey(point.key)}
                      onClick={() => setActiveKey(point.key)}
                    >
                      <title>{titleText}</title>
                      <rect
                        x={cx - stepX / 2}
                        y={PAD_TOP}
                        width={stepX}
                        height={PLOT_HEIGHT}
                        fill="transparent"
                      />
                      {point.hitRate !== null ? (
                        <rect
                          x={cx - barWidth / 2}
                          y={barTop}
                          width={barWidth}
                          height={barH}
                          rx={3}
                          fill="var(--color-accent)"
                          fillOpacity={selected ? 0.34 : 0.18}
                        />
                      ) : (
                        <circle
                          cx={cx}
                          cy={PAD_TOP + PLOT_HEIGHT - 4}
                          r={3}
                          fill="none"
                          stroke="currentColor"
                          strokeOpacity={0.45}
                          strokeWidth={1.25}
                          className="text-ink-tertiary"
                        />
                      )}
                      {(index % labelStep === 0 || index === points.length - 1) && (
                        <text
                          x={cx}
                          y={CHART_HEIGHT - 6}
                          textAnchor="middle"
                          fontSize="10"
                          fill="currentColor"
                          className={selected ? "font-medium text-ink" : "text-ink-tertiary"}
                        >
                          {point.shortDate}
                        </text>
                      )}
                    </g>
                  );
                })}

                {lineSegments.map((pointsAttr, idx) => (
                  <polyline
                    key={idx}
                    fill="none"
                    stroke="var(--color-accent)"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={pointsAttr}
                    className="pointer-events-none"
                  />
                ))}

                {coords.map(({ point, cx, cy }) => (
                  cy !== null ? (
                    <circle
                      key={`dot:${point.key}`}
                      cx={cx}
                      cy={cy}
                      r={activePoint?.key === point.key ? 4.2 : 3}
                      fill="var(--color-accent)"
                      stroke="var(--color-card)"
                      strokeWidth={1.5}
                      className="pointer-events-none"
                    />
                  ) : null
                ))}
              </svg>
            </div>

            {activePoint && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-xl border border-hairline/35 bg-inset/60 px-3 py-1.5 text-[12px] text-ink-secondary">
                <span className="font-medium tabular-nums text-ink">{activePoint.date}</span>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
                  <span>
                    {t("usage.cache.hitRateLabel")}:{" "}
                    <strong className="font-medium text-ink">{formatCacheHitRate(activePoint.hitRate)}</strong>
                  </span>
                  <span>
                    {t("usage.cache.cacheWriteLabel")}: {formatTokens(activePoint.cacheWrite)}
                  </span>
                  <span>{t("usage.cache.measuredTurns", { count: String(activePoint.cacheMeasuredTurns) })}</span>
                  {activePoint.cacheUnknownTurns > 0 && (
                    <span className="text-ink-tertiary">
                      {t("usage.cache.unknownTurns", { count: String(activePoint.cacheUnknownTurns) })}
                    </span>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function TriggerCacheBreakdownCard({
  groups,
  loading,
  cardClass,
}: {
  groups: readonly UsageGroup[];
  loading: boolean;
  cardClass: string;
}) {
  const sorted = useMemo(() => sortTriggerGroups(groups), [groups]);
  const maxTokens = Math.max(...sorted.map((group) => headlineTokens(group)), 0);

  return (
    <section
      className={cn(cardClass, "min-w-0")}
      aria-label={t("usage.cache.triggerTitle")}
      data-testid="usage-trigger-cache-card"
    >
      <div className="min-w-0">
        <h3 className="text-[15px] font-medium text-ink">{t("usage.cache.triggerTitle")}</h3>
        <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
          {t("usage.cache.triggerSubtitle")}
        </p>
      </div>

      <div className="mt-3 min-w-0">
        {loading && sorted.length === 0 ? (
          <div className="flex h-[160px] items-center justify-center text-ink-secondary">
            <Loader2 size={15} className="animate-spin" />
          </div>
        ) : sorted.length === 0 ? (
          <p className="py-6 text-[13px] text-ink-secondary">{t("usage.cache.empty")}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {sorted.map((group) => {
              const tokens = headlineTokens(group);
              const barPct = maxTokens > 0 ? Math.max(3, (tokens / maxTokens) * 100) : 0;
              const hitRate = computeCacheHitRate(group);
              const cacheWrite = group.cacheWrite ?? 0;
              const unknownTurns = group.cacheUnknownTurns ?? 0;
              const tone = triggerTone(group.key);

              return (
                <li
                  key={group.key}
                  className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-hairline/35 bg-inset/45 px-3 py-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tone }}
                      />
                      <span className="truncate font-medium text-ink">
                        {triggerDisplayLabel(group)}
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-ink-tertiary">
                        {t("usage.page.turns", { count: String(group.turns) })}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums">
                      <span className="text-ink-secondary">
                        {formatTokens(tokens)}
                        {hasFiniteCost(group.costUsd) && group.costUsd > 0 ? ` · ${formatCost(group.costUsd)}` : ""}
                      </span>
                      <span
                        className="rounded-md bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent"
                        title={t("usage.cache.hitRateLabel")}
                      >
                        {t("usage.cache.hitRateLabel")} {formatCacheHitRate(hitRate)}
                      </span>
                    </div>
                  </div>

                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                    <div
                      className="h-full rounded-full transition-[width]"
                      style={{ width: `${barPct}%`, backgroundColor: tone }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-ink-secondary">
                    <span>
                      {t("usage.cache.cacheWriteLabel")}: {formatTokens(cacheWrite)}
                    </span>
                    <span>
                      {t("usage.cache.measuredTurns", { count: String(group.cacheMeasuredTurns ?? 0) })}
                    </span>
                    {unknownTurns > 0 && (
                      <span className="text-ink-tertiary">
                        {t("usage.cache.unknownTurns", { count: String(unknownTurns) })}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

export function CacheAnalyticsSection({
  range,
  version,
}: {
  range: { from: string; to: string };
  version: number;
}) {
  const settings = useContext(SettingsLook);
  const [dailyGroups, setDailyGroups] = useState<UsageGroup[]>([]);
  const [triggerGroups, setTriggerGroups] = useState<UsageGroup[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const from = encodeURIComponent(range.from);
    const to = encodeURIComponent(range.to);
    void Promise.all([
      api<UsageRangeResponse>(`/api/usage?from=${from}&to=${to}&groupBy=day`).catch(() => null),
      api<UsageRangeResponse>(`/api/usage?from=${from}&to=${to}&groupBy=trigger`).catch(() => null),
    ]).then(([daily, trigger]) => {
      if (!active) return;
      setDailyGroups(Array.isArray(daily?.groups) ? daily.groups : []);
      setTriggerGroups(Array.isArray(trigger?.groups) ? trigger.groups : []);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [range.from, range.to, version]);

  const points = useMemo(() => buildDailyCacheSeries(dailyGroups), [dailyGroups]);
  const cardClass = settings
    ? cn(SIMPLE_CARD, "p-4")
    : "rounded-2xl border border-hairline/50 bg-card p-5";

  return (
    <div
      className={cn("grid min-w-0 gap-4", !settings && "lg:grid-cols-2")}
      data-testid="cache-analytics-section"
    >
      <DailyCacheTrendCard points={points} loading={loading} cardClass={cardClass} />
      <TriggerCacheBreakdownCard groups={triggerGroups} loading={loading} cardClass={cardClass} />
    </div>
  );
}
