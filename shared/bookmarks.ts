import {
  BOOKMARK_COLORS,
  BOOKMARK_TARGET_KINDS,
  type BookmarkBotCount,
  type BookmarkColor,
  type BookmarkListResponse,
  type BookmarkMediaRef,
  type BookmarkRecord,
  type BookmarkTagCount,
  type BookmarkTargetKind,
} from "../packages/phone-protocol/src/bookmarks.ts";

export {
  BOOKMARK_COLORS,
  BOOKMARK_TARGET_KINDS,
  type BookmarkBotCount,
  type BookmarkColor,
  type BookmarkListResponse,
  type BookmarkMediaRef,
  type BookmarkRecord,
  type BookmarkTagCount,
  type BookmarkTargetKind,
};

export const BOOKMARK_MAX_QUOTE = 12_000;
export const BOOKMARK_MAX_CONTEXT = 64;
export const BOOKMARK_MAX_NOTE = 8_000;
export const BOOKMARK_MAX_URL = 2_048;
export const BOOKMARK_MAX_TITLE = 500;
export const BOOKMARK_MAX_MEDIA_REF = 4_000;
export const BOOKMARK_MAX_THUMB = 180_000;
export const BOOKMARK_MAX_TAGS = 20;
export const BOOKMARK_MAX_TAG_LENGTH = 48;

export function isBookmarkTargetKind(value: unknown): value is BookmarkTargetKind {
  return typeof value === "string" && (BOOKMARK_TARGET_KINDS as readonly string[]).includes(value);
}

export function normalizeBookmarkColor(value: unknown, fallback: BookmarkColor = "amber"): BookmarkColor {
  return typeof value === "string" && (BOOKMARK_COLORS as readonly string[]).includes(value)
    ? (value as BookmarkColor)
    : fallback;
}

export function normalizeBookmarkTags(raw: unknown): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，\n]/g)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/^#+/, "").replace(/\s+/g, " ").slice(0, BOOKMARK_MAX_TAG_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= BOOKMARK_MAX_TAGS) break;
  }
  return out;
}

export function clampBookmarkSnippet(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  if (!value) return "";
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function parseBookmarkMediaRef(mediaRef: string | null | undefined): BookmarkMediaRef | null {
  if (!mediaRef) return null;
  try {
    const parsed = JSON.parse(mediaRef) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const pathValue = typeof parsed.path === "string" ? parsed.path : "";
    const nameValue = typeof parsed.name === "string" ? parsed.name : pathValue.split(/[\\/]/).pop() || "attachment";
    const kind = parsed.kind === "image" || parsed.kind === "video" || parsed.kind === "audio" || parsed.kind === "file"
      ? parsed.kind
      : "file";
    if (!pathValue && !parsed.previewUrl) return null;
    return {
      kind,
      path: pathValue,
      name: nameValue,
      ...(typeof parsed.mimeType === "string" ? { mimeType: parsed.mimeType } : {}),
      ...(typeof parsed.previewUrl === "string" ? { previewUrl: parsed.previewUrl } : {}),
      ...(typeof parsed.messageId === "string" ? { messageId: parsed.messageId } : {}),
      ...(typeof parsed.threadId === "string" ? { threadId: parsed.threadId } : {}),
    };
  } catch {
    return {
      kind: "file",
      path: mediaRef,
      name: mediaRef.split(/[\\/]/).pop() || "attachment",
    };
  }
}


export function sanitizeSafeLinkUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return clampBookmarkSnippet(trimmed, BOOKMARK_MAX_URL);
  } catch {
    return null;
  }
}

export function validateAndNormalizeMediaRef(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "mediaRef must be a non-empty string" };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "mediaRef is not valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "mediaRef JSON must be an object" };
    }
    const obj = parsed as Record<string, unknown>;
    const kind = obj.kind === "image" || obj.kind === "video" || obj.kind === "audio" || obj.kind === "file"
      ? obj.kind
      : "file";
    const pathValue = typeof obj.path === "string" ? obj.path.trim() : "";
    const nameValue = typeof obj.name === "string" && obj.name.trim()
      ? obj.name.trim()
      : (pathValue.split(/[\\/]/).pop() || "attachment");
    let safePreviewUrl: string | undefined;
    if (typeof obj.previewUrl === "string") {
      const p = obj.previewUrl.trim();
      // Strip data: and blob: URIs from stored mediaRef (thumbnails live in mediaThumb).
      if (p.startsWith("/api/") || /^https?:\/\//i.test(p)) {
        safePreviewUrl = p;
      }
    }
    if (!pathValue && !safePreviewUrl) {
      return { ok: false, error: "mediaRef must include path or previewUrl" };
    }
    const normalized: Record<string, unknown> = {
      kind,
      path: pathValue,
      name: nameValue,
      ...(typeof obj.mimeType === "string" && obj.mimeType.trim() ? { mimeType: obj.mimeType.trim() } : {}),
      ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
      ...(typeof obj.messageId === "string" && obj.messageId.trim() ? { messageId: obj.messageId.trim() } : {}),
      ...(typeof obj.threadId === "string" && obj.threadId.trim() ? { threadId: obj.threadId.trim() } : {}),
    };
    const serialized = JSON.stringify(normalized);
    if (serialized.length > BOOKMARK_MAX_MEDIA_REF) {
      return { ok: false, error: `mediaRef exceeds ${BOOKMARK_MAX_MEDIA_REF} characters` };
    }
    return { ok: true, value: serialized };
  }
  if (trimmed.length > BOOKMARK_MAX_MEDIA_REF) {
    return { ok: false, error: `mediaRef exceeds ${BOOKMARK_MAX_MEDIA_REF} characters` };
  }
  return { ok: true, value: trimmed };
}

export function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([[\]\\])/g, "\\$1").replace(/[\r\n]+/g, " ");
}

export function escapeMarkdownLinkDest(url: string): string {
  return `<${url.replace(/[<>\r\n]/g, "")}>`;
}

export function formatBookmarkForComposer(
  bookmark: BookmarkRecord,
  options?: { sourceLabel?: string; notePrefix?: string },
): string {
  const parts: string[] = [];
  const header = options?.sourceLabel ? `[${options.sourceLabel}]` : "";
  if (bookmark.targetKind === "link" && bookmark.linkUrl) {
    const safeUrl = sanitizeSafeLinkUrl(bookmark.linkUrl);
    const label = escapeMarkdownLinkLabel((bookmark.linkTitle || bookmark.linkUrl).trim());
    parts.push(
      safeUrl
        ? `> ${header ? `${header} ` : ""}[${label}](${escapeMarkdownLinkDest(safeUrl)})`
        : `> ${header ? `${header} ` : ""}${label}`,
    );
  } else if (bookmark.targetKind === "media") {
    const media = parseBookmarkMediaRef(bookmark.mediaRef);
    const label = media?.name || bookmark.quoteExact || "Attachment";
    const loc = media?.path ? ` (${media.path})` : "";
    parts.push(`> ${header ? `${header} ` : ""}${label}${loc}`);
  } else {
    const text = (bookmark.quoteExact ?? "").trim();
    if (text) {
      const quoted = text.split("\n").map((line) => `> ${line}`).join("\n");
      parts.push(header ? `> ${header}\n${quoted}` : quoted);
    }
  }
  const note = bookmark.note.trim();
  if (note) {
    const prefix = options?.notePrefix ?? "Note:";
    parts.push(`${prefix} ${note}`);
  }
  return parts.join("\n");
}
