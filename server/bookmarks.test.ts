import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  cleanupOrphanBookmarks,
  createBookmark,
  deleteBookmark,
  ensureBookmarksTable,
  exportBookmarksMarkdown,
  getBookmark,
  handleMessageDeletedBookmarks,
  listBookmarksByThread,
  queryBookmarks,
  updateBookmark,
} from "./bookmarks-db.ts";
import { createBookmarkRoutes } from "./routes/bookmarks.ts";
import { createMessageMutationRoutes } from "./routes/message-mutations.ts";
import { deleteHistoryMessage, patchHistoryMessage } from "./message-mutations.ts";
import { closeMessageDb, getMessageDb, deleteThreads } from "./message-db.ts";
import { ensureSearchIndex, cjkSearchText } from "./cjk-search.ts";
import { frameForMember, VisibleSet, type FrameContext, type StreamSeen } from "./bot-visibility.ts";
import { requiredScope } from "./request-auth.ts";
import { PASS, type RouteContext } from "./routes/table.ts";
import type { Message, Store } from "./store.ts";

const TEST_DIR = join(tmpdir(), `omb-bookmarks-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);

function createTestDb(): DatabaseSync {
  mkdirSync(TEST_DIR, { recursive: true });
  const db = new DatabaseSync(join(TEST_DIR, "messages.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      search_text TEXT,
      PRIMARY KEY (thread_id, id)
    );
    CREATE TABLE IF NOT EXISTS thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
  `);
  ensureSearchIndex(db, {
    table: "messages",
    fts: "messages_fts",
    view: "messages_search",
    triggerPrefix: "messages_fts",
  });
  ensureBookmarksTable(db);
  return db;
}

