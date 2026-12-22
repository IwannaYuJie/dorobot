export type StickerFrequency = "low" | "medium" | "high";

export interface BotStickerConfig {
  enabled: boolean;
  packIds: string[];
  frequency: StickerFrequency;
}

export interface StickerPack {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  stickerCount: number;
  createdAt: number;
  updatedAt: number;
}

export const STICKER_EMOTION_SPECS = [
  { slug: "smug", label: "叉腰得意", group: "catgirl" },
  { slug: "tsun", label: "哼才不是", group: "catgirl" },
  { slug: "shy", label: "害羞", group: "catgirl" },
  { slug: "hug", label: "贴贴", group: "catgirl" },
  { slug: "pat", label: "摸摸头", group: "catgirl" },
  { slug: "yay", label: "好耶", group: "praise" },
  { slug: "lol", label: "笑死", group: "banter" },
  { slug: "thumbs", label: "大佬牛逼", group: "praise" },
  { slug: "ok", label: "收到", group: "work" },
  { slug: "done", label: "搞定比心", group: "work" },
  { slug: "work", label: "搬砖中", group: "work" },
  { slug: "slack", label: "摸鱼", group: "work" },
  { slug: "sleep", label: "快去睡", group: "care" },
  { slug: "night", label: "晚安", group: "care" },
  { slug: "shock", label: "震惊", group: "banter" },
  { slug: "speechless", label: "无语", group: "banter" },
  { slug: "eyeroll", label: "就这", group: "banter" },
  { slug: "tea", label: "吃瓜", group: "banter" },
  { slug: "angry", label: "炸毛", group: "catgirl" },
  { slug: "cry", label: "委屈", group: "catgirl" },
  { slug: "run", label: "润了", group: "work" },
  { slug: "think", label: "问号", group: "banter" },
  { slug: "please", label: "求求", group: "catgirl" },
  { slug: "fight", label: "冲鸭", group: "work" },
  { slug: "hungry", label: "饿饿", group: "care" },
  { slug: "water", label: "多喝水", group: "care" },
] as const;

export type StickerEmotionKey = (typeof STICKER_EMOTION_SPECS)[number]["slug"];
export const STICKER_EMOTION_KEYS: readonly StickerEmotionKey[] = STICKER_EMOTION_SPECS.map((s) => s.slug);
export const STICKER_EMOTION_SET: ReadonlySet<string> = new Set(STICKER_EMOTION_KEYS);

export interface StickerMeta {
  v: 1;
  slug?: StickerEmotionKey;
  label?: string;
  phrases?: string[];
  tones?: string[];
  persona?: string;
  caption?: string;
  animated?: boolean;
  source?: "preset" | "upload" | "zip" | "url" | "chat";
}

