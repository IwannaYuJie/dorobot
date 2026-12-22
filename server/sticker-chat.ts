import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseStickerSegments, STICKER_ID_PATTERN, type StickerMeta, type StickerRecord } from "../shared/stickers.ts";
import type { TurnImageInput } from "./contracts.ts";
import { getSeenSticker, getSticker, MAX_STICKER_BYTES, stickerBySha256 } from "./stickers-db.ts";
import { extractSteerImages, extractTurnImages, type ExtractTurnImagesOptions } from "./turn-images.ts";

const STICKER_ID = new RegExp(`^${STICKER_ID_PATTERN}$`);

export function isChatStickerId(id: unknown): id is string {
  return typeof id === "string" && STICKER_ID.test(id);
}

function description(meta: StickerMeta | undefined, sticker?: StickerRecord): string {
  const label = meta?.label || meta?.caption || sticker?.keywords || sticker?.filename || "表情";
  const phrase = meta?.phrases?.find((one) => one !== label);
  const raw = phrase ? `${label}（${phrase}）` : label;
  const clean = raw.replace(/[\p{Cc}\p{Cf}\p{Cs}{}<>[\]`]/gu, " ").replace(/\s+/g, " ").trim();
  return `[用户发送表情包：${Array.from(clean || "表情").slice(0, 70).join("")}]`;
}

export function projectStickerText(db: DatabaseSync, text: string): string {
  if (!text.includes("{{sticker:")) return text;
  return parseStickerSegments(text).map((segment) => {
    if (segment.kind === "text") return segment.text;
    const sticker = getSticker(db, segment.id);
    return description(sticker?.meta, sticker ?? undefined);
  }).join("");
}

function seenImageText(db: DatabaseSync, image: TurnImageInput): string | undefined {
  if (image.bytes > MAX_STICKER_BYTES) return undefined;
  try {
    const hash = createHash("sha256").update(readFileSync(image.path)).digest("hex");
    const sticker = stickerBySha256(db, hash);
    if (sticker) return description(sticker.meta, sticker);
    const seen = getSeenSticker(db, hash);
    return seen ? description(seen) : undefined;
  } catch {
    return undefined;
  }
}

export function projectStickerInput(
  db: DatabaseSync, text: string, options: ExtractTurnImagesOptions = {},
): ReturnType<typeof extractTurnImages> {
  return extractTurnImages(projectStickerText(db, text), {
    ...options,
    knownImageText: (image) => seenImageText(db, image),
  });
}


export function projectStickerSteerInputs(db: DatabaseSync, texts: readonly string[]): ReturnType<typeof extractSteerImages> {
  return extractSteerImages(texts.map((text) => projectStickerText(db, text)), {
    knownImageText: (image) => seenImageText(db, image),
  });
}