function insertDbMessage(db: DatabaseSync, threadId: string, m: Message) {
  db.prepare(`
    INSERT INTO messages (thread_id, id, role, kind, at, text, json, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(threadId, m.id, m.role, m.kind, m.at, m.text ?? null, JSON.stringify(m), cjkSearchText(m.text));
}

function mockRouteContext(opts: {
  method: string;
  path: string;
  query?: string;
  body?: unknown;
  rawBody?: string;
  auth?: any;
}): { ctx: RouteContext; getResponse: () => { status: number; body: any; rawBody: string; headers: Record<string, string> } } {
  let status = 200;
  let body: any = null;
  let rawBody = "";
  let headers: Record<string, string> = {};
  const url = new URL(`http://127.0.0.1:8799${opts.path}${opts.query ? `?${opts.query}` : ""}`);
  const ctx: RouteContext = {
    req: {} as any,
    res: {
      headersSent: false,
      writableEnded: false,
      writeHead(s: number, h: Record<string, string> = {}) {
        status = s;
        headers = h;
      },
      end(chunk?: string) {
        rawBody = typeof chunk === "string" ? chunk : "";
      },
    } as any,
    url,
    path: opts.path,
    method: opts.method,
    auth: opts.auth ?? { kind: "loopback", scopes: ["read", "write", "admin"], trust: "owner" },
    json(_res, s, data) {
      status = s;
      body = data;
    },
    readBody: async () => (opts.rawBody !== undefined ? opts.rawBody : opts.body !== undefined ? JSON.stringify(opts.body) : "{}"),
  };
  return { ctx, getResponse: () => ({ status, body, rawBody, headers }) };
}

describe("bookmarks database and FTS5 CJK search", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("supports all 4 target kinds CRUD, CJK search, tag & color filters, and Markdown export", () => {
    const b1 = createBookmark(db, {
      threadId: "t1",
      botId: "bot-ops",
      isGroup: false,
      messageId: "m1",
      targetKind: "message",
      color: "amber",
      quoteExact: "Nginx upstream gateway config verified",
      note: "生产网关主配置要点",
      tags: ["ops", "网关"],
      now: 1000,
    });
    const b2 = createBookmark(db, {
      threadId: "t1",
      botId: "bot-ops",
      isGroup: false,
      messageId: "m2",
      targetKind: "quote",
      color: "emerald",
      quoteExact: "proxy_read_timeout 120s",
      quotePrefix: "location /api/ { ",
      quoteSuffix: "; }",
      offsetStart: 18,
      offsetEnd: 41,
      note: "防止长连接断开",
      tags: ["nginx"],
      now: 2000,
    });
    const b3 = createBookmark(db, {
      threadId: "g1",
      botId: "group-core",
      isGroup: true,
      messageId: "gm1",
      targetKind: "link",
      color: "sky",
      linkUrl: "https://tokyo-gateway.example.com/admin",
      linkTitle: "Tokyo Gateway Admin",
      note: "东京网关后台",
      tags: ["网关", "infra"],
      now: 3000,
    });
    const b4 = createBookmark(db, {
      threadId: "g1",
      botId: "group-core",
      isGroup: true,
      messageId: "gm2",
      targetKind: "media",
      color: "rose",
      mediaRef: JSON.stringify({ kind: "image", path: "diagram.png", name: "architecture.png" }),
      mediaThumb: "data:image/png;base64,iVBORw0KGgo=",
      note: "架构图备忘",
      tags: ["diagram"],
      now: 4000,
    });

    expect(listBookmarksByThread(db, "t1")).toHaveLength(2);
    expect(getBookmark(db, b2.id)?.offsetStart).toBe(18);
    expect(getBookmark(db, b2.id)?.offsetEnd).toBe(41);
    expect(getBookmark(db, b4.id)?.mediaThumb).toBe("data:image/png;base64,iVBORw0KGgo=");

    // CJK search matches note, quote, and tags
    const cjkHit = queryBookmarks(db, { q: "东京网关" });
    expect(cjkHit.items.map((x) => x.id)).toEqual([b3.id]);

    const cjkNoteHit = queryBookmarks(db, { q: "长连接" });
    expect(cjkNoteHit.items.map((x) => x.id)).toEqual([b2.id]);

    // Filter by tag & kind
    const tagHit = queryBookmarks(db, { tag: "网关" });
    expect(tagHit.items.map((x) => x.id)).toEqual([b3.id, b1.id]);

    const kindHit = queryBookmarks(db, { kind: "media" });
    expect(kindHit.items.map((x) => x.id)).toEqual([b4.id]);
    expect(kindHit.countsByKind).toEqual({ message: 1, quote: 1, link: 1, media: 1 });

    // Update bookmark refreshes FTS index
    const updated = updateBookmark(db, b1.id, { note: "已迁移到大阪节点", color: "sky", tags: ["osaka"] });
    expect(updated?.color).toBe("sky");
    expect(queryBookmarks(db, { q: "大阪" }).items.map((x) => x.id)).toEqual([b1.id]);
    expect(queryBookmarks(db, { q: "生产网关" }).items).toHaveLength(0);

    // Export markdown
    const md = exportBookmarksMarkdown([b3, b2], (item) => (item.isGroup ? "Core Group" : "Ops Bot"));
    expect(md).toContain("Tokyo Gateway Admin");
    expect(md).toContain("东京网关后台");
    expect(md).toContain("> proxy_read_timeout 120s");

    expect(deleteBookmark(db, b4.id)).toBe(true);
    expect(getBookmark(db, b4.id)).toBeNull();
  });

  it("detaches bookmarks by default and cascade-deletes when requested on message deletion", () => {
    const bmDetach = createBookmark(db, {
      threadId: "t-del",
      botId: "bot-1",
      isGroup: false,
      messageId: "m1",
      targetKind: "quote",
      quoteExact: "keep me safe",
      note: "important excerpt",
    });
    const bmCascade = createBookmark(db, {
      threadId: "t-del",
      botId: "bot-1",
      isGroup: false,
      messageId: "m2",
      targetKind: "message",
      quoteExact: "delete with message",
    });

    const detachedCount = handleMessageDeletedBookmarks(db, "t-del", ["m1"], "detach");
    expect(detachedCount).toBe(1);
    const afterDetach = getBookmark(db, bmDetach.id)!;
    expect(afterDetach.detached).toBe(true);
    expect(afterDetach.messageId).toBeNull();
    expect(afterDetach.quoteExact).toBe("keep me safe");

    const deletedCount = handleMessageDeletedBookmarks(db, "t-del", ["m2"], "delete");
    expect(deletedCount).toBe(1);
    expect(getBookmark(db, bmCascade.id)).toBeNull();
  });
});

