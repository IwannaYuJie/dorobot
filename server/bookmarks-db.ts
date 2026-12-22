import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  BOOKMARK_MAX_CONTEXT,
  BOOKMARK_MAX_MEDIA_REF,
  BOOKMARK_MAX_NOTE,
  BOOKMARK_MAX_QUOTE,
  BOOKMARK_MAX_THUMB,
  BOOKMARK_MAX_TITLE,
  BOOKMARK_MAX_URL,
  BOOKMARK_TARGET_KINDS,
  clampBookmarkSnippet,
  isBookmarkTargetKind,
  normalizeBookmarkColor,
  normalizeBookmarkTags,
  parseBookmarkMediaRef,
  sanitizeSafeLinkUrl,
  escapeMarkdownLinkLabel,
  escapeMarkdownLinkDest,
  type BookmarkBotCount,
  type BookmarkColor,
  type BookmarkListResponse,
  type BookmarkRecord,
  type BookmarkTagCount,
  type BookmarkTargetKind,
} from "../shared/bookmarks.ts";
import { cjkSearchText, cjkTokenParts, ensureSearchIndex, ftsPhrase, hasCjk } from "./cjk-search.ts";

export interface CreateBookmarkInput {
  id?: string;
  threadId: string;
  botId: string;
  isGroup: boolean;
  messageId?: string | null;
  detached?: boolean;
  targetKind: BookmarkTargetKind;
  color?: BookmarkColor;
  quoteExact?: string | null;
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
  offsetStart?: number | null;
  offsetEnd?: number | null;
  linkUrl?: string | null;
  linkTitle?: string | null;
  mediaRef?: string | null;
  mediaThumb?: string | null;
  note?: string;
  tags?: string[];
  now?: number;
}

export interface UpdateBookmarkInput {
  note?: string;
  color?: BookmarkColor;
  tags?: string[];
  now?: number;
}

export interface QueryBookmarksOptions {
  threadId?: string;
  botId?: string;
  kind?: BookmarkTargetKind;
  color?: BookmarkColor;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
  isThreadVisible?: (threadId: string) => boolean;
}

type RawBookmarkRow = {
  id: string;
  thread_id: string;
  bot_id: string;
  is_group: number;
  message_id: string | null;
  detached: number;
  target_kind: string;
  color: string;
  quote_exact: string | null;
  quote_prefix: string | null;
  quote_suffix: string | null;
  offset_start: number | null;
  offset_end: number | null;
  link_url: string | null;
  link_title: string | null;
  media_ref: string | null;
  media_thumb: string | null;
  note: string;
  tags_json: string;
  created_at: number;
  updated_at: number;
};

