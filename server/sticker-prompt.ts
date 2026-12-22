import { STICKER_EMOTION_SPECS, type BotStickerConfig } from "../shared/stickers.ts";

const STICKER_PROMPT = [
  "## 聊天表情包",
  "闲聊时可单独发表情，或在回复结尾最多加一个 {{sticker:情绪键}}。已知贴纸也可用精确 ID。技术排查、报错、代码和安全提醒不发表情。",
  "贴合当下语境选图：区分安慰与嘲讽、自嘲与指责，勿机械照搬用户情绪；勿在正文提及或列举内部情绪键、图包名或可用列表；勿在表情前加「给你发个表情包：」等引导语。",
  STICKER_EMOTION_SPECS.map(({ slug, label }) => `${slug} ${label}`).join(" / "),
  "例：嘿嘿，猜中了！ {{sticker:smug}}",
  "例：{{sticker:hug}}",
].join("\n");

export function buildStickerSystemPrompt(options: {
  stickersEnabledGlobal: boolean;
  botStickerConfig?: BotStickerConfig;
  isSubagentTurn?: boolean;
}): string {
  return options.stickersEnabledGlobal && options.botStickerConfig?.enabled && !options.isSubagentTurn ? STICKER_PROMPT : "";
}
