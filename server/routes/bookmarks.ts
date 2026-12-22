import type { DatabaseSync } from "node:sqlite";

import {
  BOOKMARK_MAX_NOTE,
  BOOKMARK_MAX_QUOTE,
  BOOKMARK_MAX_TITLE,
  isBookmarkTargetKind,
  normalizeBookmarkColor,
  normalizeBookmarkTags,
  sanitizeSafeLinkUrl,
  validateAndNormalizeMediaRef,
  type BookmarkRecord,
} from "../../shared/bookmarks.ts";
import {
  createBookmark,
  deleteBookmark,
  exportBookmarksMarkdown,
  getBookmark,
  listBookmarksByThread,
  queryBookmarks,
  updateBookmark,
} from "../bookmarks-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface BookmarkRouteDeps {
  store: Store;
  db: () => DatabaseSync;
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
  isThreadVisible?: (auth: RequestAuth, threadId: string) => boolean;
  broadcast(event: Record<string, unknown>): void;
}

function resolveThreadOwner(store: Store, threadId: string): { botId: string; isGroup: boolean; name: string } | null {
  const bot = typeof store.botByThread === "function" ? store.botByThread(threadId) : null;
  if (bot) return { botId: bot.id, isGroup: false, name: bot.name };
  const group = typeof store.groupByThread === "function" ? store.groupByThread(threadId) : null;
  if (group) return { botId: group.id, isGroup: true, name: group.name };
  return null;
}

function messageExistsInThread(database: DatabaseSync, store: Store, threadId: string, messageId: string): boolean {
  const hasMessages = Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get(),
  );
  if (hasMessages) {
    const row = database.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND id = ?").get(threadId, messageId);
    if (row) return true;
  }
  const maybeMessagesFor = (store as { messagesFor?: (tid: string) => Array<{ id: string }> }).messagesFor;
  if (typeof maybeMessagesFor === "function" && maybeMessagesFor.call(store, threadId).some((m) => m.id === messageId)) {
    return true;
  }
  const maybeThreadState = (store as { threadState?: (tid: string) => { messages?: Array<{ id: string }> } }).threadState;
  const thread = typeof maybeThreadState === "function" ? maybeThreadState.call(store, threadId) : undefined;
  if (thread?.messages?.some((m) => m.id === messageId)) return true;
  return false;
}