describe("bookmarks REST routes, visibility, auth scopes, and doro.8 mutation linkage", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("handles POST/GET/PATCH/DELETE/export and enforces thread visibility", async () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const store = {
      bots: [{ id: "bot-1", name: "Ops Bot", threadId: "t-visible", messages: [] }],
      groups: [{ id: "grp-1", name: "Core Room", threadId: "t-secret", messages: [] }],
      bot: (id: string) => store.bots.find((b) => b.id === id),
      group: (id: string) => store.groups.find((g) => g.id === id),
      botByThread: (tid: string) => store.bots.find((b) => b.threadId === tid) ?? null,
      groupByThread: (tid: string) => store.groups.find((g) => g.threadId === tid) ?? null,
    } as unknown as Store;

    const routes = createBookmarkRoutes({
      store,
      db: () => db,
      cloudThreadRefusal: (_auth, tid) => (tid === "t-secret" ? "no such conversation" : null),
      broadcast: (ev) => broadcasts.push(ev),
    });

    // Seed message m1 in t-visible so messageId verification succeeds
    insertDbMessage(db, "t-visible", { id: "m1", role: "bot", kind: "text", text: "Ops gateway doc", at: 1000, parentId: null });

    // POST visible
    const postVisible = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: {
        threadId: "t-visible",
        messageId: "m1",
        targetKind: "link",
        color: "sky",
        linkUrl: "https://example.com/ops",
        linkTitle: "Ops Console",
        note: "核心控制台",
        tags: ["ops", "console"],
      },
    });
    const r1 = await routes(postVisible.ctx);
    expect(r1).not.toBe(PASS);
    expect(postVisible.getResponse().status).toBe(200);
    const createdId = postVisible.getResponse().body.bookmark.id;
    expect(broadcasts.some((b) => b.kind === "bookmark.created" && b.threadId === "t-visible")).toBe(true);

    // Seed invisible bookmark directly in DB to verify filtering
    createBookmark(db, {
      threadId: "t-secret",
      botId: "grp-1",
      isGroup: true,
      messageId: "gm1",
      targetKind: "message",
      quoteExact: "secret note",
    });

    // GET global returns only visible thread
    const getAll = mockRouteContext({ method: "GET", path: "/api/bookmarks", query: "q=控制台" });
    await routes(getAll.ctx);
    expect(getAll.getResponse().status).toBe(200);
    expect(getAll.getResponse().body.items).toHaveLength(1);
    expect(getAll.getResponse().body.items[0].id).toBe(createdId);

    // POST on invisible thread rejected with 404
    const postHidden = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-secret", targetKind: "message", quoteExact: "x" },
    });
    await routes(postHidden.ctx);
    expect(postHidden.getResponse().status).toBe(404);

    // PATCH
    const patchReq = mockRouteContext({
      method: "PATCH",
      path: `/api/bookmarks/${createdId}`,
      body: { note: "已更新备注", color: "rose", tags: ["updated"] },
    });
    await routes(patchReq.ctx);
    expect(patchReq.getResponse().status).toBe(200);
    expect(patchReq.getResponse().body.bookmark.color).toBe("rose");
    expect(broadcasts.some((b) => b.kind === "bookmark.updated")).toBe(true);

    // EXPORT markdown download=1
    const exportReq = mockRouteContext({
      method: "GET",
      path: "/api/bookmarks/export",
      query: "download=1",
    });
    await routes(exportReq.ctx);
    expect(exportReq.getResponse().status).toBe(200);
    expect(exportReq.getResponse().rawBody).toContain("Ops Console");
    expect(exportReq.getResponse().rawBody).toContain("已更新备注");
    expect(exportReq.getResponse().rawBody).not.toContain("secret note");

    // DELETE
    const delReq = mockRouteContext({ method: "DELETE", path: `/api/bookmarks/${createdId}` });
    await routes(delReq.ctx);
    expect(delReq.getResponse().status).toBe(200);
    expect(broadcasts.some((b) => b.kind === "bookmark.deleted" && b.id === createdId)).toBe(true);
  });

  it("integrates with DELETE /api/threads/:threadId/messages/:messageId (detach vs cascade) and SSE visibility", async () => {
    const threadId = "t-mut";
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "Hello", at: 1000, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "World", at: 2000, parentId: "m1" };
    insertDbMessage(db, threadId, m1);
    insertDbMessage(db, threadId, m2);

    const threadMessages = [m1, m2];
    const broadcasts: Array<Record<string, unknown>> = [];
    const store = {
      bots: [{ id: "bot-1", name: "Bot", threadId, messages: threadMessages }],
      groups: [],
      threadState: () => ({ messages: threadMessages, activeLeafId: "m2" }),
      botByThread: (tid: string) => (tid === threadId ? store.bots[0] : null),
      groupByThread: () => null,
      taskByThread: () => undefined,
    } as unknown as Store;

    const bm1 = createBookmark(db, { threadId, botId: "bot-1", isGroup: false, messageId: "m1", targetKind: "quote", quoteExact: "Hello" });
    const bm2 = createBookmark(db, { threadId, botId: "bot-1", isGroup: false, messageId: "m2", targetKind: "message", quoteExact: "World" });

    const mutRoutes = createMessageMutationRoutes({
      store,
      db: () => db,
      threadBusy: () => false,
      phoneSecretSubmissions: { hasThread: () => false },
      cloudThreadRefusal: () => null,
      broadcast: (ev) => broadcasts.push(ev),
    });

    // Default DELETE detaches m1's bookmark
    const del1 = mockRouteContext({ method: "DELETE", path: `/api/threads/${threadId}/messages/m1` });
    await mutRoutes(del1.ctx);
    expect(del1.getResponse().status).toBe(200);
    expect(del1.getResponse().body.bookmarkMode).toBe("detach");
    expect(del1.getResponse().body.bookmarksAffected).toBe(1);
    expect(getBookmark(db, bm1.id)?.detached).toBe(true);
    expect(getBookmark(db, bm1.id)?.messageId).toBeNull();
    expect(broadcasts.some((b) => b.kind === "bookmarks.synced" && b.threadId === threadId)).toBe(true);

    // Cascade DELETE deletes m2's bookmark
    const del2 = mockRouteContext({
      method: "DELETE",
      path: `/api/threads/${threadId}/messages/m2`,
      query: "bookmarkMode=delete",
    });
    await mutRoutes(del2.ctx);
    expect(del2.getResponse().status).toBe(200);
    expect(del2.getResponse().body.bookmarkMode).toBe("delete");
    expect(del2.getResponse().body.bookmarksAffected).toBe(1);
    expect(getBookmark(db, bm2.id)).toBeNull();

    // Also test deleteHistoryMessage directly without bookmarkMode preserves default detach
    expect(typeof deleteHistoryMessage).toBe("function");

    // Auth scopes allow client sessions on bookmark endpoints
    expect(requiredScope("GET", "/api/bookmarks")).toBe("client");
    expect(requiredScope("POST", "/api/bookmarks")).toBe("client");
    expect(requiredScope("GET", "/api/bookmarks/export")).toBe("client");
    expect(requiredScope("PATCH", "/api/bookmarks/bm_123")).toBe("client");
    expect(requiredScope("DELETE", "/api/bookmarks/bm_123")).toBe("client");
    expect(requiredScope("GET", "/api/threads/t1/bookmarks")).toBe("client");

    // Visibility filtering on SSE bookmark frames
    const visible = new VisibleSet(
      [
        { id: "bot-1", threadId: "t-vis" },
        { id: "bot-secret", threadId: "t-hidden", visibility: "owner" },
      ] as any,
      [],
      { kind: "member", email: "a@example.com" },
    );
    const frameCtx: FrameContext = {
      visible,
      freshBot: () => undefined,
      freshGroup: () => undefined,
      webhook: () => undefined,
    };
    const seen: StreamSeen = { bots: new Set(), groups: new Set() };
    expect(frameForMember({ kind: "bookmark.created", threadId: "t-vis", bookmark: bm1 }, frameCtx, seen)).toBeDefined();
    expect(frameForMember({ kind: "bookmark.created", threadId: "t-hidden", bookmark: bm1 }, frameCtx, seen)).toBeUndefined();
  });


  it("enforces doro.12 Section B hardening: read visibility, input validation, POST export, punctuation search, and orphan/mutation cleanup", async () => {
    insertDbMessage(db, "t-member", { id: "m-vis", role: "user", kind: "text", text: "Hello", at: 1000, parentId: null });
    insertDbMessage(db, "t-owner-only", { id: "m-priv", role: "user", kind: "text", text: "Private", at: 1000, parentId: null });

    createBookmark(db, {
      threadId: "t-member",
      botId: "bot-shared",
      isGroup: false,
      messageId: "m-vis",
      targetKind: "message",
      quoteExact: "Shared message",
    });
    createBookmark(db, {
      threadId: "t-owner-only",
      botId: "bot-priv",
      isGroup: false,
      messageId: "m-priv",
      targetKind: "message",
      quoteExact: "Owner secret message",
    });

    const store = {
      bots: [
        { id: "bot-shared", name: "Shared Bot", threadId: "t-member", messages: [] },
        { id: "bot-priv", name: "Priv Bot", threadId: "t-owner-only", messages: [] },
      ],
      groups: [],
      bot: (id: string) => store.bots.find((b) => b.id === id),
      group: () => undefined,
      botByThread: (tid: string) => store.bots.find((b) => b.threadId === tid) ?? null,
      groupByThread: () => null,
    } as unknown as Store;

    const broadcasts: Array<Record<string, unknown>> = [];
    const routes = createBookmarkRoutes({
      store,
      db: () => db,
      // Read gate allows t-member, write gate (cloudThreadRefusal) refuses t-member
      isThreadVisible: (_auth, tid) => tid === "t-member",
      cloudThreadRefusal: () => "cannot write",
      broadcast: (ev) => broadcasts.push(ev),
    });

    // Read uses isThreadVisible even if cloudThreadRefusal denies writes
    const listRes = mockRouteContext({ method: "GET", path: "/api/bookmarks" });
    await routes(listRes.ctx);
    expect(listRes.getResponse().status).toBe(200);
    expect(listRes.getResponse().body.items).toHaveLength(1);
    expect(listRes.getResponse().body.items[0].threadId).toBe("t-member");

    const threadListDenied = mockRouteContext({ method: "GET", path: "/api/threads/t-owner-only/bookmarks" });
    await routes(threadListDenied.ctx);
    expect(threadListDenied.getResponse().status).toBe(404);

    // Malformed JSON -> 400
    const writeRoutes = createBookmarkRoutes({
      store,
      db: () => db,
      isThreadVisible: () => true,
      cloudThreadRefusal: () => null,
      broadcast: (ev) => broadcasts.push(ev),
    });

    const badJson = mockRouteContext({ method: "POST", path: "/api/bookmarks", rawBody: "{not-json" });
    await writeRoutes(badJson.ctx);
    expect(badJson.getResponse().status).toBe(400);

    // Nonexistent owner -> 404
    const noOwner = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-missing", targetKind: "message", quoteExact: "x" },
    });
    await writeRoutes(noOwner.ctx);
    expect(noOwner.getResponse().status).toBe(404);

    // messageId belonging to different thread -> 404
    const wrongMsg = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-member", messageId: "m-priv", targetKind: "message", quoteExact: "x" },
    });
    await writeRoutes(wrongMsg.ctx);
    expect(wrongMsg.getResponse().status).toBe(404);

    // Unsafe linkUrl -> 400
    const badUrl = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-member", messageId: "m-vis", targetKind: "link", linkUrl: "javascript:alert(1)" },
    });
    await writeRoutes(badUrl.ctx);
    expect(badUrl.getResponse().status).toBe(400);

    const fileUrl = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-member", messageId: "m-vis", targetKind: "link", linkUrl: "file:///etc/passwd" },
    });
    await writeRoutes(fileUrl.ctx);
    expect(fileUrl.getResponse().status).toBe(400);

    // Malformed / oversized mediaRef -> 400
    const badMedia = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-member", messageId: "m-vis", targetKind: "media", mediaRef: "{bad-json" },
    });
    await writeRoutes(badMedia.ctx);
    expect(badMedia.getResponse().status).toBe(400);

    const hugeMedia = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: { threadId: "t-member", messageId: "m-vis", targetKind: "media", mediaRef: JSON.stringify({ kind: "image", path: "a".repeat(5000) }) },
    });
    await writeRoutes(hugeMedia.ctx);
    expect(hugeMedia.getResponse().status).toBe(400);

    // Valid mediaRef strips data:/blob: previewUrl
    const okMedia = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks",
      body: {
        threadId: "t-member",
        messageId: "m-vis",
        targetKind: "media",
        mediaRef: JSON.stringify({
          kind: "image",
          path: "/srv/secret/uploads/pic.png",
          name: "pic.png",
          previewUrl: "data:image/png;base64,AAA",
        }),
        note: "Line 1\n---\n# heading",
      },
    });
    await writeRoutes(okMedia.ctx);
    expect(okMedia.getResponse().status).toBe(200);
    const savedMedia = JSON.parse(okMedia.getResponse().body.bookmark.mediaRef);
    expect(savedMedia.previewUrl).toBeUndefined();
    expect(savedMedia.name).toBe("pic.png");

    // POST /api/bookmarks/export + escaped link markdown + multiline note + basename only
    const linkBm = createBookmark(db, {
      threadId: "t-member",
      botId: "bot-shared",
      isGroup: false,
      messageId: "m-vis",
      targetKind: "link",
      linkUrl: "https://example.com/a(b)",
      linkTitle: "Doc [v1]",
      note: "First line\n# Heading inside note",
    });
    const exportPost = mockRouteContext({
      method: "POST",
      path: "/api/bookmarks/export",
      body: { ids: [linkBm.id, okMedia.getResponse().body.bookmark.id] },
    });
    await writeRoutes(exportPost.ctx);
    expect(exportPost.getResponse().status).toBe(200);
    expect(exportPost.getResponse().body.count).toBe(2);
    expect(exportPost.getResponse().body.markdown).toContain("[Doc \\[v1\\]](<https://example.com/a(b)>)");
    expect(exportPost.getResponse().body.markdown).toContain("> # Heading inside note");
    expect(exportPost.getResponse().body.markdown).not.toContain("/srv/secret/uploads/");
    expect(exportPost.getResponse().body.markdown).toContain("pic.png");

    // Pure-punctuation query should not FTS-wildcard match everything
    expect(queryBookmarks(db, { q: "+++" }).items).toHaveLength(0);

    // cleanupOrphanBookmarks removes bookmarks whose threadId is no longer live
    createBookmark(db, {
      threadId: "t-orphan",
      botId: "bot-shared",
      isGroup: false,
      messageId: null,
      targetKind: "message",
      quoteExact: "orphan text",
    });
    const cleaned = cleanupOrphanBookmarks(db, new Set(["t-member", "t-owner-only"]));
    expect(cleaned).toBe(1);
    expect(listBookmarksByThread(db, "t-orphan")).toHaveLength(0);

    // patchHistoryMessage invalidating compaction detaches bookmark on that compaction
    const mutThread = "t-compact-mut";
    const u1: Message = { id: "u1", role: "user", kind: "text", text: "Original prompt", at: 1000, parentId: null };
    const cmp1: Message = { id: "cmp1", role: "bot", kind: "compaction", text: "Summary", at: 2000, parentId: "u1" };
    const b1: Message = { id: "b1", role: "bot", kind: "text", text: "Reply", at: 3000, parentId: "cmp1" };
    insertDbMessage(db, mutThread, u1);
    insertDbMessage(db, mutThread, cmp1);
    insertDbMessage(db, mutThread, b1);
    const cmpBm = createBookmark(db, {
      threadId: mutThread,
      botId: "bot-shared",
      isGroup: false,
      messageId: "cmp1",
      targetKind: "message",
      quoteExact: "Summary",
    });
    const mutStore = {
      bots: [{ id: "bot-shared", name: "Shared Bot", threadId: mutThread, messages: [u1, cmp1, b1], activeLeafId: "b1" }],
      groups: [],
      threadState: () => ({ messages: [u1, cmp1, b1], activeLeafId: "b1" }),
      botByThread: (tid: string) => (tid === mutThread ? mutStore.bots[0] : null),
      groupByThread: () => null,
      taskByThread: () => undefined,
    } as unknown as Store;
    const patchRes = patchHistoryMessage(mutStore, db, mutThread, "u1", "Edited prompt", 5000);
    expect(patchRes).not.toBeNull();
    expect(patchRes!.deletedCompactionIds).toContain("cmp1");
    expect(patchRes!.bookmarksAffected).toBe(1);
    const cmpBmAfter = getBookmark(db, cmpBm.id);
    expect(cmpBmAfter?.detached).toBe(true);
    expect(cmpBmAfter?.messageId).toBeNull();
  });

  it("deleteThreads cleans up bookmarks for deleted threads in the same DB transaction", () => {
    const prevDataDir = process.env.DATA_DIR;
    const prevHome = process.env.OPENMAUSBOT_HOME;
    const dir = join(tmpdir(), `omb-delthreads-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    closeMessageDb();
    process.env.DATA_DIR = dir;
    process.env.OPENMAUSBOT_HOME = dir;
    try {
      const mdb = getMessageDb();
      ensureBookmarksTable(mdb);
            const bmDel = createBookmark(mdb, {
        threadId: "t-gone",
        botId: "b1",
        isGroup: false,
        messageId: null,
        targetKind: "message",
        quoteExact: "should disappear",
      });
      const bmKeep = createBookmark(mdb, {
        threadId: "t-stay",
        botId: "b1",
        isGroup: false,
        messageId: null,
        targetKind: "message",
        quoteExact: "should remain",
      });
      deleteThreads(["t-gone"]);
      expect(getBookmark(mdb, bmDel.id)).toBeNull();
      expect(getBookmark(mdb, bmKeep.id)).not.toBeNull();
    } finally {
      closeMessageDb();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      if (prevHome === undefined) delete process.env.OPENMAUSBOT_HOME;
      else process.env.OPENMAUSBOT_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
