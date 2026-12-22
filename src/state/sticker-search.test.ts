import { expect, it, vi } from "vitest";
import { STICKER_EMOTION_SPECS, type StickerRecord } from "../../shared/stickers";
import { filterStickersByQuery, matchStickerSuggestions } from "./stickers";

vi.mock("./store", () => ({ api: vi.fn() }));

const EMOTION_LABEL_BY_SLUG = new Map<string, string>(
  STICKER_EMOTION_SPECS.map((spec) => [spec.slug, spec.label]),
);

function stickerSearchHaystack(s: StickerRecord): string {
  const meta = s.meta;
  const slugLabel = meta?.slug ? EMOTION_LABEL_BY_SLUG.get(meta.slug) ?? "" : "";
  return [
    s.keywords,
    meta?.label,
    meta?.slug,
    slugLabel,
    ...(meta?.phrases ?? []),
    ...(meta?.tones ?? []),
    meta?.caption,
    s.filename,
    s.id,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();
}

function oldFilter(query: string, stickers: readonly StickerRecord[]): StickerRecord[] {
  const active = stickers.filter((s) => !s.archivedAt);
  const q = query.trim().toLowerCase();
  if (!q) return active;
  const tokens = q.split(/\s+/).filter(Boolean);
  return active.filter((s) => {
    const hay = stickerSearchHaystack(s);
    return tokens.every((tok) => hay.includes(tok));
  });
}

function stickerKeywordTokens(s: StickerRecord): string[] {
  const raw = [
    s.keywords,
    s.meta?.label,
    s.meta?.slug,
    s.meta?.slug ? EMOTION_LABEL_BY_SLUG.get(s.meta.slug) : undefined,
    ...(s.meta?.phrases ?? []),
    ...(s.meta?.tones ?? []),
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
  return raw
    .toLowerCase()
    .split(/[\s,，、;；/|]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function oldMatch(
  query: string,
  stickers: readonly StickerRecord[],
  limit = 6,
): StickerRecord[] {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 12 || trimmed.startsWith("/") || trimmed.startsWith("@")) {
    return [];
  }
  const q = trimmed.toLowerCase();
  const scored: Array<{ sticker: StickerRecord; score: number }> = [];

  for (const s of stickers) {
    if (s.archivedAt) continue;
    const tokens = stickerKeywordTokens(s);
    const hay = stickerSearchHaystack(s);
    let score = 0;

    if (tokens.some((tok) => tok === q)) {
      score = 120;
    } else if (tokens.some((tok) => tok.startsWith(q))) {
      score = 80;
    } else if (q.length >= 2 || [...q].some((ch) => (ch.codePointAt(0) ?? 0) > 127)) {
      if (hay.includes(q)) score = 45;
    }

    if (score <= 0) continue;
    if (s.favorite) score += 12;
    score += Math.min(15, s.useCount ?? 0);
    scored.push({ sticker: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.sticker.lastUsedAt ?? 0) - (a.sticker.lastUsedAt ?? 0);
  });

  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.sticker);
}


function sample(size: number): StickerRecord[] {
  return Array.from({ length: size }, (_, i) => ({
    id: "s" + i, packId: "pack", filename: i + ".png", mime: "image/png", ext: "png",
    bytes: 42, sha256: "", url: "", createdAt: i, updatedAt: i,
    keywords: ["开心，Happy、笑", "笑了|ok/Hi", "贴贴；抱抱", "ok;冷静"][i % 4]!,
    meta: { v: 1, slug: i % 2 ? "hug" : "smug", phrases: ["早安", "hello"], tones: ["软萌"], caption: "猫猫" },
    favorite: i % 5 === 0, archivedAt: i % 17 === 0 ? 1 : null, useCount: i % 21, lastUsedAt: i % 12,
  }));
}

it("matches the original order, exclusions, limits and tokenization", () => {
  const items = sample(250);
  for (const q of ["", "笑", "H", "happy", "抱抱", " 贴贴 ", "叉腰", "hello 软萌", "猫猫", ".png", "s24", "@ok", "/hi", "123456789012", "1234567890123"]) {
    expect(filterStickersByQuery(q, items)).toEqual(oldFilter(q, items));
    for (const limit of [-1, 6, 250]) expect(matchStickerSuggestions(q, items, limit)).toEqual(oldMatch(q, items, limit));
  }
});

it("tracks edits, auto-tags, replacements and removal even with reused objects", () => {
  const items = sample(2);
  const item = items[1]!;
  expect(matchStickerSuggestions("ok", items)).toEqual([item]);
  item.keywords = "新词";
  item.meta!.phrases![0] = "新标签";
  expect(matchStickerSuggestions("ok", items)).toEqual([]);
  expect(matchStickerSuggestions("新标签", items)).toEqual([item]);
  expect(filterStickersByQuery("新词 新标签", items)).toEqual([item]);
  items[1] = { ...item, keywords: "替换" };
  expect(filterStickersByQuery("新词", items)).toEqual([]);
  items.pop();
  expect(matchStickerSuggestions("替换", items)).toEqual([]);
});

it.runIf(process.env.STICKER_BENCH)("measures median warm search + suggestions in ms", () => {
  for (const size of [500, 2000, 5000]) {
    const items = sample(size);
    function measure(filter: typeof oldFilter, match: typeof oldMatch) {
      const times: number[] = [];
      for (let i = 0; i < 36; i++) {
        const start = performance.now();
        filter("happy 软萌", items);
        match("笑", items);
        if (i >= 5) times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[15]!;
    }
    const before = measure(oldFilter, oldMatch);
    const after = measure(filterStickersByQuery, matchStickerSuggestions);
    process.stdout.write(JSON.stringify({ size, before, after, speedup: before / after }) + "\n");
  }
}, 30000);