export interface StickerRecord {
  id: string;
  packId: string;
  filename: string;
  mime: string;
  ext: string;
  bytes: number;
  sha256: string;
  keywords: string;
  url: string;
  thumbUrl?: string;
  width?: number;
  height?: number;
  animated?: boolean;
  meta?: StickerMeta;
  useCount?: number;
  lastUsedAt?: number | null;
  favorite?: boolean;
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export const STICKER_FREQUENCIES: readonly StickerFrequency[] = ["low", "medium", "high"];

export function normalizeBotStickerConfig(raw: unknown): BotStickerConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const enabled = Boolean(obj.enabled);
  const packIds = Array.isArray(obj.packIds)
    ? [...new Set(obj.packIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
    : [];
  const freqRaw = obj.frequency;
  const frequency: StickerFrequency =
    freqRaw === "low" || freqRaw === "medium" || freqRaw === "high" ? freqRaw : "medium";
  return { enabled, packIds, frequency };
}

export const STICKER_ID_PATTERN = "[a-zA-Z0-9_-]{1,80}";
export const STICKER_TAG_RE = /\{\{sticker:([a-zA-Z0-9_-]{1,80})\}\}/g;

export function createStickerTagRegex(): RegExp {
  return /\{\{sticker:([a-zA-Z0-9_-]{1,80})\}\}/g;
}

export type StickerSegment =
  | { kind: "text"; text: string }
  | { kind: "sticker"; id: string };

/**
 * Buffers an incomplete `{{sticker:...` token at the tail of a streaming message
 * so users never see raw tag syntax flicker during typewriter output.
 */
export function bufferIncompleteStickerTail(text: string, streaming: boolean): string {
  if (!streaming || !text) return text;
  const lastOpen = text.lastIndexOf("{{");
  if (lastOpen >= 0) {
    const tail = text.slice(lastOpen);
    if (/^\{\{sticker:[a-zA-Z0-9_-]{0,80}\}?$/.test(tail)) {
      return text.slice(0, lastOpen);
    }
    if ("{{sticker:".startsWith(tail)) {
      return text.slice(0, lastOpen);
    }
  }
  if (text.endsWith("{") && !text.endsWith("{{")) {
    // Only hold a lone trailing '{' if it isn't preceded by another '{'
    return text.slice(0, -1);
  }
  return text;
}

/**
 * Removes all `{{sticker:<id>}}` tags from text for plain-text copy, TTS, search, and digests,
 * without disturbing code blocks, inline code spans, or Markdown line breaks.
 */
export function stripStickerTags(text: string): string {
  if (!text || !text.includes("{{sticker:")) return text;
  const segments = parseStickerSegments(text);
  if (!segments.some((seg) => seg.kind === "sticker")) return text;

  let out = "";
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.kind === "text") {
      out += seg.text;
      continue;
    }
    // Remove spaces/tabs immediately adjacent to a stripped sticker tag on the same line,
    // without touching prior lines' trailing two-space Markdown line breaks.
    const nextSeg = segments[i + 1];
    const nextText = nextSeg?.kind === "text" ? nextSeg.text : "";
    const lastNewline = out.lastIndexOf("\n");
    const currentLineTail = out.slice(lastNewline + 1);
    if (/^[ \t]+$/.test(currentLineTail) && (!nextText || nextText.startsWith("\n") || /^[ \t]/.test(nextText))) {
      out = out.slice(0, lastNewline + 1);
    } else if (/[ \t]+$/.test(out) && (!nextText || nextText.startsWith("\n"))) {
      out = out.replace(/[ \t]+$/, "");
    } else if (/[ \t]+$/.test(out) && /^[ \t]+/.test(nextText)) {
      // Collapse double horizontal spacing around an inline sticker into a single space.
      out = out.replace(/[ \t]+$/, " ");
      if (nextSeg && nextSeg.kind === "text") {
        nextSeg.text = nextSeg.text.replace(/^[ \t]+/, "");
      }
    }
    // If stripping a standalone sticker line leaves two adjacent newlines, drop one extra line break.
    if ((out.endsWith("\n") || out === "") && nextSeg && nextSeg.kind === "text" && nextSeg.text.startsWith("\n")) {
      nextSeg.text = nextSeg.text.replace(/^\r?\n/, "");
    }
  }
  return out.replace(/\n+$/, "").replace(/^\n+/, "");
}

function findInlineCodeClose(text: string, from: number, tickLen: number): number {
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const hit = text.indexOf("`", pos);
    if (hit < 0) return -1;
    // Inline code spans in CommonMark cannot cross blank lines.
    if (nl >= 0 && nl < hit) {
      const restLine = text.slice(nl + 1);
      if (/^[ \t]*\r?\n/.test(restLine)) return -1;
    }
    let end = hit;
    while (end < text.length && text[end] === "`") end += 1;
    if (end - hit === tickLen) return end;
    pos = end;
  }
  return -1;
}

/**
 * Splits message markdown text into alternating text and sticker segments,
 * ignoring `{{sticker:...}}` inside fenced code blocks (```, ~~~, or unclosed streaming fences)
 * or inline code spans.
 */
