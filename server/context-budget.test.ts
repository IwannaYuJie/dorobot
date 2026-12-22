import { expect, it } from "vitest";
import { compactBudget, compactionReading, contextWindowFor, shouldCompact, DEFAULT_CONTEXT_WINDOW } from "./context-budget.ts";

it("keeps compaction reachable below small model windows", () => {
  expect(compactBudget(8_000)).toBe(6_400);
  expect(compactBudget(2_000, 20_000)).toBe(1_800);
  expect(compactBudget(100_000, 0.7, 50_000)).toBe(45_000);
});

it("rejects invalid window values and ignores invalid provider readings", () => {
  for (const value of [NaN, Infinity, 0, -1]) {
    expect(() => compactBudget(value)).toThrow();
    expect(contextWindowFor(undefined, undefined, value)).toBe(DEFAULT_CONTEXT_WINDOW);
  }
});

it("prefers measured context, and otherwise estimates without using summed tool-round input", () => {
  expect(shouldCompact({ contextTokens: 1_000, estimatedBytes: 80_000, budget: 8_000, window: 10_000 })).toBe(false);
  expect(shouldCompact({ estimatedBytes: 40_000, budget: 8_000, window: 10_000 })).toBe(true);
});

it("does not let the regrowth floor defer compaction past window headroom", () => {
  expect(shouldCompact({ contextTokens: 9_000, estimatedBytes: 0, budget: 8_000, floor: 8_500, window: 10_000 })).toBe(true);
  expect(shouldCompact({ contextTokens: 8_600, estimatedBytes: 0, budget: 8_000, floor: 8_500, window: 10_000 })).toBe(false);
});

it("does not let the regrowth floor outrun a known native compaction threshold", () => {
  const window = 1_000_000;
  const nativeCompactAt = 200_000;
  const budget = compactBudget(window, undefined, nativeCompactAt);
  expect(budget).toBe(180_000);
  expect(shouldCompact({ contextTokens: 180_000, estimatedBytes: 0, budget, floor: 175_000, window, nativeCompactAt })).toBe(true);
  expect(shouldCompact({ contextTokens: 179_999, estimatedBytes: 0, budget, floor: 175_000, window, nativeCompactAt })).toBe(false);
});

it("times compaction from a driver's reading unless the driver reports it for the meter only", () => {
  const reading = { tokens: 190_000, window: 200_000 };
  // Claude and Codex: the reading is what compaction acts on.
  expect(compactionReading({}, reading)).toBe(reading);
  expect(compactionReading(undefined, reading)).toBe(reading);
  // ACP agents: shown on the meter only.
  expect(compactionReading({ contextReading: "meter" }, reading)).toBeUndefined();
  expect(compactionReading({ contextReading: "meter" }, undefined)).toBeUndefined();
  const window = contextWindowFor("unknown-model", undefined, compactionReading({ contextReading: "meter" }, reading)?.window);
  expect(window).toBe(DEFAULT_CONTEXT_WINDOW);
  expect(shouldCompact({ contextTokens: compactionReading({ contextReading: "meter" }, reading)?.tokens, estimatedBytes: 4_000,
    budget: compactBudget(window), window })).toBe(false);
});

it("sets the permanent window's foreground and idle compaction thresholds across window sizes", async () => {
  const { singleWindowCompactBudget, singleWindowIdleBudget, rebuildBytesForWindow } = await import("./context-budget.ts");
  expect(singleWindowCompactBudget(8_001)).toBe(2_800);
  expect(singleWindowCompactBudget(128_000)).toBe(44_800);
  expect(singleWindowCompactBudget(200_000)).toBe(70_000);
  expect(singleWindowCompactBudget(272_000)).toBe(95_200);
  expect(singleWindowCompactBudget(1_000_000)).toBe(200_000);

  expect(singleWindowIdleBudget(8_001)).toBe(2_800);
  expect(singleWindowIdleBudget(128_000)).toBe(44_800);
  expect(singleWindowIdleBudget(200_000)).toBe(48_000);
  expect(singleWindowIdleBudget(272_000)).toBe(57_120);
  expect(singleWindowIdleBudget(1_000_000)).toBe(80_000);

  expect(rebuildBytesForWindow(64_000)).toBe(24_000);
  expect(rebuildBytesForWindow(128_000)).toBe(40_960);
  expect(rebuildBytesForWindow(1_000_000)).toBe(320_000);
  expect(rebuildBytesForWindow(1_000_000, 96_000)).toBe(96_000);
});




it("lifts rebuild budget for active compaction so summary + retained exchanges never fall into a gap", async () => {
  const { rebuildBudgetForCompaction, rebuildBytesForWindow } = await import("./context-budget.ts");
  const base = rebuildBytesForWindow(200_000);
  expect(base).toBe(64_000);
  expect(rebuildBudgetForCompaction(200_000, base, 96_000)).toBe(96_000);
  expect(rebuildBudgetForCompaction(200_000, base, 500_000)).toBe(280_000);
  expect(rebuildBudgetForCompaction(200_000, base, 96_000, 48_000)).toBe(48_000);
});

