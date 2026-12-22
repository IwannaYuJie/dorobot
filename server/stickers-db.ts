import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  filenameToStickerKeywords,
  STICKER_EMOTION_KEYS,
  type StickerMeta,
  type StickerPack,
  type StickerRecord,
} from "../shared/stickers.ts";

import { inspectStickerMedia } from "./sticker-media.ts";
export { MAX_STICKER_BYTES } from "./sticker-media.ts";
export const MAX_STICKER_NAME = 80;
export const MAX_STICKER_DESC = 240;
export const MAX_STICKER_KEYWORDS = 240;

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export function assertSafeStickerSegment(value: string, label = "id"): string {
  const trimmed = value.trim();
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid sticker ${label}`);
  }
  return trimmed;
}

export function stickersRootDir(dataDir: string): string {
  return join(dataDir, "stickers");
}

export function stickerPackDir(dataDir: string, packId: string): string {
  return join(stickersRootDir(dataDir), assertSafeStickerSegment(packId, "packId"));
}

export function stickerFilePath(dataDir: string, packId: string, stickerId: string, ext: string): string {
  const safePack = assertSafeStickerSegment(packId, "packId");
  const safeId = assertSafeStickerSegment(stickerId, "stickerId");
  const cleanExt = ext.replace(/^\./, "").toLowerCase();
  if (!["png", "jpg", "gif", "webp"].includes(cleanExt)) {
    throw new Error(`Unsupported sticker extension: ${ext}`);
  }
  return join(stickersRootDir(dataDir), safePack, `${safeId}.${cleanExt}`);
}

export function detectStickerImageFormat(buffer: Buffer) {
  try {
    const { ext, mime } = inspectStickerMedia(buffer);
    return { ext, mime };
  } catch {
    return null;
  }
}

const STICKER_COLUMNS = {
  width: "INTEGER", height: "INTEGER", animated: "INTEGER NOT NULL DEFAULT 0",
  thumb_ext: "TEXT", meta_json: "TEXT NOT NULL DEFAULT '{}'", embedding: "BLOB", embed_model: "TEXT",
  use_count: "INTEGER NOT NULL DEFAULT 0", last_used_at: "INTEGER",
  favorite: "INTEGER NOT NULL DEFAULT 0", archived_at: "INTEGER",
};

const ensuredStickersDbs = new WeakSet<DatabaseSync>();

export function ensureStickersTable(db: DatabaseSync): void {
  if (ensuredStickersDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS sticker_packs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      builtin INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY,
      pack_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT NOT NULL,
      ext TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stickers_pack_idx ON stickers(pack_id);
    CREATE INDEX IF NOT EXISTS stickers_sha_idx ON stickers(sha256);
  `);
  const columns = new Set(db.prepare("PRAGMA table_info(stickers)").all().map((row) => row.name));
  for (const [name, definition] of Object.entries(STICKER_COLUMNS)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE stickers ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS sticker_seen (
      sha256 TEXT PRIMARY KEY, meta_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sticker_thread_state (
      thread_id TEXT PRIMARY KEY, muted_until INTEGER, recent_json TEXT NOT NULL DEFAULT '[]',
      last_bot_sticker_at INTEGER, bot_turns_since_sticker INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
  `);
  ensuredStickersDbs.add(db);
}

interface RawPackRow {
  id: string;
  name: string;
  description: string;
  builtin: number;
  sticker_count: number;
  created_at: number;
  updated_at: number;
}

interface RawStickerRow {
  id: string;
  pack_id: string;
  filename: string;
  mime: string;
  ext: string;
  bytes: number;
  sha256: string;
  keywords: string;
  created_at: number;
  updated_at: number;
  width: number | null;
  height: number | null;
  animated: number;
  meta_json: string;
  use_count: number;
  last_used_at: number | null;
  favorite: number;
  archived_at: number | null;
}

function mapPackRow(row: RawPackRow): StickerPack {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    builtin: Boolean(row.builtin),
    stickerCount: Number(row.sticker_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function stickerPublicUrl(packId: string, stickerId: string, ext: string): string {
  return `/api/stickers/files/${encodeURIComponent(packId)}/${encodeURIComponent(`${stickerId}.${ext}`)}`;
}

function mapStickerRow(row: RawStickerRow): StickerRecord {
  return {
    id: row.id,
    packId: row.pack_id,
    filename: row.filename,
    mime: row.mime,
    ext: row.ext,
    bytes: Number(row.bytes),
    sha256: row.sha256,
    keywords: row.keywords ?? "",
    url: stickerPublicUrl(row.pack_id, row.id, row.ext),
    thumbUrl: stickerPublicUrl(row.pack_id, row.id, row.ext).replace("/files/", "/thumbs/"),
    width: row.width ?? undefined,
    height: row.height ?? undefined,
    animated: Boolean(row.animated),
    meta: parseMeta(row.meta_json),
    useCount: row.use_count,
    lastUsedAt: row.last_used_at,
    favorite: Boolean(row.favorite),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listStickerPacks(db: DatabaseSync): StickerPack[] {
  ensureStickersTable(db);
  const rows = db.prepare(`
    SELECT p.id, p.name, p.description, p.builtin, p.created_at, p.updated_at,
      COUNT(s.id) AS sticker_count
    FROM sticker_packs p
    LEFT JOIN stickers s ON s.pack_id = p.id AND s.archived_at IS NULL
    GROUP BY p.id
    ORDER BY p.builtin DESC, p.created_at ASC
  `).all() as unknown as RawPackRow[];
  return rows.map(mapPackRow);
}

export function getStickerPack(db: DatabaseSync, id: string): StickerPack | null {
  ensureStickersTable(db);
  const row = db.prepare(`
    SELECT p.id, p.name, p.description, p.builtin, p.created_at, p.updated_at,
      COUNT(s.id) AS sticker_count
    FROM sticker_packs p
    LEFT JOIN stickers s ON s.pack_id = p.id AND s.archived_at IS NULL
    WHERE p.id = ?
    GROUP BY p.id
  `).get(id) as unknown as RawPackRow | undefined;
  return row ? mapPackRow(row) : null;
}

export function createStickerPack(
  db: DatabaseSync,
  input: { id?: string; name: string; description?: string; builtin?: boolean },
): StickerPack {
  ensureStickersTable(db);
  const now = Date.now();
  const id = input.id ? assertSafeStickerSegment(input.id, "packId") : `pack_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const existing = getStickerPack(db, id);
  if (existing) return existing;
  const name = input.name.trim().slice(0, MAX_STICKER_NAME) || "Sticker Pack";
  const description = (input.description ?? "").trim().slice(0, MAX_STICKER_DESC);
  db.prepare(`
    INSERT INTO sticker_packs (id, name, description, builtin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name, description, input.builtin ? 1 : 0, now, now);
  return getStickerPack(db, id)!;
}

export function updateStickerPack(
  db: DatabaseSync,
  id: string,
  patch: { name?: string; description?: string },
): StickerPack | null {
  ensureStickersTable(db);
  const existing = getStickerPack(db, id);
  if (!existing) return null;
  const now = Date.now();
  const name = patch.name !== undefined ? patch.name.trim().slice(0, MAX_STICKER_NAME) || existing.name : existing.name;
  const description = patch.description !== undefined ? patch.description.trim().slice(0, MAX_STICKER_DESC) : existing.description;
  db.prepare(`
    UPDATE sticker_packs SET name = ?, description = ?, updated_at = ? WHERE id = ?
  `).run(name, description, now, id);
  return getStickerPack(db, id);
}

export function deleteStickerPack(db: DatabaseSync, _dataDir: string, id: string): boolean {
  ensureStickersTable(db);
  db.exec("SAVEPOINT delete_sticker_pack");
  try {
    db.prepare("UPDATE stickers SET archived_at = ?, updated_at = ? WHERE pack_id = ? AND archived_at IS NULL")
      .run(Date.now(), Date.now(), id);
    const result = db.prepare("DELETE FROM sticker_packs WHERE id = ?").run(id);
    db.exec("RELEASE delete_sticker_pack");
    return Number(result.changes) > 0;
  } catch (error) {
    db.exec("ROLLBACK TO delete_sticker_pack; RELEASE delete_sticker_pack");
    throw error;
  }
}

export function listStickers(db: DatabaseSync, options: {
  packId?: string; packIds?: readonly string[]; includeArchived?: boolean;
} = {}): StickerRecord[] {
  ensureStickersTable(db);
  const packIds = options.packId ? [options.packId] : options.packIds;
  if (packIds?.length === 0) return [];
  const filters = options.includeArchived ? [] : ["archived_at IS NULL"];
  if (packIds) filters.push(`pack_id IN (${packIds.map(() => "?").join(",")})`);
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM stickers ${where} ORDER BY created_at, rowid`)
    .all(...(packIds ?? [])) as unknown as RawStickerRow[];
  return rows.map(mapStickerRow);
}

export function getSticker(db: DatabaseSync, id: string): StickerRecord | null {
  ensureStickersTable(db);
  const row = db.prepare(`
    SELECT *
    FROM stickers WHERE id = ?
  `).get(id) as unknown as RawStickerRow | undefined;
  return row ? mapStickerRow(row) : null;
}

export function createStickerFromBuffer(
  db: DatabaseSync,
  dataDir: string,
  input: {
    id?: string;
    packId: string;
    filename: string;
    buffer: Buffer;
    keywords?: string;
    meta?: StickerMeta;
  },
): { sticker: StickerRecord; duplicate: boolean } {
  ensureStickersTable(db);
  const packId = assertSafeStickerSegment(input.packId, "packId");
  const pack = getStickerPack(db, packId);
  if (!pack) {
    throw new Error(`Sticker pack "${packId}" not found`);
  }
  const format = inspectStickerMedia(input.buffer);
  const sha256 = createHash("sha256").update(input.buffer).digest("hex");
  const now = Date.now();
  const id = input.id
    ? assertSafeStickerSegment(input.id, "stickerId")
    : `stk_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const byId = input.id ? getSticker(db, id) : null;
  if (byId && byId.packId !== packId) throw new Error("Sticker ID already belongs to another pack");
  const duplicate = byId ?? mapOptionalSticker(db.prepare(
    "SELECT * FROM stickers WHERE pack_id = ? AND sha256 = ? ORDER BY archived_at IS NULL DESC LIMIT 1",
  ).get(packId, sha256));
  if (duplicate) {
    if (duplicate.sha256 === sha256) {
      const file = stickerFilePath(dataDir, packId, duplicate.id, format.ext);
      mkdirSync(stickerPackDir(dataDir, packId), { recursive: true });
      if (!existsSync(file)) writeFileSync(file, input.buffer);
      if (format.thumbnail) writeFileSync(stickerThumbPath(file), format.thumbnail);
      db.prepare("UPDATE stickers SET width = ?, height = ?, animated = ?, thumb_ext = ? WHERE id = ?")
        .run(format.width, format.height, Number(format.animated), format.thumbnail ? format.ext : null, duplicate.id);
    }
    if (!byId && duplicate.archivedAt != null) {
      db.prepare("UPDATE stickers SET archived_at = NULL, updated_at = ? WHERE id = ?").run(now, duplicate.id);
    }
    return { sticker: getSticker(db, duplicate.id)!, duplicate: true };
  }

  const cleanFilename = (input.filename.split(/[\\/]/).pop() || `${id}.${format.ext}`).slice(0, 140);
  const keywords = (input.keywords?.trim() || filenameToStickerKeywords(cleanFilename)).slice(0, MAX_STICKER_KEYWORDS);
  const dir = stickerPackDir(dataDir, packId);
  mkdirSync(dir, { recursive: true });
  const targetPath = stickerFilePath(dataDir, packId, id, format.ext);
  const meta = { ...input.meta, v: 1, animated: format.animated } satisfies StickerMeta;
  db.exec("SAVEPOINT insert_sticker");
  try {
    writeFileSync(targetPath, input.buffer, { flag: "wx" });
    if (format.thumbnail) writeFileSync(stickerThumbPath(targetPath), format.thumbnail);
    db.prepare(`
      INSERT INTO stickers (id, pack_id, filename, mime, ext, bytes, sha256, keywords, created_at, updated_at,
        width, height, animated, thumb_ext, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, packId, cleanFilename, format.mime, format.ext, input.buffer.length, sha256, keywords, now, now,
      format.width, format.height, Number(format.animated), format.thumbnail ? format.ext : null, JSON.stringify(normalizeStickerMeta(meta)));
    db.prepare("UPDATE sticker_packs SET updated_at = ? WHERE id = ?").run(now, packId);
    db.exec("RELEASE insert_sticker");
  } catch (error) {
    db.exec("ROLLBACK TO insert_sticker; RELEASE insert_sticker");
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      rmSync(targetPath, { force: true });
      rmSync(stickerThumbPath(targetPath), { force: true });
    }
    throw error;
  }

  return { sticker: getSticker(db, id)!, duplicate: false };
}