function parseTagsJson(raw: string): string[] {
  try {
    return normalizeBookmarkTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

function rowToRecord(row: RawBookmarkRow): BookmarkRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    botId: row.bot_id,
    isGroup: Boolean(row.is_group),
    messageId: row.message_id,
    detached: Boolean(row.detached),
    targetKind: isBookmarkTargetKind(row.target_kind) ? row.target_kind : "message",
    color: normalizeBookmarkColor(row.color),
    quoteExact: row.quote_exact,
    quotePrefix: row.quote_prefix,
    quoteSuffix: row.quote_suffix,
    offsetStart: row.offset_start,
    offsetEnd: row.offset_end,
    linkUrl: row.link_url,
    linkTitle: row.link_title,
    mediaRef: row.media_ref,
    mediaThumb: row.media_thumb,
    note: row.note ?? "",
    tags: parseTagsJson(row.tags_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildSearchableBody(input: {
  quoteExact: string | null;
  linkTitle: string | null;
  linkUrl: string | null;
  mediaRef: string | null;
  note: string;
  tags: string[];
}): string {
  const media = parseBookmarkMediaRef(input.mediaRef);
  return [
    input.quoteExact ?? "",
    input.note,
    input.linkTitle ?? "",
    input.linkUrl ?? "",
    media?.name ?? "",
    media?.path ?? "",
    input.tags.map((tag) => `#${tag} ${tag}`).join(" "),
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

const initializedBookmarkDbs = new WeakSet<DatabaseSync>();
const registeredLowerDbs = new WeakSet<DatabaseSync>();

function registerLowerUdf(db: DatabaseSync): void {
  if (registeredLowerDbs.has(db)) return;
  db.function("omb_search_lower", { deterministic: true }, (value) =>
    typeof value === "string" ? value.toLowerCase() : null,
  );
  registeredLowerDbs.add(db);
}

export function hasBookmarksTable(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks'").get(),
  );
}

export function ensureBookmarksTable(db: DatabaseSync): void {
  if (initializedBookmarkDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bookmarks (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      is_group INTEGER NOT NULL DEFAULT 0,
      message_id TEXT,
      detached INTEGER NOT NULL DEFAULT 0,
      target_kind TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'amber',
      quote_exact TEXT,
      quote_prefix TEXT,
      quote_suffix TEXT,
      offset_start INTEGER,
      offset_end INTEGER,
      link_url TEXT,
      link_title TEXT,
      media_ref TEXT,
      media_thumb TEXT,
      note TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      text TEXT
    );
    CREATE INDEX IF NOT EXISTS bookmarks_thread_idx ON bookmarks(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS bookmarks_message_idx ON bookmarks(thread_id, message_id);
    CREATE INDEX IF NOT EXISTS bookmarks_kind_idx ON bookmarks(target_kind, created_at DESC);
  `);
  const cols = db.prepare("PRAGMA table_info(bookmarks)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "text")) {
    db.exec("ALTER TABLE bookmarks ADD COLUMN text TEXT");
  }
  ensureSearchIndex(db, {
    table: "bookmarks",
    fts: "bookmarks_fts",
    view: "bookmarks_search",
    triggerPrefix: "bookmarks_fts",
  });
  initializedBookmarkDbs.add(db);
}

function sanitizeDataUrlThumb(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BOOKMARK_MAX_THUMB) return null;
  if (/^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function createBookmark(db: DatabaseSync, input: CreateBookmarkInput): BookmarkRecord {
  ensureBookmarksTable(db);
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? Math.floor(input.now) : Date.now();
  const id = input.id?.trim() || `bm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const targetKind = isBookmarkTargetKind(input.targetKind) ? input.targetKind : "message";
  const color = normalizeBookmarkColor(input.color);
  const quoteExact = clampBookmarkSnippet(input.quoteExact, BOOKMARK_MAX_QUOTE);
  const quotePrefix = clampBookmarkSnippet(input.quotePrefix, BOOKMARK_MAX_CONTEXT);
  const quoteSuffix = clampBookmarkSnippet(input.quoteSuffix, BOOKMARK_MAX_CONTEXT);
  const offsetStart = typeof input.offsetStart === "number" && Number.isInteger(input.offsetStart) && input.offsetStart >= 0
    ? input.offsetStart
    : null;
  const offsetEnd = typeof input.offsetEnd === "number" && Number.isInteger(input.offsetEnd) && input.offsetEnd >= (offsetStart ?? 0)
    ? input.offsetEnd
    : null;
  const linkUrl = clampBookmarkSnippet(input.linkUrl, BOOKMARK_MAX_URL);
  const linkTitle = clampBookmarkSnippet(input.linkTitle, BOOKMARK_MAX_TITLE);
  const mediaRef = clampBookmarkSnippet(input.mediaRef, BOOKMARK_MAX_MEDIA_REF);
  const mediaThumb = sanitizeDataUrlThumb(input.mediaThumb);
  const note = clampBookmarkSnippet(input.note ?? "", BOOKMARK_MAX_NOTE) ?? "";
  const tags = normalizeBookmarkTags(input.tags ?? []);
  const tagsJson = JSON.stringify(tags);
  const detached = input.detached ? 1 : (input.messageId ? 0 : 1);
  const messageId = detached ? null : (input.messageId?.trim() || null);
  const searchable = buildSearchableBody({ quoteExact, linkTitle, linkUrl, mediaRef, note, tags });
  const searchText = cjkSearchText(searchable);

  db.prepare(`
    INSERT INTO bookmarks (
      id, thread_id, bot_id, is_group, message_id, detached, target_kind, color,
      quote_exact, quote_prefix, quote_suffix, offset_start, offset_end,
      link_url, link_title, media_ref, media_thumb,
      note, tags_json, created_at, updated_at, text, search_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.threadId,
    input.botId,
    input.isGroup ? 1 : 0,
    messageId,
    detached,
    targetKind,
    color,
    quoteExact,
    quotePrefix,
    quoteSuffix,
    offsetStart,
    offsetEnd,
    linkUrl,
    linkTitle,
    mediaRef,
    mediaThumb,
    note,
    tagsJson,
    now,
    now,
    searchable,
    searchText,
  );

  return getBookmark(db, id)!;
}

export function getBookmark(db: DatabaseSync, id: string): BookmarkRecord | null {
  if (!hasBookmarksTable(db)) return null;
  const row = db.prepare("SELECT * FROM bookmarks WHERE id = ?").get(id) as RawBookmarkRow | undefined;
  return row ? rowToRecord(row) : null;
}

export function updateBookmark(db: DatabaseSync, id: string, patch: UpdateBookmarkInput): BookmarkRecord | null {
  const current = getBookmark(db, id);
  if (!current) return null;
  const now = typeof patch.now === "number" && Number.isFinite(patch.now) ? Math.floor(patch.now) : Date.now();
  const nextColor = patch.color !== undefined ? normalizeBookmarkColor(patch.color, current.color) : current.color;
  const nextNote = patch.note !== undefined
    ? (clampBookmarkSnippet(patch.note, BOOKMARK_MAX_NOTE) ?? "")
    : current.note;
  const nextTags = patch.tags !== undefined ? normalizeBookmarkTags(patch.tags) : current.tags;
  const tagsJson = JSON.stringify(nextTags);
  const searchable = buildSearchableBody({
    quoteExact: current.quoteExact,
    linkTitle: current.linkTitle,
    linkUrl: current.linkUrl,
    mediaRef: current.mediaRef,
    note: nextNote,
    tags: nextTags,
  });
  const searchText = cjkSearchText(searchable);

  db.prepare(`
    UPDATE bookmarks
    SET color = ?, note = ?, tags_json = ?, updated_at = ?, text = ?, search_text = ?
    WHERE id = ?
  `).run(nextColor, nextNote, tagsJson, now, searchable, searchText, id);

  return getBookmark(db, id);
}

export function deleteBookmark(db: DatabaseSync, id: string): boolean {
  if (!hasBookmarksTable(db)) return false;
  const res = db.prepare("DELETE FROM bookmarks WHERE id = ?").run(id);
  return Number(res.changes) > 0;
}

export function listBookmarksByThread(db: DatabaseSync, threadId: string): BookmarkRecord[] {
  if (!hasBookmarksTable(db)) return [];
  const rows = db.prepare(
    "SELECT * FROM bookmarks WHERE thread_id = ? ORDER BY created_at DESC",
  ).all(threadId) as RawBookmarkRow[];
  return rows.map(rowToRecord);
}

export function handleMessageDeletedBookmarks(
  db: DatabaseSync,
  threadId: string,
  deletedMessageIds: string[],
  mode: "detach" | "delete" = "detach",
  now = Date.now(),
): number {
  if (!deletedMessageIds.length || !hasBookmarksTable(db)) return 0;
  const placeholders = deletedMessageIds.map(() => "?").join(", ");
  if (mode === "delete") {
    const res = db.prepare(
      `DELETE FROM bookmarks WHERE thread_id = ? AND message_id IN (${placeholders})`,
    ).run(threadId, ...deletedMessageIds);
    return Number(res.changes);
  }
  const res = db.prepare(
    `UPDATE bookmarks SET detached = 1, message_id = NULL, updated_at = ? WHERE thread_id = ? AND message_id IN (${placeholders})`,
  ).run(now, threadId, ...deletedMessageIds);
  return Number(res.changes);
}


export function cleanupOrphanBookmarks(
  db: DatabaseSync,
  liveThreadIds?: ReadonlySet<string>,
): number {
  if (!hasBookmarksTable(db)) return 0;
  if (liveThreadIds) {
    const distinct = db.prepare("SELECT DISTINCT thread_id FROM bookmarks").all() as Array<{ thread_id: string }>;
    const orphanThreadIds = distinct
      .map((row) => row.thread_id)
      .filter((tid) => !liveThreadIds.has(tid));
    if (orphanThreadIds.length === 0) return 0;
    let totalChanges = 0;
    const del = db.prepare("DELETE FROM bookmarks WHERE thread_id = ?");
    for (const tid of orphanThreadIds) {
      totalChanges += Number(del.run(tid).changes);
    }
    return totalChanges;
  }
  const hasMessages = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get(),
  );
  const hasThreadState = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_state'").get(),
  );
  const guards: string[] = [];
  if (hasMessages) {
    guards.push("NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = bookmarks.thread_id)");
  }
  if (hasThreadState) {
    guards.push("NOT EXISTS (SELECT 1 FROM thread_state ts WHERE ts.thread_id = bookmarks.thread_id)");
  }
  if (guards.length === 0) return 0;
  const res = db.prepare(`DELETE FROM bookmarks WHERE ${guards.join(" AND ")}`).run();
  return Number(res.changes);
}

function buildFtsMatchClause(token: string): string | null {
  const parts = cjkTokenParts(token);
  const clauses: string[] = [];
  for (const term of parts.other) {
    const clean = term.replace(/"/g, "").trim();
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) continue;
    clauses.push(`"${clean}"*`);
  }
  if (parts.bigrams.length > 0) {
    const bigramClauses = parts.bigrams.map((b) => ftsPhrase(b));
    clauses.push(bigramClauses.join(" "));
  } else if (hasCjk(token)) {
    clauses.push(ftsPhrase(token));
  }
  return clauses.length ? clauses.join(" ") : null;
}

export function queryBookmarks(db: DatabaseSync, opts: QueryBookmarksOptions = {}): BookmarkListResponse {
  if (!hasBookmarksTable(db)) {
    return {
      items: [],
      total: 0,
      tags: [],
      sources: [],
      countsByKind: { message: 0, quote: 0, link: 0, media: 0 },
    };
  }
  registerLowerUdf(db);

  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (opts.threadId) {
    clauses.push("b.thread_id = ?");
    params.push(opts.threadId);
  }
  if (opts.botId) {
    clauses.push("b.bot_id = ?");
    params.push(opts.botId);
  }
  if (opts.kind && isBookmarkTargetKind(opts.kind)) {
    clauses.push("b.target_kind = ?");
    params.push(opts.kind);
  }
  if (opts.color) {
    clauses.push("b.color = ?");
    params.push(normalizeBookmarkColor(opts.color));
  }
  const rawQuery = opts.q?.trim() ?? "";
  if (rawQuery) {
    const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    for (const token of tokens) {
      const likePattern = `%${token.replace(/([\\%_])/g, "\\$1")}%`;
      const ftsMatch = buildFtsMatchClause(token);
      if (ftsMatch) {
        clauses.push("(b.rowid IN (SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH ?) OR omb_search_lower(coalesce(b.text, '')) LIKE ? ESCAPE '\\')");
        params.push(ftsMatch, likePattern);
      } else {
        clauses.push("omb_search_lower(coalesce(b.text, '')) LIKE ? ESCAPE '\\'");
        params.push(likePattern);
      }
    }
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT b.* FROM bookmarks b ${whereSql} ORDER BY b.created_at DESC`).all(...params) as RawBookmarkRow[];

  let records = rows.map(rowToRecord);
  if (opts.isThreadVisible) {
    records = records.filter((item) => opts.isThreadVisible!(item.threadId));
  }

  // Filter by tag (case-insensitive exact tag match)
  const wantedTag = opts.tag?.trim().replace(/^#+/, "").toLowerCase();
  if (wantedTag) {
    records = records.filter((item) => item.tags.some((tag) => tag.toLowerCase() === wantedTag));
  }

  const countsByKind: Record<BookmarkTargetKind, number> = {
    message: 0,
    quote: 0,
    link: 0,
    media: 0,
  };
  const tagMap = new Map<string, { label: string; count: number }>();
  const sourceMap = new Map<string, BookmarkBotCount>();

  for (const item of records) {
    countsByKind[item.targetKind] = (countsByKind[item.targetKind] ?? 0) + 1;
    for (const tag of item.tags) {
      const key = tag.toLowerCase();
      const entry = tagMap.get(key);
      if (entry) entry.count += 1;
      else tagMap.set(key, { label: tag, count: 1 });
    }
    const sourceKey = `${item.isGroup ? "g" : "b"}:${item.botId}`;
    const sourceEntry = sourceMap.get(sourceKey);
    if (sourceEntry) sourceEntry.count += 1;
    else sourceMap.set(sourceKey, { botId: item.botId, isGroup: item.isGroup, count: 1 });
  }

  const total = records.length;
  const offset = typeof opts.offset === "number" && opts.offset > 0 ? Math.floor(opts.offset) : 0;
  const limit = typeof opts.limit === "number" && opts.limit > 0 ? Math.min(Math.floor(opts.limit), 10_000) : 200;
  const paged = records.slice(offset, offset + limit);

  const tags: BookmarkTagCount[] = [...tagMap.values()]
    .map((entry) => ({ tag: entry.label, count: entry.count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  const sources = [...sourceMap.values()].sort((a, b) => b.count - a.count);

  // If kind filter is active, compute facet counts across non-kind filters so UI filter tabs stay accurate
  if (opts.kind && BOOKMARK_TARGET_KINDS.includes(opts.kind)) {
    const allKindsResult = queryBookmarksWithoutKindFacet(db, opts, wantedTag);
    for (const kind of BOOKMARK_TARGET_KINDS) {
      countsByKind[kind] = allKindsResult[kind];
    }
  }

  return {
    items: paged,
    total,
    tags,
    sources,
    countsByKind,
  };
}

function queryBookmarksWithoutKindFacet(
  db: DatabaseSync,
  opts: QueryBookmarksOptions,
  wantedTag: string | undefined,
): Record<BookmarkTargetKind, number> {
  const base = queryBookmarks(db, {
    threadId: opts.threadId,
    botId: opts.botId,
    color: opts.color,
    tag: wantedTag,
    q: opts.q,
    limit: 500,
    isThreadVisible: opts.isThreadVisible,
  });
  return base.countsByKind;
}

export function exportBookmarksMarkdown(
  items: BookmarkRecord[],
  resolveSourceName?: (item: BookmarkRecord) => string,
): string {
  const lines: string[] = [
    "# Bookmarks & Annotations",
    "",
    `Exported: ${new Date().toISOString()} · Total: ${items.length}`,
    "",
  ];
  for (const item of items) {
    const source = resolveSourceName?.(item) || (item.isGroup ? `Group (${item.botId})` : `Bot (${item.botId})`);
    const date = new Date(item.createdAt).toISOString().replace("T", " ").slice(0, 19);
    const kindLabel = item.targetKind.toUpperCase();
    lines.push(`## [${kindLabel}] ${source} · ${date}`);
    lines.push(`- Color: ${item.color}${item.detached ? " · Detached excerpt" : ""}`);
    if (item.tags.length) {
      lines.push(`- Tags: ${item.tags.map((tag) => `#${tag}`).join(" ")}`);
    }
    if (item.targetKind === "link" && item.linkUrl) {
      const safeUrl = sanitizeSafeLinkUrl(item.linkUrl);
      const label = escapeMarkdownLinkLabel(item.linkTitle || item.linkUrl);
      lines.push(safeUrl ? `- Link: [${label}](${escapeMarkdownLinkDest(safeUrl)})` : `- Link: ${label}`);
    } else if (item.targetKind === "media") {
      const media = parseBookmarkMediaRef(item.mediaRef);
      const safeFilename = media?.name || media?.path?.split(/[\\/]/).pop() || "Media";
      lines.push(`- Attachment: ${safeFilename}`);
    }
    if (item.quoteExact?.trim()) {
      lines.push("");
      for (const qLine of item.quoteExact.trim().split(/\r?\n/)) {
        lines.push(`> ${qLine}`);
      }
    }
    if (item.note.trim()) {
      lines.push("");
      lines.push("**Note:**");
      for (const nLine of item.note.trim().split(/\r?\n/)) {
        lines.push(`> ${nLine}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}
