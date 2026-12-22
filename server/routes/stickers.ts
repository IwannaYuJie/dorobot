import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { AppConfig } from "../config.ts";
import { importPresetStickerPack } from "../preset-stickers.ts";
import { filenameToStickerKeywords } from "../../shared/stickers.ts";
import {
  autoTagStickersBatch,
  fetchSafeImageBuffer,
  importStickersFromZipBuffer,
  runWithConcurrency,
} from "../sticker-import.ts";
import {
  createStickerFromBuffer,
  createStickerPack,
  deleteSticker,
  deleteStickerPack,
  getSticker,
  getStickerPack,
  listStickerPacks,
  listStickers,
  readStickerBuffer,
  stickerFilePath,
  MAX_STICKER_BYTES,
  normalizeStickerMeta,
  recordStickerUsage,
  rememberStickerSha256,
  setStickerFavorite,
  updateSticker,
  updateStickerPack,
} from "../stickers-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { queueStickerEmbeddingIndex } from "../sticker-search.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface StickerRouteDeps {
  dataDir: string;
  attachmentsDir: string;
  config: () => AppConfig;
  db: () => DatabaseSync;
  refusal?: (auth: RequestAuth) => string | null;
  broadcast: (event: Record<string, unknown>) => void;
}

function parseBase64Payload(raw: string): Buffer {
  const comma = raw.indexOf(",");
  const payload = raw.startsWith("data:") && comma >= 0 ? raw.slice(comma + 1) : raw;
  return Buffer.from(payload, "base64");
}

const MAX_STICKER_UPLOAD_BODY_BYTES = 32 * 1024 * 1024;
const MAX_STICKER_ZIP_BODY_BYTES = 64 * 1024 * 1024;
const CHAT_FAVORITES_PACK_ID = "chat_favorites";

async function readJsonBodySafe(
  req: Parameters<RouteHandler>[0]["req"],
  readBody: Parameters<RouteHandler>[0]["readBody"],
  limit?: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  try {
    const raw = limit !== undefined ? await readBody(req, limit) : await readBody(req);
    const parsed = typeof raw === "string" ? (raw ? JSON.parse(raw) : {}) : (raw ?? {});
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Invalid JSON body" };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch (error) {
    const err = error as { status?: unknown; message?: unknown };
    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 400;
    const message = error instanceof Error ? error.message : "Invalid request body";
    return { ok: false, status, error: message };
  }
}

function resolveChatAttachmentFile(
  attachmentsDir: string,
  ref: string,
): { filePath: string; filename: string } | null {
  const cleanRef = ref.split("?")[0] ?? "";
  if (!cleanRef.startsWith("/api/attachments/")) {
    return null;
  }
  let candidate = "";
  try {
    candidate = decodeURIComponent(cleanRef.slice("/api/attachments/".length));
  } catch {
    return null;
  }
  if (!candidate || candidate.includes("..") || candidate.includes("/") || candidate.includes("\\")) {
    return null;
  }
  const absRoot = resolve(attachmentsDir);
  const absFile = resolve(join(absRoot, candidate));
  if (!absFile.startsWith(`${absRoot}/`) || !existsSync(absFile)) {
    return null;
  }
  const stat = lstatSync(absFile);
  if (!stat.isFile() || stat.size > MAX_STICKER_BYTES) return null;
  return { filePath: absFile, filename: candidate };
}