function mapOptionalSticker(row: unknown): StickerRecord | null {
  return row ? mapStickerRow(row as RawStickerRow) : null;
}

export function stickerBySha256(db: DatabaseSync, sha256: string): StickerRecord | null {
  ensureStickersTable(db);
  return mapOptionalSticker(db.prepare(
    "SELECT * FROM stickers WHERE sha256 = ? ORDER BY archived_at IS NULL DESC, updated_at DESC LIMIT 1",
  ).get(sha256));
}

function parseMeta(json: string): StickerMeta | undefined {
  try {
    const value = JSON.parse(json);
    return value?.v === 1 ? normalizeStickerMeta(value) : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeStickerMeta(value: unknown): StickerMeta {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const slug = STICKER_EMOTION_KEYS.find((key) => key === raw.slug);
  const source = (["preset", "upload", "zip", "url", "chat"] as const).find((key) => key === raw.source);
  const clean = (input: unknown) => typeof input === "string" ? input.trim().slice(0, 120) || undefined : undefined;
  const list = (input: unknown) => Array.isArray(input)
    ? input.slice(0, 12).map(clean).filter((item): item is string => item !== undefined)
    : undefined;
  return { v: 1, slug, source, label: clean(raw.label), caption: clean(raw.caption), persona: clean(raw.persona),
    phrases: list(raw.phrases), tones: list(raw.tones), animated: typeof raw.animated === "boolean" ? raw.animated : undefined };
}

export function updateStickerKeywords(db: DatabaseSync, id: string, keywords: string): StickerRecord | null {
  ensureStickersTable(db);
  db.prepare("UPDATE stickers SET keywords = ?, updated_at = ?, embedding = NULL, embed_model = NULL WHERE id = ?")
    .run(keywords.trim().slice(0, MAX_STICKER_KEYWORDS), Date.now(), id);
  return getSticker(db, id);
}

export function updateSticker(db: DatabaseSync, dataDir: string, id: string, patch: {
  keywords?: string; meta?: StickerMeta; favorite?: boolean; packId?: string;
}): StickerRecord | null {
  const current = getSticker(db, id);
  if (!current) return null;
  const packId = patch.packId ?? current.packId;
  const meta = patch.meta ? normalizeStickerMeta({
    ...current.meta, ...Object.fromEntries(Object.entries(patch.meta).filter(([, value]) => value !== undefined)),
    animated: current.animated,
  }) : current.meta;
  const changedSearch = patch.keywords !== undefined || patch.meta !== undefined;
  if (packId !== current.packId) {
    if (!getStickerPack(db, packId)) throw new Error("Target sticker pack not found");
    if (db.prepare("SELECT 1 FROM stickers WHERE pack_id = ? AND sha256 = ? AND archived_at IS NULL").get(packId, current.sha256)) {
      throw new Error("Target sticker pack already contains this image");
    }
    const source = stickerFilePath(dataDir, current.packId, id, current.ext);
    const dest = stickerFilePath(dataDir, packId, id, current.ext);
    mkdirSync(stickerPackDir(dataDir, packId), { recursive: true });
    copyFileSync(source, dest);
    if (existsSync(stickerThumbPath(source))) copyFileSync(stickerThumbPath(source), stickerThumbPath(dest));
    // Retain prior URLs, which may be embedded directly in old chat messages.
  }
  db.prepare(`
    UPDATE stickers SET pack_id = ?, keywords = ?, meta_json = ?, favorite = ?, updated_at = ?,
      embedding = CASE WHEN ? THEN NULL ELSE embedding END,
      embed_model = CASE WHEN ? THEN NULL ELSE embed_model END
    WHERE id = ?
  `).run(packId, patch.keywords?.trim().slice(0, MAX_STICKER_KEYWORDS) ?? current.keywords,
    JSON.stringify(meta ? normalizeStickerMeta(meta) : {}), Number(patch.favorite ?? current.favorite), Date.now(),
    Number(changedSearch), Number(changedSearch), id);
  return getSticker(db, id);
}

export function deleteSticker(db: DatabaseSync, _dataDir: string, id: string): boolean {
  ensureStickersTable(db);
  const now = Date.now();
  return Number(db.prepare("UPDATE stickers SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL")
    .run(now, now, id).changes) > 0;
}

export function setStickerFavorite(db: DatabaseSync, id: string, favorite?: boolean): StickerRecord | null {
  ensureStickersTable(db);
  db.prepare("UPDATE stickers SET favorite = coalesce(?, NOT favorite), updated_at = ? WHERE id = ?")
    .run(favorite === undefined ? null : Number(favorite), Date.now(), id);
  return getSticker(db, id);
}

export function recordStickerUsage(db: DatabaseSync, ids: Iterable<string>, now = Date.now()): void {
  ensureStickersTable(db);
  const update = db.prepare("UPDATE stickers SET use_count = use_count + 1, last_used_at = ? WHERE id = ?");
  for (const id of new Set(ids)) update.run(now, id);
}

export function rememberStickerSha256(db: DatabaseSync, sha256: string, meta: StickerMeta): void {
  ensureStickersTable(db);
  db.prepare(`INSERT INTO sticker_seen VALUES (?, ?, ?)
    ON CONFLICT(sha256) DO UPDATE SET meta_json = excluded.meta_json`)
    .run(sha256, JSON.stringify(normalizeStickerMeta(meta)), Date.now());
}

export function getSeenSticker(db: DatabaseSync, sha256: string): StickerMeta | undefined {
  ensureStickersTable(db);
  const row = db.prepare("SELECT meta_json FROM sticker_seen WHERE sha256 = ?").get(sha256);
  return typeof row?.meta_json === "string" ? parseMeta(row.meta_json) : undefined;
}

export interface StickerThreadState {
  mutedUntil: number | null;
  recent: Array<string | null>;
  lastBotStickerAt: number | null;
  botTurnsSinceSticker: number;
}

export function getStickerThreadState(db: DatabaseSync, threadId: string): StickerThreadState {
  ensureStickersTable(db);
  const row = db.prepare("SELECT * FROM sticker_thread_state WHERE thread_id = ?").get(threadId);
  return { mutedUntil: Number(row?.muted_until) || null, recent: JSON.parse(String(row?.recent_json ?? "[]")),
    lastBotStickerAt: Number(row?.last_bot_sticker_at) || null, botTurnsSinceSticker: Number(row?.bot_turns_since_sticker ?? 0) };
}

export function setStickerThreadState(db: DatabaseSync, threadId: string, state: StickerThreadState): void {
  ensureStickersTable(db);
  db.prepare(`INSERT INTO sticker_thread_state VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET muted_until = excluded.muted_until, recent_json = excluded.recent_json,
      last_bot_sticker_at = excluded.last_bot_sticker_at, bot_turns_since_sticker = excluded.bot_turns_since_sticker,
      updated_at = excluded.updated_at`)
    .run(threadId, state.mutedUntil, JSON.stringify(state.recent.slice(-8)), state.lastBotStickerAt,
      state.botTurnsSinceSticker, Date.now());
}

export function listEmbeddedStickerIds(db: DatabaseSync, model: string): Set<string> {
  ensureStickersTable(db);
  const rows = db.prepare(
    "SELECT id FROM stickers WHERE embed_model = ? AND embedding IS NOT NULL",
  ).all(model) as Array<{ id: unknown }>;
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row.id === "string") ids.add(row.id);
  }
  return ids;
}

