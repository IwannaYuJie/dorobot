import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StickerRecord } from "../shared/stickers.ts";
import { importPresetStickerPack } from "./preset-stickers.ts";
import { applyStickerGate, filterStickerDelta, isExplicitStickerRequest, noteStickerMuteCommand } from "./sticker-gate.ts";
import { buildStickerSystemPrompt } from "./sticker-prompt.ts";
import { searchStickers } from "./sticker-search.ts";
import { getStickerEmbeddings, listEmbeddedStickerIds, listStickers, saveStickerEmbedding } from "./stickers-db.ts";

let db: DatabaseSync;
let dir: string;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  dir = mkdtempSync(join(tmpdir(), "sticker-gate-"));
  importPresetStickerPack(db, dir);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function gate(text: string, options: Partial<Parameters<typeof applyStickerGate>[0]> = {}) {
  return applyStickerGate({ db, threadId: "thread", config: { enabled: true, frequency: "high", packIds: [] },
    enabled: true, now: 100_000, text, ...options });
}

describe("sticker gate", () => {
  it("resolves aliases and exact IDs, removes the lead-in, and moves stickers to a separate final line", () => {
    expect(gate("好耶【表情：抱抱】！给你发个表情：").text).toBe("好耶！\n{{sticker:preset_v2_hug}}");
    expect(gate("[[ STICKER: preset_working ]]").text).toBe("{{sticker:preset_working}}");
    expect(gate("下班啦 {{sticker:淡定围观}}").stickerId).toBe("preset_tea");
  });

  it("drops unknown marker-only replies and leaves code literals intact", () => {
    expect(gate("{{sticker:nonexistent_qg7q}}")).toEqual({ text: "", dropEmpty: true, stickerId: undefined });
    const fenced = "```js\nconst tag = '{{sticker:smug}}';\n```";
    expect(gate(`${fenced}\n{{sticker:yay}}`).text).toBe(fenced);
    expect(gate("这是 `【表情：笑死】` {{sticker:uncanny_qg7q}}").text).toBe("这是 `【表情：笑死】`");
    expect(gate("【表情：】").dropEmpty).toBe(true);
  });

  it("suppresses technical failures and lengthy troubleshooting while preserving prose", () => {
    expect(gate("部署失败，详见日志。{{sticker:yay}}").text).toBe("部署失败，详见日志。");
    const body = "检查数据库权限及服务端口。".repeat(35);
    expect(gate(`${body} [[sticker:yay]]`).text).toBe(body);
  });

  it("keeps mute scoped to a conversation, expires it in 24 hours, and supports explicit unmute", () => {
    noteStickerMuteCommand(db, "thread", "请别发表情包！", 100_000);
    expect(gate("{{sticker:yay}}").dropEmpty).toBe(true);
    expect(gate("{{sticker:yay}}", { threadId: "other" }).stickerId).toBeDefined();
    expect(gate("{{sticker:yay}}", { now: 100_000 + 24 * 60 * 60_000 }).stickerId).toBeDefined();
    noteStickerMuteCommand(db, "thread", "别发图", 100_001);
    noteStickerMuteCommand(db, "thread", "可以发表情了", 100_002);
    expect(gate("{{sticker:thumbs}}", { now: 100_002 + 24 * 60 * 60_000 }).stickerId).toMatch(/thumbs/);
  });

  it("does not repeat a sticker within eight turns and enforces elapsed time and turn cooldown", () => {
    const exact = "{{sticker:preset_working}}";
    expect(gate(exact).stickerId).toBe("preset_working");
    for (let i = 0; i < 8; i += 1) expect(gate(exact).dropEmpty).toBe(true);
    expect(gate(exact).stickerId).toBe("preset_working");
    const config = { enabled: true, frequency: "medium", packIds: [] } as const;
    const medium = { config: { ...config, packIds: [] } };
    expect(gate("{{sticker:cry}}", medium).dropEmpty).toBe(true);
    expect(gate("{{sticker:cry}}", { ...medium, now: 135_000 }).dropEmpty).toBe(true);
    expect(gate("{{sticker:cry}}", { ...medium, now: 135_000 }).stickerId).toBe("preset_v2_cry");
  });

  it("withholds incomplete and full sticker markers from live deltas", () => {
    const first = filterStickerDelta("好耶{{sti");
    expect(first).toEqual({ delta: "好耶", pending: "{{sti" });
    expect(filterStickerDelta(first.pending + "cker: yay}}！")).toEqual({ delta: "！", pending: "" });
  });

  it("samples near-top candidates with broad (24) vs focused (8) pool caps and supports deterministic RNG", () => {
    const makeEmotionSticker = (i: number, keywords: string): StickerRecord => ({
      id: `yay_${String(i).padStart(2, "0")}`,
      packId: "pack_pool",
      filename: `yay_${i}.png`,
      mime: "image/png",
      ext: "png",
      bytes: 64,
      sha256: `sha_${i}`,
      keywords,
      url: `/api/stickers/files/pack_pool/yay_${i}.png`,
      meta: { v: 1, slug: "yay", label: "开心" },
      createdAt: i,
      updatedAt: i,
    });

    // 30 identical emotion-only stickers -> broad pool capped at 24
    const broadList = Array.from({ length: 30 }, (_, i) => makeEmotionSticker(i, "yay 开心"));
    expect(searchStickers(db, broadList, { label: "yay", emotion: "yay", random: () => 0 })?.id).toBe("yay_00");
    expect(searchStickers(db, broadList, { label: "yay", emotion: "yay", random: () => 0.5 })?.id).toBe("yay_12");
    expect(searchStickers(db, broadList, { label: "yay", emotion: "yay", random: () => 0.9999 })?.id).toBe("yay_23");

    // Strong context differentiation (top 12 match userText "火锅") -> focused pool capped at 8
    const focusedList = Array.from({ length: 30 }, (_, i) =>
      makeEmotionSticker(i, i < 12 ? "yay 开心 火锅" : "yay 开心"),
    );
    expect(searchStickers(db, focusedList, {
      label: "yay", emotion: "yay", userText: "今晚吃火锅太爽了", random: () => 0,
    })?.id).toBe("yay_00");
    expect(searchStickers(db, focusedList, {
      label: "yay", emotion: "yay", userText: "今晚吃火锅太爽了", random: () => 0.9999,
    })?.id).toBe("yay_07");

    // Candidates below bestScore - 2.0 are excluded (3 context tokens = +3 vs 0 -> gap 3 > 2.0)
    const sharpList = [
      makeEmotionSticker(0, "yay 开心 火锅 烧烤 奶茶"),
      makeEmotionSticker(1, "yay 开心"),
    ];
    expect(searchStickers(db, sharpList, {
      label: "yay", emotion: "yay", userText: "火锅 烧烤 奶茶", random: () => 0.9999,
    })?.id).toBe("yay_00");
  });

  it("loads embeddings via a single batch SQL query and lists embedded IDs without reading BLOBs", () => {
    const sample = listStickers(db).slice(0, 12);
    expect(sample.length).toBe(12);
    const ids = sample.map((sticker) => sticker.id);
    for (let i = 0; i < 10; i += 1) {
      saveStickerEmbedding(db, sample[i]!, "local-v1", new Float32Array([i + 1, 0.5, -0.25, 2]));
    }

    const prepareSpy = vi.spyOn(db, "prepare");
    const vectors = getStickerEmbeddings(db, "local-v1", ids);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(vectors.size).toBe(10);
    expect(vectors.get(ids[0]!)?.[0]).toBe(1);
    expect(vectors.get(ids[9]!)?.[0]).toBe(10);
    expect(vectors.has(ids[10]!)).toBe(false);

    prepareSpy.mockClear();
    expect(getStickerEmbeddings(db, "local-v1", []).size).toBe(0);
    expect(prepareSpy).not.toHaveBeenCalled();

    prepareSpy.mockClear();
    const embeddedIds = listEmbeddedStickerIds(db, "local-v1");
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(String(prepareSpy.mock.calls[0]?.[0])).toContain("SELECT id FROM stickers WHERE embed_model = ? AND embedding IS NOT NULL");
    expect(embeddedIds.size).toBe(10);
    expect(embeddedIds.has(ids[0]!)).toBe(true);
    expect(embeddedIds.has(ids[10]!)).toBe(false);
    expect(listEmbeddedStickerIds(db, "other-model").size).toBe(0);
    prepareSpy.mockRestore();
  });

  it("keeps static sticker prompt cache-invariant with context, anti-leak, and no-lead-in rules", () => {
    const promptA = buildStickerSystemPrompt({
      stickersEnabledGlobal: true,
      botStickerConfig: { enabled: true, packIds: ["pack_1"], frequency: "low" },
    });
    const promptB = buildStickerSystemPrompt({
      stickersEnabledGlobal: true,
      botStickerConfig: { enabled: true, packIds: ["pack_2", "pack_3"], frequency: "high" },
    });
    expect(promptA).toBe(promptB);
    expect(promptA).toContain("安慰");
    expect(promptA).toContain("嘲讽");
    expect(promptA).toContain("自嘲");
    expect(promptA).toContain("指责");
    expect(promptA).toContain("内部情绪键");
    expect(promptA).toContain("给你发个表情包：");
    expect(promptA).not.toContain("pack_1");
    expect(promptA).not.toContain("pack_2");
  });

  it("exempts cooldown only for explicit sticker requests without bypassing mute, technical, or alreadySent guards", () => {
    for (const phrase of [
      "发个表情包",
      "发一个表情包",
      "发一张表情包吧",
      "来个图",
      "来一张表情图！",
      "给我发个表情",
      "甩张表情包",
      "再来个开心的表情包",
      "忙了一天，给我甩一个表情包看看",
    ]) {
      expect(isExplicitStickerRequest(phrase), phrase).toBe(true);
    }
    for (const phrase of [
      "改表情包代码",
      "帮我查表情包库有多少张",
      "参考示例应用的表情包插件，它包含一个表情包库",
      "不要给我发个表情包",
      "别发表情包",
      "发一张图表给我",
      "写个表情包单测",
      "```\n发个表情包\n```",
    ]) {
      expect(isExplicitStickerRequest(phrase), phrase).toBe(false);
    }

    const lowConfig = { enabled: true, frequency: "low" as const, packIds: [] };
    // First sticker sends normally, entering low cooldown (5 turns / 90s)
    expect(gate("收到 {{sticker:yay}}", { config: lowConfig, now: 100_000 }).stickerId).toBeDefined();
    // Next turn immediately with technical/code mention of 表情包 stays blocked by cooldown
    expect(gate("好的 {{sticker:hug}}", {
      config: lowConfig, now: 101_000, userText: "帮我改表情包代码",
    }).stickerId).toBeUndefined();
    // Explicit sticker request bypasses turn & time cooldown immediately
    expect(gate("接住 {{sticker:hug}}", {
      config: lowConfig, now: 102_000, userText: "给我发个表情包",
    }).stickerId).toBe("preset_v2_hug");

    // Security boundaries remain strictly enforced even on explicit request:
    // 1. alreadySent
    expect(gate("再来 {{sticker:cry}}", {
      config: lowConfig, now: 103_000, userText: "发张表情包", alreadySent: true,
    }).stickerId).toBeUndefined();
    // 2. HARD_MUTE (error/code/security)
    expect(gate("Error: boom\n{{sticker:cry}}", {
      config: lowConfig, now: 103_000, userText: "发张表情包",
    }).stickerId).toBeUndefined();
    // 3. Long technical troubleshooting (>350 chars + TECHNICAL)
    const techBody = "检查数据库权限及服务端口日志。".repeat(30);
    expect(gate(`${techBody} {{sticker:cry}}`, {
      config: lowConfig, now: 103_000, userText: "发张表情包",
    }).stickerId).toBeUndefined();
    // 4. mutedUntil
    noteStickerMuteCommand(db, "thread", "别发表情包", 104_000);
    expect(gate("好吧 {{sticker:cry}}", {
      config: lowConfig, now: 105_000, userText: "给我发个表情包",
    }).stickerId).toBeUndefined();
  });
});