export function createStickerRoutes(deps: StickerRouteDeps): RouteHandler {
  const { dataDir, attachmentsDir, config, db, broadcast } = deps;

  function changed() {
    queueStickerEmbeddingIndex(db());
    broadcast({ kind: "stickers.updated", at: Date.now() });
  }

  return async ({ req, res, method, path, auth, json, readBody }) => {
    if ((path === "/api/stickers" || path.startsWith("/api/stickers/")) && ["POST", "PATCH", "DELETE"].includes(method)) {
      const error = !auth.scopes.includes("admin") ? "Admin permission required." : deps.refusal?.(auth);
      if (error) return json(res, 403, { error, code: "forbidden" });
    }
    // 1. Static sticker image serving: GET /api/stickers/files/:packId/:filename
    let m = path.match(/^\/api\/stickers\/(files|thumbs)\/([\w-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (m && method === "GET") {
      try {
        const hit = readStickerBuffer(dataDir, m[2]!, m[3]!, m[1] === "thumbs");
        if (!hit) return json(res, 404, { error: "Sticker file not found" });
        res.writeHead(200, {
          "content-type": hit.mime,
          "content-length": hit.buffer.length,
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        });
        res.end(hit.buffer);
        return;
      } catch {
        return json(res, 400, { error: "Invalid sticker path" });
      }
    }

    // 2. List all packs + stickers: GET /api/stickers
    if (path === "/api/stickers" && method === "GET") {
      const database = db();
      const packs = listStickerPacks(database);
      const stickers = listStickers(database, { includeArchived: true });
      return json(res, 200, {
        ok: true,
        enabled: config().stickersEnabled !== false,
        packs,
        stickers,
      });
    }

    // 3. Create pack: POST /api/stickers/packs
    if (path === "/api/stickers/packs" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json(res, 400, { error: "name is required" });
      try {
        const pack = createStickerPack(db(), {
          id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined,
          name,
          description: typeof body.description === "string" ? body.description : "",
        });
        changed();
        return json(res, 200, { ok: true, pack });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 4. Update or Delete pack: PATCH / DELETE /api/stickers/packs/:packId
    m = path.match(/^\/api\/stickers\/packs\/([\w-]+)$/);
    if (m && (method === "PATCH" || method === "DELETE")) {
      const packId = m[1]!;
      if (method === "DELETE") {
        const ok = deleteStickerPack(db(), dataDir, packId);
        if (!ok) return json(res, 404, { error: "Sticker pack not found" });
        changed();
        return json(res, 200, { ok: true, id: packId });
      }
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const pack = updateStickerPack(db(), packId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
      });
      if (!pack) return json(res, 404, { error: "Sticker pack not found" });
      changed();
      return json(res, 200, { ok: true, pack });
    }

    // 5. Upload one or multiple base64 stickers: POST /api/stickers/upload
    if (path === "/api/stickers/upload" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody, MAX_STICKER_UPLOAD_BODY_BYTES);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const packId = typeof body.packId === "string" ? body.packId.trim() : "";
      const database = db();
      if (!packId || !getStickerPack(database, packId)) {
        return json(res, 404, { error: "Target sticker pack not found" });
      }
      const files = Array.isArray(body.files) ? body.files : [body];
      const imported: unknown[] = [];
      const errors: string[] = [];
      let duplicates = 0;

      for (const item of files) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        const filename = typeof entry.filename === "string" ? entry.filename : "sticker.png";
        const dataStr = typeof entry.dataBase64 === "string"
          ? entry.dataBase64
          : typeof entry.data === "string"
            ? entry.data
            : "";
        if (!dataStr) {
          errors.push(`${filename}: missing image data`);
          continue;
        }
        try {
          const buf = parseBase64Payload(dataStr);
          const result = createStickerFromBuffer(database, dataDir, {
            packId,
            filename,
            buffer: buf,
            keywords: typeof entry.keywords === "string" ? entry.keywords : undefined,
            meta: { ...normalizeStickerMeta(entry.meta), source: "upload" },
          });
          if (result.duplicate) duplicates += 1;
          else imported.push(result.sticker);
        } catch (error) {
          errors.push(`${filename}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      changed();
      return json(res, 200, { ok: true, imported, duplicates, errors });
    }

    // 6. Import ZIP archive: POST /api/stickers/import-zip
    if (path === "/api/stickers/import-zip" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody, MAX_STICKER_ZIP_BODY_BYTES);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const packId = typeof body.packId === "string" ? body.packId.trim() : "";
      const database = db();
      if (!packId || !getStickerPack(database, packId)) {
        return json(res, 404, { error: "Target sticker pack not found" });
      }
      const dataStr = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
      if (!dataStr) return json(res, 400, { error: "dataBase64 is required" });
      try {
        const zipBuffer = parseBase64Payload(dataStr);
        const result = await importStickersFromZipBuffer(database, dataDir, packId, zipBuffer);
        changed();
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 7. Import from remote URLs (SSRF guarded): POST /api/stickers/import-urls
    if (path === "/api/stickers/import-urls" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const packId = typeof body.packId === "string" ? body.packId.trim() : "";
      const database = db();
      if (!packId || !getStickerPack(database, packId)) {
        return json(res, 404, { error: "Target sticker pack not found" });
      }
      const urls = Array.isArray(body.urls)
        ? body.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0).slice(0, 30)
        : [];
      if (urls.length === 0) return json(res, 400, { error: "urls array is required" });

      const imported: unknown[] = [];
      const errors: string[] = [];
      let duplicates = 0;

      await runWithConcurrency(urls, 4, async (rawUrl) => {
        try {
          const { buffer, filename } = await fetchSafeImageBuffer(rawUrl.trim());
          const result = createStickerFromBuffer(database, dataDir, {
            packId,
            filename,
            buffer,
            meta: { v: 1, source: "url" },
          });
          if (result.duplicate) duplicates += 1;
          else imported.push(result.sticker);
        } catch (error) {
          const msg = error instanceof Error ? error.message : "Failed to fetch image";
          errors.push(`${rawUrl}: ${msg}`);
        }
      });
      changed();
      return json(res, 200, { ok: true, imported, duplicates, errors });
    }

    // 8. Import built-in starter preset pack: POST /api/stickers/import-preset
    if (path === "/api/stickers/import-preset" && method === "POST") {
      const result = importPresetStickerPack(db(), dataDir);
      changed();
      return json(res, 200, { ok: true, ...result });
    }

    // 9. Steal from chat attachment/image into sticker pack: POST /api/stickers/from-chat
    if (path === "/api/stickers/from-chat" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const database = db();
      if (typeof body.stickerId === "string" && body.stickerId) {
        const sticker = setStickerFavorite(database, body.stickerId, true);
        if (!sticker) return json(res, 404, { error: "Sticker not found" });
        changed();
        return json(res, 200, { ok: true, sticker, duplicate: true });
      }
      const sourceUrl = typeof body.url === "string" ? body.url.trim() : "";
      if (!sourceUrl) return json(res, 400, { error: "url or stickerId is required" });
      let packId = typeof body.packId === "string" ? body.packId.trim() : "";
      if (!packId) {
        packId = getStickerPack(database, CHAT_FAVORITES_PACK_ID)?.id
          ?? createStickerPack(database, { id: CHAT_FAVORITES_PACK_ID, name: "Chat Favorites", description: "Collected from chat" }).id;
      } else if (!getStickerPack(database, packId)) {
        return json(res, 404, { error: "Target sticker pack not found" });
      }
      const nameHint = typeof body.filename === "string" ? body.filename.trim() : "";
      const keywords = typeof body.keywords === "string" ? body.keywords.trim() : undefined;

      try {
        let buffer: Buffer;
        let filename = nameHint || "chat_sticker.png";
        const localAttachment = resolveChatAttachmentFile(attachmentsDir, sourceUrl);
        if (localAttachment) {
          buffer = readFileSync(localAttachment.filePath);
          if (!nameHint) filename = localAttachment.filename;
        } else if (sourceUrl.startsWith("data:")) {
          buffer = parseBase64Payload(sourceUrl);
        } else if (sourceUrl.startsWith("http://") || sourceUrl.startsWith("https://")) {
          const fetched = await fetchSafeImageBuffer(sourceUrl);
          buffer = fetched.buffer;
          if (!nameHint) filename = fetched.filename;
        } else {
          return json(res, 400, { error: "Unsupported chat image reference" });
        }
        const created = createStickerFromBuffer(database, dataDir, {
          packId,
          filename,
          buffer,
          keywords,
          meta: { v: 1, source: "chat" },
        });
        const sticker = setStickerFavorite(database, created.sticker.id, true)!;
        rememberStickerSha256(database, sticker.sha256, { ...sticker.meta, v: 1,
          label: sticker.meta?.label ?? sticker.keywords ?? sticker.filename });
        changed();
        return json(res, 200, { ok: true, sticker, duplicate: created.duplicate });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 10. Auto-tag stickers with configured vision model: POST /api/stickers/auto-tag
    if (path === "/api/stickers/auto-tag" && method === "POST") {
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const database = db();
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id): id is string => typeof id === "string")
        : [];
      const packId = typeof body.packId === "string" ? body.packId.trim() : undefined;
      const rawTargets = ids.length > 0
        ? ids.map((id) => getSticker(database, id)).filter((s): s is NonNullable<typeof s> => s !== null)
        : listStickers(database, packId ? { packId } : {});
      if (rawTargets.length === 0) return json(res, 404, { error: "No matching stickers found" });

      const needsTag = (s: { keywords: string; filename: string }) => {
        const kw = s.keywords.trim();
        return !kw || kw === filenameToStickerKeywords(s.filename);
      };
      const prioritized = ids.length > 0
        ? rawTargets
        : [...rawTargets.filter(needsTag), ...rawTargets.filter((s) => !needsTag(s))];
      const batch = prioritized.slice(0, 20);
      const untaggedBefore = rawTargets.filter(needsTag).length;

      const result = await autoTagStickersBatch(database, dataDir, config(), batch, (s) => {
        const file = stickerFilePath(dataDir, s.packId, s.id, s.ext);
        return existsSync(file) ? readFileSync(file) : null;
      });
      const updatedIds = new Set(result.updated.map((s) => s.id));
      const untaggedCompleted = batch.filter((s) => needsTag(s) && updatedIds.has(s.id)).length;
      const remaining = Math.max(0, untaggedBefore - untaggedCompleted);
      changed();
      return json(res, 200, { ok: true, ...result, remaining });
    }

    m = path.match(/^\/api\/stickers\/([\w-]+)\/(favorite|use)$/);
    if (m && method === "POST") {
      const id = m[1]!;
      const database = db();
      if (!getSticker(database, id)) return json(res, 404, { error: "Sticker not found" });
      let sticker;
      if (m[2] === "use") {
        recordStickerUsage(database, [id]);
        sticker = getSticker(database, id);
      } else {
        const parsed = await readJsonBodySafe(req, readBody);
        if (!parsed.ok) return json(res, parsed.status, { error: parsed.error });
        const favorite = parsed.body.favorite;
        if (favorite !== undefined && typeof favorite !== "boolean") {
          return json(res, 400, { error: "favorite must be a boolean" });
        }
        sticker = setStickerFavorite(database, id, favorite);
      }
      changed();
      return json(res, 200, { ok: true, sticker });
    }

    // 11. Update keywords or Delete sticker: PATCH / DELETE /api/stickers/:id
    m = path.match(/^\/api\/stickers\/([\w-]+)$/);
    if (m && (method === "PATCH" || method === "DELETE")) {
      const id = m[1]!;
      const database = db();
      if (method === "DELETE") {
        const ok = deleteSticker(database, dataDir, id);
        if (!ok) return json(res, 404, { error: "Sticker not found" });
        changed();
        return json(res, 200, { ok: true, id });
      }
      const parsedBody = await readJsonBodySafe(req, readBody);
      if (!parsedBody.ok) return json(res, parsedBody.status, { error: parsedBody.error });
      const body = parsedBody.body;
      const { keywords, meta, favorite, packId } = body;
      if ((keywords !== undefined && typeof keywords !== "string")
        || (meta !== undefined && (!meta || typeof meta !== "object" || Array.isArray(meta)))
        || (favorite !== undefined && typeof favorite !== "boolean")
        || (packId !== undefined && typeof packId !== "string")) {
        return json(res, 400, { error: "Invalid sticker patch" });
      }
      try {
        const sticker = updateSticker(database, dataDir, id, {
          keywords, favorite, packId, meta: meta === undefined ? undefined : normalizeStickerMeta(meta),
        });
        if (!sticker) return json(res, 404, { error: "Sticker not found" });
        changed();
        return json(res, 200, { ok: true, sticker });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    return PASS;
  };
}
