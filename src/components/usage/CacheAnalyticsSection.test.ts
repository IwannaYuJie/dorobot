// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageGroup } from "../UsageSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMock = vi.fn();
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: unknown[]) => apiMock(...args),
  };
});

const {
  CacheAnalyticsSection,
  buildDailyCacheSeries,
  computeCacheHitRate,
  sortTriggerGroups,
} = await import("./CacheAnalyticsSection");

const makeGroup = (over: Partial<UsageGroup>): UsageGroup => ({
  key: "day:2026-11-29",
  label: "2026-11-29",
  turns: 4,
  input: 1000,
  output: 200,
  cachedInput: 600,
  cacheWrite: 150,
  cacheMeasuredInput: 800,
  cacheMeasuredTurns: 3,
  cacheUnknownTurns: 1,
  costUsd: 0.25,
  ...over,
});

describe("CacheAnalyticsSection helpers", () => {
  it("computes cache hit rate only when cacheMeasuredInput > 0 and clamps to [0, 1]", () => {
    expect(computeCacheHitRate({ cachedInput: 600, cacheMeasuredInput: 800 })).toBeCloseTo(0.75, 4);
    expect(computeCacheHitRate({ cachedInput: 900, cacheMeasuredInput: 800 })).toBe(1);
    expect(computeCacheHitRate({ cachedInput: 500, cacheMeasuredInput: 0 })).toBeNull();
    expect(computeCacheHitRate({ cachedInput: 500 })).toBeNull();
  });

  it("sorts daily series chronologically and preserves unknown-only days as null hitRate", () => {
    const series = buildDailyCacheSeries([
      makeGroup({ key: "day:2026-11-29", label: "2026-11-29", cachedInput: 400, cacheMeasuredInput: 800 }),
      makeGroup({ key: "day:2026-11-28", label: "2026-11-28", cachedInput: 0, cacheMeasuredInput: 0, cacheMeasuredTurns: 0, cacheUnknownTurns: 2 }),
    ]);
    expect(series.map((p) => p.date)).toEqual(["2026-11-28", "2026-11-29"]);
    expect(series[0]!.hitRate).toBeNull();
    expect(series[1]!.hitRate).toBeCloseTo(0.5, 4);
  });

  it("sorts trigger groups by headline tokens descending", () => {
    const sorted = sortTriggerGroups([
      makeGroup({ key: "trigger:routine", label: "Routine", input: 500, output: 100, cachedInput: 0 }),
      makeGroup({ key: "trigger:owner", label: "Owner", input: 2000, output: 500, cachedInput: 1000 }),
    ]);
    expect(sorted.map((g) => g.key)).toEqual(["trigger:owner", "trigger:routine"]);
  });
});

describe("CacheAnalyticsSection component", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    vi.clearAllMocks();
  });

  it("renders daily SVG chart and trigger breakdown cards with unknown-sample exclusion notice", async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url.includes("groupBy=day")) {
        return {
          groupBy: "day",
          groups: [
            makeGroup({ key: "day:2026-11-28", label: "2026-11-28", cachedInput: 500, cacheMeasuredInput: 1000, cacheWrite: 200, cacheMeasuredTurns: 2, cacheUnknownTurns: 1, turns: 3 }),
            makeGroup({ key: "day:2026-11-29", label: "2026-11-29", cachedInput: 750, cacheMeasuredInput: 1000, cacheWrite: 100, cacheMeasuredTurns: 2, cacheUnknownTurns: 0, turns: 2 }),
          ],
        };
      }
      return {
        groupBy: "trigger",
        groups: [
          makeGroup({ key: "trigger:owner", label: "Owner", turns: 3, input: 1500, output: 300, cachedInput: 900, cacheMeasuredInput: 1200, cacheWrite: 250, cacheMeasuredTurns: 2, cacheUnknownTurns: 1 }),
          makeGroup({ key: "trigger:routine", label: "Routine", turns: 2, input: 800, output: 100, cachedInput: 400, cacheMeasuredInput: 800, cacheWrite: 50, cacheMeasuredTurns: 2, cacheUnknownTurns: 0 }),
        ],
      };
    });

    await act(async () => {
      root.render(createElement(CacheAnalyticsSection, { range: { from: "2026-11-01", to: "2026-11-30" }, version: 0 }));
    });

    const dailyCard = host.querySelector('[data-testid="usage-daily-cache-card"]')!;
    const triggerCard = host.querySelector('[data-testid="usage-trigger-cache-card"]')!;
    expect(dailyCard.querySelector("svg")).not.toBeNull();
    expect(dailyCard.textContent).toContain("62.5%");
    expect(dailyCard.textContent).toContain("300");
    expect(triggerCard.textContent).toContain("Owner");
    expect(triggerCard.textContent).toContain("Routine");
    expect(triggerCard.textContent).toContain("75.0%");
    expect(triggerCard.textContent).toContain("1 unknown");
  });
});