export function getStickerEmbeddings(db: DatabaseSync, model: string, ids: readonly string[]): Map<string, Float32Array> {
  ensureStickersTable(db);
  const vectors = new Map<string, Float32Array>();
  if (ids.length === 0) return vectors;
  const uniqueIds = [...new Set(ids)];
  const rows = db.prepare(
    "SELECT id, embedding FROM stickers WHERE embed_model = ? AND embedding IS NOT NULL AND id IN (SELECT value FROM json_each(?))",
  ).all(model, JSON.stringify(uniqueIds)) as Array<{ id: unknown; embedding: unknown }>;
  for (const row of rows) {
    if (typeof row.id === "string" && row.embedding instanceof Uint8Array && row.embedding.byteLength % 4 === 0) {
      vectors.set(row.id, new Float32Array(Uint8Array.from(row.embedding).buffer));
    }
  }
  return vectors;
}

export function saveStickerEmbedding(db: DatabaseSync, sticker: StickerRecord, model: string, vector: Float32Array): void {
  ensureStickersTable(db);
  db.prepare(`UPDATE stickers SET embed_model = ?, embedding = ?
    WHERE id = ? AND keywords = ? AND meta_json = ? AND archived_at IS NULL`)
    .run(model, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), sticker.id, sticker.keywords,
      JSON.stringify(sticker.meta ?? {}));
}

function stickerThumbPath(file: string): string {
  return file.replace(/(\.[^.]+)$/, ".thumb$1");
}

export function readStickerBuffer(dataDir: string, packId: string, filenamePart: string, thumbnail = false): { buffer: Buffer; mime: string } | null {
  const safePack = assertSafeStickerSegment(packId, "packId");
  const match = filenamePart.match(/^([a-zA-Z0-9_-]{1,80})\.(png|jpg|gif|webp)$/i);
  if (!match) return null;
  const ext = match[2]!.toLowerCase();
  const target = stickerFilePath(dataDir, safePack, match[1]!, ext);
  if (!existsSync(target)) return null;
  const mime = ext === "png" ? "image/png" : ext === "jpg" ? "image/jpeg" : ext === "gif" ? "image/gif" : "image/webp";
  const thumb = stickerThumbPath(target);
  return { buffer: readFileSync(thumbnail && existsSync(thumb) ? thumb : target), mime };
}
