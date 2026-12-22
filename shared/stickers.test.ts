import { describe, expect, it } from "vitest";
import {
  bufferIncompleteStickerTail,
  isStickerOnlyMessage,
  normalizeBotStickerConfig,
  parseStickerSegments,
  STICKER_EMOTION_KEYS,
  extractStickerIds,
  formatStickerMessageText,
  splitBubbleSegments,
  stripStickerTags,
} from "./stickers.ts";

describe("shared/stickers utilities", () => {
  it("normalizes bot sticker config safely", () => {
    expect(normalizeBotStickerConfig(null)).toBeUndefined();
    expect(normalizeBotStickerConfig({ enabled: true, packIds: ["p1", " p1 ", ""], frequency: "high" })).toEqual({
      enabled: true,
      packIds: ["p1"],
      frequency: "high",
    });
    expect(normalizeBotStickerConfig({ enabled: false, frequency: "bogus" })).toEqual({
      enabled: false,
      packIds: [],
      frequency: "medium",
    });
  });

  it("buffers incomplete sticker tag tails while streaming", () => {
    expect(bufferIncompleteStickerTail("Hello {{sticker:st_1", true)).toBe("Hello ");
    expect(bufferIncompleteStickerTail("Hello {{stick", true)).toBe("Hello ");
    expect(bufferIncompleteStickerTail("Hello {", true)).toBe("Hello ");
    expect(bufferIncompleteStickerTail("Hello {{sticker:st_1}}", true)).toBe("Hello {{sticker:st_1}}");
    expect(bufferIncompleteStickerTail("Hello {{sticker:st_1", false)).toBe("Hello {{sticker:st_1");
  });

  it("parses sticker segments while ignoring fenced and inline code blocks", () => {
    const input = [
      "Nice job! {{sticker:st_happy}}",
      "Inline `{{sticker:st_ignored}}` stays text.",
      "```md",
      "{{sticker:st_fenced}}",
      "```",
      "Done {{sticker:st_ok}}",
    ].join("\n");
    const segs = parseStickerSegments(input);
    const ids = segs.filter((s) => s.kind === "sticker").map((s) => s.id);
    expect(ids).toEqual(["st_happy", "st_ok"]);
    const texts = segs.filter((s) => s.kind === "text").map((s) => s.text).join("");
    expect(texts).toContain("`{{sticker:st_ignored}}`");
    expect(texts).toContain("{{sticker:st_fenced}}");
  });

  it("strips sticker tags cleanly for copy, TTS, search and digest", () => {
    expect(stripStickerTags("All set! {{sticker:st_1}}\n\n{{sticker:st_2}}")).toBe("All set!");
    expect(stripStickerTags("{{sticker:st_only}}")).toBe("");
  });

  it("detects sticker-only messages", () => {
    expect(isStickerOnlyMessage("{{sticker:st_1}}")).toBe(true);
    expect(isStickerOnlyMessage("  {{sticker:st_1}} \n {{sticker:st_2}}  ")).toBe(true);
    expect(isStickerOnlyMessage("Hello {{sticker:st_1}}")).toBe(false);
    expect(isStickerOnlyMessage("")).toBe(false);
  });
  it("exposes 26 canonical emotion keys", () => {
    expect(STICKER_EMOTION_KEYS).toHaveLength(26);
    expect(new Set(STICKER_EMOTION_KEYS).size).toBe(26);
    expect(STICKER_EMOTION_KEYS).toContain("smug");
    expect(STICKER_EMOTION_KEYS).toContain("water");
  });

  it("splits text and sticker tags into standalone bubbles while protecting code blocks", () => {
    expect(splitBubbleSegments("晚安～明天见\n{{sticker:preset_sleep}}")).toEqual([
      { kind: "text", text: "晚安～明天见" },
      { kind: "sticker", id: "preset_sleep" },
    ]);
    expect(splitBubbleSegments("  {{sticker:preset_proud}}  ")).toEqual([
      { kind: "sticker", id: "preset_proud" },
    ]);
    expect(splitBubbleSegments("代码里的 `{{sticker:fake}}` 不拆")).toEqual([
      { kind: "text", text: "代码里的 `{{sticker:fake}}` 不拆" },
    ]);
    expect(splitBubbleSegments("正在打字 {{sticker:pre", true)).toEqual([
      { kind: "text", text: "正在打字 {{sticker:pre".slice(0, 5) },
    ]);
  });

  it("extracts sticker ids and formats combined sticker message text", () => {
    expect(extractStickerIds("hi {{sticker:a}} `{{sticker:b}}` {{sticker:c}}")).toEqual(["a", "c"]);
    expect(formatStickerMessageText("", "preset_proud")).toBe("{{sticker:preset_proud}}");
    expect(formatStickerMessageText("太强了", "preset_proud")).toBe("太强了\n{{sticker:preset_proud}}");
  });
});