function parseJsonBody(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

export function createBookmarkRoutes(deps: BookmarkRouteDeps): RouteHandler {
  const { store, db, cloudThreadRefusal, broadcast } = deps;

  const isThreadVisible = (auth: RequestAuth) => (threadId: string) =>
    deps.isThreadVisible ? deps.isThreadVisible(auth, threadId) : cloudThreadRefusal(auth, threadId) === null;

  const resolveSourceName = (item: BookmarkRecord): string => {
    if (item.isGroup) {
      const g = typeof store.group === "function" ? store.group(item.botId) : store.groups?.find((cand) => cand.id === item.botId);
      return g?.name ?? `Group (${item.botId})`;
    }
    const b = typeof store.bot === "function" ? store.bot(item.botId) : store.bots?.find((cand) => cand.id === item.botId);
    return b?.name ?? `Bot (${item.botId})`;
  };

  return async function bookmarkRoutes(ctx: RouteContext): Promise<typeof PASS | void> {
    const { req, res, url, auth, method, path, json, readBody } = ctx;

    // 1. GET /api/threads/:threadId/bookmarks
    let m = path.match(/^\/api\/threads\/([\w-]+)\/bookmarks$/);
    if (m && method === "GET") {
      const threadId = m[1]!;
      if (!isThreadVisible(auth)(threadId)) return json(res, 404, { error: "Thread not found" });
      const items = listBookmarksByThread(db(), threadId);
      return json(res, 200, { ok: true, items, total: items.length });
    }

    // 2. GET or POST /api/bookmarks/export
    if (path === "/api/bookmarks/export" && (method === "GET" || method === "POST")) {
      let body: Record<string, unknown> = {};
      if (method === "POST") {
        let raw: unknown;
        try {
          raw = await readBody(req);
        } catch (err) {
          return json(res, (err as { status?: number })?.status ?? 400, { error: "Invalid request body" });
        }
        const parsed = parseJsonBody(raw);
        if (!parsed) return json(res, 400, { error: "Invalid JSON body" });
        body = parsed;
      }

      const visible = isThreadVisible(auth);
      const idsParam = url.searchParams.get("ids");
      const rawIds = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
        : idsParam
          ? idsParam.split(",").map((s) => s.trim()).filter(Boolean)
          : null;

      const database = db();
      let items: BookmarkRecord[];
      if (rawIds) {
        const seen = new Set<string>();
        items = [];
        for (const id of rawIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const bm = getBookmark(database, id);
          if (bm && visible(bm.threadId)) items.push(bm);
        }
      } else {
        const kindParam = typeof body.kind === "string" ? body.kind : url.searchParams.get("kind");
        const colorParam = typeof body.color === "string" ? body.color : url.searchParams.get("color");
        const threadIdParam = typeof body.threadId === "string" ? body.threadId : url.searchParams.get("threadId");
        const botIdParam = typeof body.botId === "string" ? body.botId : url.searchParams.get("botId");
        const tagParam = typeof body.tag === "string" ? body.tag : url.searchParams.get("tag");
        const qParam = typeof body.q === "string" ? body.q : url.searchParams.get("q");
        const result = queryBookmarks(database, {
          threadId: threadIdParam || undefined,
          botId: botIdParam || undefined,
          kind: isBookmarkTargetKind(kindParam) ? kindParam : undefined,
          color: colorParam ? normalizeBookmarkColor(colorParam) : undefined,
          tag: tagParam || undefined,
          q: qParam || undefined,
          limit: 10_000,
          isThreadVisible: visible,
        });
        items = result.items;
      }

      const markdown = exportBookmarksMarkdown(items, resolveSourceName);
      const filename = `bookmarks-${new Date().toISOString().slice(0, 10)}.md`;
      const download = url.searchParams.get("download") === "1" || url.searchParams.get("format") === "md" || body.download === true || body.format === "md";
      if (download) {
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
        });
        res.end(markdown);
        return;
      }
      return json(res, 200, { ok: true, markdown, filename, count: items.length });
    }

    // 3. GET /api/bookmarks
    if (path === "/api/bookmarks" && method === "GET") {
      const kindParam = url.searchParams.get("kind");
      const colorParam = url.searchParams.get("color");
      const limitRaw = Number(url.searchParams.get("limit") ?? "200");
      const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
      const result = queryBookmarks(db(), {
        threadId: url.searchParams.get("threadId") || undefined,
        botId: url.searchParams.get("botId") || undefined,
        kind: isBookmarkTargetKind(kindParam) ? kindParam : undefined,
        color: colorParam ? normalizeBookmarkColor(colorParam) : undefined,
        tag: url.searchParams.get("tag") || undefined,
        q: url.searchParams.get("q") || undefined,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 200,
        offset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0,
        isThreadVisible: isThreadVisible(auth),
      });
      return json(res, 200, { ok: true, ...result });
    }

    // 4. POST /api/bookmarks
    if (path === "/api/bookmarks" && method === "POST") {
      let raw: unknown;
      try {
        raw = await readBody(req);
      } catch (err) {
        return json(res, (err as { status?: number })?.status ?? 400, { error: "Invalid request body" });
      }
      const body = parseJsonBody(raw);
      if (!body) return json(res, 400, { error: "Invalid JSON body" });

      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!threadId) return json(res, 400, { error: "threadId is required" });
      const refusal = cloudThreadRefusal(auth, threadId);
      if (refusal) return json(res, 404, { error: refusal });

      const owner = resolveThreadOwner(store, threadId);
      if (!owner) return json(res, 404, { error: "thread owner not found" });
      const botId = owner.botId;
      const isGroup = owner.isGroup;

      const targetKindRaw = body.targetKind;
      if (!isBookmarkTargetKind(targetKindRaw)) {
        return json(res, 400, { error: "targetKind must be message, quote, link, or media" });
      }
      const messageId = typeof body.messageId === "string" && body.messageId.trim() ? body.messageId.trim() : null;
      const detached = body.detached === true || !messageId;
      const database = db();
      if (!detached && messageId && !messageExistsInThread(database, store, threadId, messageId)) {
        return json(res, 404, { error: "message not found in thread" });
      }

      const quoteExact = typeof body.quoteExact === "string" ? body.quoteExact.slice(0, BOOKMARK_MAX_QUOTE) : null;
      let linkUrl: string | null = null;
      if (body.linkUrl !== undefined && body.linkUrl !== null && String(body.linkUrl).trim() !== "") {
        linkUrl = sanitizeSafeLinkUrl(body.linkUrl);
        if (!linkUrl) {
          return json(res, 400, { error: "linkUrl must be a valid http(s) URL" });
        }
      }
      const linkTitle = typeof body.linkTitle === "string" ? body.linkTitle.trim().slice(0, BOOKMARK_MAX_TITLE) : null;

      let mediaRef: string | null = null;
      if (body.mediaRef !== undefined && body.mediaRef !== null && String(body.mediaRef).trim() !== "") {
        const checkedMedia = validateAndNormalizeMediaRef(body.mediaRef);
        if (!checkedMedia.ok) {
          return json(res, 400, { error: checkedMedia.error });
        }
        mediaRef = checkedMedia.value;
      }
      const mediaThumb = typeof body.mediaThumb === "string" ? body.mediaThumb : null;

      if (targetKindRaw === "quote" && (!quoteExact || !quoteExact.trim())) {
        return json(res, 400, { error: "quoteExact is required for quote bookmarks" });
      }
      if (targetKindRaw === "link" && !linkUrl) {
        return json(res, 400, { error: "linkUrl is required for link bookmarks" });
      }
      if (targetKindRaw === "media" && !mediaRef) {
        return json(res, 400, { error: "mediaRef is required for media bookmarks" });
      }

      const note = typeof body.note === "string" ? body.note.slice(0, BOOKMARK_MAX_NOTE) : "";
      const tags = normalizeBookmarkTags(body.tags);

      const bookmark = createBookmark(database, {
        threadId,
        botId,
        isGroup,
        messageId,
        detached,
        targetKind: targetKindRaw,
        color: normalizeBookmarkColor(body.color),
        quoteExact,
        quotePrefix: typeof body.quotePrefix === "string" ? body.quotePrefix : null,
        quoteSuffix: typeof body.quoteSuffix === "string" ? body.quoteSuffix : null,
        offsetStart: typeof body.offsetStart === "number" ? body.offsetStart : null,
        offsetEnd: typeof body.offsetEnd === "number" ? body.offsetEnd : null,
        linkUrl,
        linkTitle,
        mediaRef,
        mediaThumb,
        note,
        tags,
      });

      broadcast({
        kind: "bookmark.created",
        threadId: bookmark.threadId,
        bookmark,
      });
      return json(res, 200, { ok: true, bookmark });
    }

    // 5. PATCH / DELETE /api/bookmarks/:id
    m = path.match(/^\/api\/bookmarks\/([\w-]+)$/);
    if (m && (method === "PATCH" || method === "DELETE")) {
      const id = m[1]!;
      const database = db();
      const existing = getBookmark(database, id);
      if (!existing) return json(res, 404, { error: "Bookmark not found" });
      const refusal = cloudThreadRefusal(auth, existing.threadId);
      if (refusal) return json(res, 404, { error: refusal });

      if (method === "DELETE") {
        deleteBookmark(database, id);
        broadcast({ kind: "bookmark.deleted", threadId: existing.threadId, id });
        return json(res, 200, { ok: true, id });
      }

      let raw: unknown;
      try {
        raw = await readBody(req);
      } catch (err) {
        return json(res, (err as { status?: number })?.status ?? 400, { error: "Invalid request body" });
      }
      const body = parseJsonBody(raw);
      if (!body) return json(res, 400, { error: "Invalid JSON body" });

      const updated = updateBookmark(database, id, {
        ...(body.note !== undefined ? { note: typeof body.note === "string" ? body.note : "" } : {}),
        ...(body.color !== undefined ? { color: normalizeBookmarkColor(body.color, existing.color) } : {}),
        ...(body.tags !== undefined ? { tags: normalizeBookmarkTags(body.tags) } : {}),
      });
      if (!updated) return json(res, 404, { error: "Bookmark not found" });
      broadcast({ kind: "bookmark.updated", threadId: updated.threadId, bookmark: updated });
      return json(res, 200, { ok: true, bookmark: updated });
    }

    return PASS;
  };
}