it("gates single-window idle measured tokens with freshness, foldability, and foreground hot-chat isolation", async () => {
  const { singleWindowCompactBudget, singleWindowIdleBudget, singleWindowIdleMeasuredTokens } = await import("./context-budget.ts");
  const window = 1_000_000;
  expect(singleWindowCompactBudget(window)).toBe(200_000);
  expect(singleWindowIdleBudget(window)).toBe(80_000);

  // Fresh reading with foldable exchanges unlocks idle slimming at >= 80k.
  const fresh = singleWindowIdleMeasuredTokens({
    measuredTokens: 82_000,
    measuredAt: 2_000,
    lastBoundaryAt: 1_000,
    rewound: false,
    hasFoldableExchanges: true,
  });
  expect(fresh).toBe(82_000);
  expect(shouldCompact({ contextTokens: fresh, estimatedBytes: 12_000 * 4, budget: singleWindowIdleBudget(window), window })).toBe(true);

  // Foreground hot chat keeps using compactionReading (undefined for meter) and 200k budget -> never interrupts at 220k meter bloat.
  expect(shouldCompact({
    contextTokens: undefined,
    hardLimitTokens: compactionReading({ contextReading: "meter" }, { tokens: 220_000, window })?.tokens,
    estimatedBytes: 12_000 * 4,
    budget: singleWindowCompactBudget(window),
    window,
  })).toBe(false);

  // Guardrails: no foldable exchanges, rewound, or stale/missing timestamp after boundary all return undefined.
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: 2_000, lastBoundaryAt: 1_000, hasFoldableExchanges: false })).toBeUndefined();
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: 2_000, lastBoundaryAt: 1_000, rewound: true, hasFoldableExchanges: true })).toBeUndefined();
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: 1_000, lastBoundaryAt: 1_000, hasFoldableExchanges: true })).toBeUndefined();
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: 999, lastBoundaryAt: 1_000, hasFoldableExchanges: true })).toBeUndefined();
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: undefined, lastBoundaryAt: 1_000, hasFoldableExchanges: true })).toBeUndefined();
  expect(singleWindowIdleMeasuredTokens({ measuredTokens: 120_000, measuredAt: undefined, lastBoundaryAt: 1_000, hasFoldableExchanges: true, allowMissingMeasuredAt: true })).toBe(120_000);
});

it("detects compaction thrashing and resolves singleWindowMode vs regular current tokens", async () => {
  const { foldThrashing, compactionThrashTokens } = await import("./context-budget.ts");
  expect(foldThrashing(200_000, 185_000)).toBe(true);
  expect(foldThrashing(200_000, 180_000)).toBe(true);
  expect(foldThrashing(200_000, 179_999)).toBe(false);
  expect(foldThrashing(200_000, 100_000)).toBe(false);
  expect(foldThrashing(undefined, 185_000)).toBe(false);
  expect(foldThrashing(200_000, undefined)).toBe(false);

  // Regular mode uses measurement?.tokens directly.
  expect(compactionThrashTokens({ singleWindowMode: false, hardLimitTokens: 999_000, contextTokens: 888_000, historyTokens: 777_000, measuredTokens: 185_000 })).toBe(185_000);
  expect(compactionThrashTokens({ singleWindowMode: false, historyTokens: 185_000, measuredTokens: undefined })).toBeUndefined();

  // singleWindowMode falls back through hardLimitTokens -> contextTokens -> historyTokens.
  expect(compactionThrashTokens({ singleWindowMode: true, hardLimitTokens: 190_000, contextTokens: 120_000, historyTokens: 50_000, measuredTokens: 10_000 })).toBe(190_000);
  expect(compactionThrashTokens({ singleWindowMode: true, hardLimitTokens: undefined, contextTokens: 185_000, historyTokens: 50_000 })).toBe(185_000);
  expect(compactionThrashTokens({ singleWindowMode: true, hardLimitTokens: undefined, contextTokens: undefined, historyTokens: 182_000 })).toBe(182_000);

  // Combined thrash check in singleWindowMode when an unshrinkable history refills right back to tokensBefore.
  const swCurrent = compactionThrashTokens({ singleWindowMode: true, hardLimitTokens: undefined, contextTokens: undefined, historyTokens: 185_000 });
  expect(foldThrashing(200_000, swCurrent)).toBe(true);
  const swShrank = compactionThrashTokens({ singleWindowMode: true, hardLimitTokens: undefined, contextTokens: 90_000, historyTokens: 40_000 });
  expect(foldThrashing(200_000, swShrank)).toBe(false);
});
