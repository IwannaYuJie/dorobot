import { z } from "zod";

export const MASCOT_FACE_COLORS = ["white", "black"] as const;
export const mascotFaceColorSchema = z.enum(MASCOT_FACE_COLORS);
export type MascotFaceColor = z.infer<typeof mascotFaceColorSchema>;

export function mascotFaceInk(value: unknown): string | undefined {
  const color = mascotFaceColorSchema.safeParse(value).data;
  return color === "white" ? "#ffffff" : color === "black" ? "#000000" : undefined;
}

/**
 * `mascot` draws the animated mascot body, filled with the bot's colour
 * gradient. `circle`, `rounded`, and `square` crop the bot's own image
 * instead, shown as it is, with no mascot at all.
 */
export const BOT_AVATAR_CROPS = ["mascot", "circle", "rounded", "square"] as const;
export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);
export type BotAvatarCrop = z.infer<typeof botAvatarCropSchema>;

/** CSS radius for a profile crop. Mascot is drawn, not photo-cropped, so it is not clipped. */
export function avatarCropRadius(crop: BotAvatarCrop): string {
  if (crop === "circle") return "50%";
  if (crop === "rounded") return "22%";
  return "0";
}

/** 1 shows the picture with object-fit cover. Larger values zoom in. */
export const AVATAR_ZOOM_MIN = 1;
export const AVATAR_ZOOM_MAX = 3;
/** The point of the picture kept in the middle of the crop, from 0 to 1. */
export const AVATAR_FOCUS_CENTER = 0.5;

export function clampAvatarZoom(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_ZOOM_MIN;
  const clamped = Math.min(AVATAR_ZOOM_MAX, Math.max(AVATAR_ZOOM_MIN, parsed));
  return Math.round(clamped * 100) / 100;
}

export function clampAvatarFocus(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_FOCUS_CENTER;
  const clamped = Math.min(1, Math.max(0, parsed));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Custom avatars are deliberately limited to this app's attachment server.
 * Besides making persisted profiles portable across desktop/browser clients,
 * this prevents a bot profile from becoming an external tracking pixel or a
 * script-capable SVG.
 */
export const botAvatarUrlSchema = z
  .string()
  .regex(
    /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/,
    "must be a stored PNG, JPEG, GIF, or WebP attachment",
  );

export const BOT_STATUS_AVATAR_KEYS = [
  "idle",
  "working",
  "busy",
  "handoff",
  "bored",
  "afk",
  "alerting",
] as const;

export const botStatusAvatarKeySchema = z.enum(BOT_STATUS_AVATAR_KEYS);
export type BotStatusAvatarKey = z.infer<typeof botStatusAvatarKeySchema>;
export type BotStatusAvatars = Partial<Record<BotStatusAvatarKey, string>>;
export type BotStatusAvatarsPatch = Partial<Record<BotStatusAvatarKey, string | null>> | null;

const BOT_STATUS_AVATAR_KEY_SET: ReadonlySet<string> = new Set(BOT_STATUS_AVATAR_KEYS);

export function isBotStatusAvatarKey(value: unknown): value is BotStatusAvatarKey {
  return typeof value === "string" && BOT_STATUS_AVATAR_KEY_SET.has(value);
}

const botStatusAvatarEntryPatchSchema = z.union([botAvatarUrlSchema, z.literal(""), z.null()], {
  error: "statusAvatars entries must be stored PNG, JPEG, GIF, or WebP attachments",
});

export const botStatusAvatarsSchema = z
  .object({
    idle: botAvatarUrlSchema.optional(),
    working: botAvatarUrlSchema.optional(),
    busy: botAvatarUrlSchema.optional(),
    handoff: botAvatarUrlSchema.optional(),
    bored: botAvatarUrlSchema.optional(),
    afk: botAvatarUrlSchema.optional(),
    alerting: botAvatarUrlSchema.optional(),
  })
  .strict();

export const botStatusAvatarsPatchSchema = z.union([
  z.null(),
  z
    .object({
      idle: botStatusAvatarEntryPatchSchema.optional(),
      working: botStatusAvatarEntryPatchSchema.optional(),
      busy: botStatusAvatarEntryPatchSchema.optional(),
      handoff: botStatusAvatarEntryPatchSchema.optional(),
      bored: botStatusAvatarEntryPatchSchema.optional(),
      afk: botStatusAvatarEntryPatchSchema.optional(),
      alerting: botStatusAvatarEntryPatchSchema.optional(),
    })
    .strict(),
]);

export function sanitizeBotStatusAvatars(value: unknown): BotStatusAvatars | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: BotStatusAvatars = {};
  let count = 0;
  for (const key of BOT_STATUS_AVATAR_KEYS) {
    const raw = (value as Record<string, unknown>)[key];
    const parsed = botAvatarUrlSchema.safeParse(raw);
    if (parsed.success) {
      out[key] = parsed.data;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

export function mergeBotStatusAvatars(
  existing: BotStatusAvatars | null | undefined,
  patch: BotStatusAvatarsPatch | undefined,
): BotStatusAvatars | undefined {
  if (patch === undefined) return sanitizeBotStatusAvatars(existing);
  if (patch === null) return undefined;
  const next: BotStatusAvatars = { ...sanitizeBotStatusAvatars(existing) };
  for (const key of BOT_STATUS_AVATAR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null || value === "") {
      delete next[key];
      continue;
    }
    const parsed = botAvatarUrlSchema.safeParse(value);
    if (parsed.success) next[key] = parsed.data;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function botAvatarUrls(bot: { avatarUrl?: string | null; statusAvatars?: BotStatusAvatars | null }): string[] {
  const urls = new Set<string>();
  const primary = botAvatarUrlSchema.safeParse(bot.avatarUrl);
  if (primary.success) urls.add(primary.data);
  const status = sanitizeBotStatusAvatars(bot.statusAvatars);
  if (status) {
    for (const key of BOT_STATUS_AVATAR_KEYS) {
      const url = status[key];
      if (url) urls.add(url);
    }
  }
  return [...urls];
}

export function botAvatarUrlFromStoredPath(path: string): string | null {
  const name = path.replaceAll("\\", "/").split("/").pop();
  if (!name) return null;
  const url = `/api/attachments/${name}`;
  return botAvatarUrlSchema.safeParse(url).success ? url : null;
}

/** Runtime-safe defaults for untrusted persisted/SSE profile data. */
export interface BotAvatarProfileInput {
  avatarUrl?: unknown;
  statusAvatars?: unknown;
  avatarCrop?: unknown;
}

export interface BotAvatarProfile {
  avatarUrl?: string;
  statusAvatars?: BotStatusAvatars;
  avatarCrop: BotAvatarCrop;
}

export function botAvatarProfile(value: BotAvatarProfileInput): BotAvatarProfile {
  const profile: BotAvatarProfile = {
    avatarCrop: botAvatarCropSchema.safeParse(value.avatarCrop).data ?? "mascot",
  };
  const url = botAvatarUrlSchema.safeParse(value.avatarUrl);
  if (url.success) profile.avatarUrl = url.data;
  const statusAvatars = sanitizeBotStatusAvatars(value.statusAvatars);
  if (statusAvatars) profile.statusAvatars = statusAvatars;
  return profile;
}