export function parseStickerSegments(text: string): StickerSegment[] {
  if (!text || !text.includes("{{sticker:")) {
    return text ? [{ kind: "text", text }] : [];
  }
  const segments: StickerSegment[] = [];
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === "text") prev.text += chunk;
    else segments.push({ kind: "text", text: chunk });
  };

  let pos = 0;
  let atLineStart = true;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  while (pos < text.length) {
    if (atLineStart) {
      const lineEndIdx = text.indexOf("\n", pos);
      const lineEnd = lineEndIdx >= 0 ? lineEndIdx + 1 : text.length;
      const line = text.slice(pos, lineEnd);

      if (fenceChar) {
        pushText(line);
        const stripped = line.replace(/\r?\n$/, "");
        const closeMatch = stripped.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
        pos = lineEnd;
        atLineStart = true;
        continue;
      }

      const openMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? "";
        if (marker[0] === "~" || !info.includes("`")) {
          fenceChar = marker[0] as "`" | "~";
          fenceLen = marker.length;
          pushText(line);
          pos = lineEnd;
          atLineStart = true;
          continue;
        }
      }
    }

    if (text[pos] === "`") {
      let end = pos;
      while (end < text.length && text[end] === "`") end += 1;
      const close = findInlineCodeClose(text, end, end - pos);
      if (close > 0) {
        pushText(text.slice(pos, close));
        atLineStart = text[close - 1] === "\n";
        pos = close;
        continue;
      }
      pushText(text.slice(pos, end));
      atLineStart = false;
      pos = end;
      continue;
    }

    if (text.startsWith("{{sticker:", pos)) {
      const sub = text.slice(pos);
      const m = sub.match(/^\{\{sticker:([a-zA-Z0-9_-]{1,80})\}\}/);
      if (m) {
        segments.push({ kind: "sticker", id: m[1]! });
        pos += m[0].length;
        atLineStart = false;
        continue;
      }
    }

    const nextNl = text.indexOf("\n", pos);
    const nextTick = text.indexOf("`", pos);
    const nextSticker = text.indexOf("{{sticker:", pos + 1);
    let next = text.length;
    if (nextNl >= 0 && nextNl < next) next = nextNl + 1;
    if (nextTick >= 0 && nextTick < next) next = nextTick;
    if (nextSticker >= 0 && nextSticker < next) next = nextSticker;
    if (next <= pos) next = pos + 1;

    const chunk = text.slice(pos, next);
    pushText(chunk);
    atLineStart = chunk.endsWith("\n");
    pos = next;
  }

  return segments;
}

export function isStickerOnlyMessage(text: string, streaming = false): boolean {
  const effective = streaming ? bufferIncompleteStickerTail(text, true) : text;
  if (streaming && text && effective.length < text.length && effective.trim().length === 0) {
    return true;
  }
  const segments = parseStickerSegments(effective);
  if (!segments.some((s) => s.kind === "sticker")) return false;
  return segments.every((s) => s.kind === "sticker" || s.text.trim().length === 0);
}
export function filenameToStickerKeywords(filename: string): string {
  const base = filename.replace(/\.[a-zA-Z0-9]+$/, "");
  const cleaned = base
    .replace(/^(?:\d{1,4}[_-]+)+/, "")
    .replace(/[_-]+\d{1,4}$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || base;
}

export type StickerBubbleSegment =
  | { kind: "text"; text: string }
  | { kind: "sticker"; id: string };

/**
 * Splits a chat message (bot or user) into standalone adjacent bubbles:
 * text bubble(s) + frameless sticker bubble(s), ignoring tags inside code spans/fences.
 */
export function splitBubbleSegments(text: string, streaming = false): StickerBubbleSegment[] {
  const effective = streaming ? bufferIncompleteStickerTail(text, true) : text;
  if (!effective) return [];
  if (!effective.includes("{{sticker:")) {
    return [{ kind: "text", text: effective }];
  }
  const raw = parseStickerSegments(effective);
  if (!raw.some((seg) => seg.kind === "sticker")) {
    return [{ kind: "text", text: effective }];
  }
  const bubbles: StickerBubbleSegment[] = [];
  for (const seg of raw) {
    if (seg.kind === "sticker") {
      bubbles.push({ kind: "sticker", id: seg.id });
      continue;
    }
    const cleaned = seg.text.replace(/^[ \t]*\r?\n+/, "").replace(/\r?\n+[ \t]*$/, "").trim();
    if (cleaned) {
      const prev = bubbles[bubbles.length - 1];
      if (prev && prev.kind === "text") prev.text = `${prev.text}\n${cleaned}`;
      else bubbles.push({ kind: "text", text: cleaned });
    }
  }
  return bubbles;
}

export function extractStickerIds(text: string): string[] {
  if (!text || !text.includes("{{sticker:")) return [];
  return parseStickerSegments(text)
    .filter((s): s is Extract<StickerSegment, { kind: "sticker" }> => s.kind === "sticker")
    .map((s) => s.id);
}

export function formatStickerMessageText(text?: string | null, stickerId?: string | null): string {
  const cleanText = typeof text === "string" ? text.trim() : "";
  const cleanId = typeof stickerId === "string" ? stickerId.trim() : "";
  if (!cleanId) return cleanText;
  const tag = `{{sticker:${cleanId}}}`;
  if (!cleanText) return tag;
  if (cleanText.includes(tag)) return cleanText;
  return `${cleanText}\n${tag}`;
}
