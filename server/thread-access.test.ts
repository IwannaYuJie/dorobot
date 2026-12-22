import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { json, readBody } from "./harness/http.ts";
import { insertMessage } from "./message-db.ts";
import { resolveRequestAuth, trustedGrantOwner, type RequestAuth } from "./request-auth.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./routes/bot-messages.ts";
import { createTaskRoutes, type TaskRouteDeps } from "./routes/tasks.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./routes/threads.ts";
import { SessionRegistry } from "./sessions.ts";
import type { Message } from "./store.ts";
import {
  DEFAULT_THREAD_MAX_UPLOAD_BYTES,
  DEFAULT_THREAD_MAX_UPLOADS_PER_MIN,
  hashThreadAccessToken,
  sanitizeThreadAccessFrame,
  sanitizeThreadAccessMessage,
  threadAccessFrameAllowed,
  ThreadAccessRegistry,
  threadAccessRouteAllowed,
  type ThreadAccessScope,
} from "./thread-access.ts";

const BOT_ID = "00000000-0000-4000-8000-000000000010";
const THREAD_ID = "00000000-0000-4000-8000-000000000011";
const OTHER_BOT = "00000000-0000-4000-8000-000000000001";
const OTHER_THREAD = "00000000-0000-4000-8000-000000000002";

const VALID_TOKEN = "omb_thr_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ROTATION_TOKEN = "omb_thr_1111111111111111111111111111111111111111111111111111111111111111";
const OTHER_TOKEN = "omb_thr_fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-thread-access-"));
  tempDirs.push(dir);
  return dir;
}

function makeScope(overrides: Partial<ThreadAccessScope> = {}): ThreadAccessScope {
  return {
    id: "main",
    botId: BOT_ID,
    threadId: THREAD_ID,
    allowFresh: false,
    allowEphemeralThreads: false,
    maxEphemeralThreads: 4,
    maxUploadsPerMin: DEFAULT_THREAD_MAX_UPLOADS_PER_MIN,
    maxUploadBytes: DEFAULT_THREAD_MAX_UPLOAD_BYTES,
    autoApproveTools: [],
    trustAsOwner: false,
    ...overrides,
  };
}

function makeScopedAuth(overrides: Partial<ThreadAccessScope> = {}): RequestAuth {
  const scope = makeScope(overrides);
  return {
    kind: "session",
    via: "bearer",
    scopes: ["client"],
    session: {
      id: `thr_${scope.id}`,
      tokenHash: hashThreadAccessToken(VALID_TOKEN),
      label: "",
      scopes: ["client"],
      createdAt: 0,
      lastSeenAt: 0,
      expiresAt: scope.expiresAt ?? Number.MAX_SAFE_INTEGER,
    },
    threadScope: scope,
  };
}

function fakeReq(method: string, url: string, headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return {
    method,
    url,
    headers,
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((srv) => {
      srv.closeAllConnections?.();
      return new Promise((done) => srv.close(done));
    }),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ThreadAccessRegistry", () => {
  it("enforces 0600 file mode fail-closed, supports dual-token rotation, expiresAt/notBefore, and upload rate limit", () => {
    const dir = makeTempDir();
    const file = join(dir, "thread-access.json");
    const now = 2_000_000_000_000;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tokens: [
          {
            id: "main-a",
            tokenHash: hashThreadAccessToken(VALID_TOKEN),
            botId: BOT_ID,
            threadId: THREAD_ID,
            enabled: true,
            allowFresh: false,
            notBefore: now - 10_000,
            expiresAt: now + 60_000,
            maxUploadsPerMin: 2,
          },
          {
            id: "main-b",
            tokenHash: hashThreadAccessToken(ROTATION_TOKEN),
            botId: BOT_ID,
            threadId: THREAD_ID,
            enabled: true,
            allowFresh: true,
          },
        ],
      }),
      { mode: 0o644 },
    );
    chmodSync(file, 0o644);

    const reg = new ThreadAccessRegistry(file);
    // Overly broad permissions (0644) MUST fail closed.
    expect(reg.authenticate(VALID_TOKEN, now)).toBeNull();
    expect(reg.isLive("main-a", now)).toBe(false);

    // Tightening to 0600 hot-reloads immediately.
    chmodSync(file, 0o600);
    const scopeA = reg.authenticate(VALID_TOKEN, now);
    expect(scopeA).toMatchObject({ id: "main-a", botId: BOT_ID, threadId: THREAD_ID, allowFresh: false, maxUploadsPerMin: 2 });
    const scopeB = reg.authenticate(ROTATION_TOKEN, now);
    expect(scopeB).toMatchObject({ id: "main-b", botId: BOT_ID, threadId: THREAD_ID, allowFresh: true });

    // Time window enforcement (notBefore / expiresAt).
    expect(reg.authenticate(VALID_TOKEN, now - 20_000)).toBeNull();
    expect(reg.authenticate(VALID_TOKEN, now + 60_000)).toBeNull();
    expect(reg.isLive("main-a", now + 60_000)).toBe(false);

    // Per-grant upload rate limiter.
    expect(reg.consumeUploadSlot("main-a", 2, now)).toBe(true);
    expect(reg.consumeUploadSlot("main-a", 2, now + 1000)).toBe(true);
    expect(reg.consumeUploadSlot("main-a", 2, now + 2000)).toBe(false);
    expect(reg.consumeUploadSlot("main-a", 2, now + 61_000)).toBe(true);

    // Hot-reload disable.
    writeFileSync(file, JSON.stringify({ version: 1, tokens: [] }), { mode: 0o600 });
    const future = new Date(Date.now() + 5_000);
    utimesSync(file, future, future);
    expect(reg.authenticate(VALID_TOKEN, now)).toBeNull();
  });

  it("fails closed when config JSON is malformed", () => {
    const dir = makeTempDir();
    const file = join(dir, "thread-access.json");
    writeFileSync(file, "{broken json", { mode: 0o600 });
    chmodSync(file, 0o600);
    const reg = new ThreadAccessRegistry(file);
    expect(reg.authenticate(VALID_TOKEN)).toBeNull();
  });
});

describe("threadAccessRouteAllowed & sanitization", () => {
  const scope = makeScope();

  it("allows only bound thread routes and denies GET file preview/media and admin/other-thread routes", () => {
    expect(threadAccessRouteAllowed("GET", "/api/health", scope)).toBe(true);
    expect(threadAccessRouteAllowed("GET", "/api/events", scope)).toBe(true);
    expect(threadAccessRouteAllowed("POST", "/api/attachments", scope)).toBe(true);
    expect(threadAccessRouteAllowed("GET", "/api/attachments/abc-123.png", scope)).toBe(true);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${BOT_ID}/messages`, scope)).toBe(true);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${THREAD_ID}/messages`, scope)).toBe(true);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${THREAD_ID}/job`, scope)).toBe(true);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${THREAD_ID}/messages/m1/image`, scope)).toBe(true);
    expect(threadAccessRouteAllowed("POST", `/api/threads/${THREAD_ID}/messages/m1/file`, scope)).toBe(true);

    // GET messages/:id/file (preview/media) MUST be denied at route layer too.
    expect(threadAccessRouteAllowed("GET", `/api/threads/${THREAD_ID}/messages/m1/file`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${BOT_ID}/messages/guarded`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${OTHER_BOT}/messages`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${OTHER_THREAD}/messages`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("GET", "/api/config", scope)).toBe(false);
    expect(threadAccessRouteAllowed("GET", "/api/bots", scope)).toBe(false);
    expect(threadAccessRouteAllowed("POST", "/api/files", scope)).toBe(false);
  });

  it("strips tool activity, thinking, compaction, and digest rows in both messages and SSE frames", () => {
    expect(
      sanitizeThreadAccessMessage({
        id: "act-1",
        role: "bot",
        kind: "activity",
        tool: { name: "shell", input: "cat /etc/shadow", output: "secret" },
      }),
    ).toBeNull();
    expect(sanitizeThreadAccessMessage({ id: "th-1", role: "bot", kind: "thinking", text: "secret chain" })).toBeNull();
    expect(sanitizeThreadAccessMessage({ id: "dg-1", role: "bot", kind: "digest", text: "digest" })).toBeNull();

    const cleanBot = sanitizeThreadAccessMessage({
      id: "b-1",
      role: "bot",
      kind: "text",
      text: "你好",
      turnId: "turn-1",
      sentInTurn: "turn-1",
      requestMessageId: "u-1",
      turnTerminal: true,
      tool: { name: "leaked" },
      attachments: [{ kind: "image", name: "out.png", path: "/srv/agent-data/attachments/out.png" }],
    });
    expect(cleanBot).toEqual({
      id: "b-1",
      role: "bot",
      kind: "text",
      text: "你好",
      turnId: "turn-1",
      sentInTurn: "turn-1",
      requestMessageId: "u-1",
      turnTerminal: true,
      attachments: [{ kind: "image", name: "out.png", path: "/srv/agent-data/attachments/out.png" }],
    });

    const cleanProactive = sanitizeThreadAccessMessage({
      id: "b-pro-1",
      role: "bot",
      kind: "text",
      text: "刚想到昨天那个事",
      proactive: true,
      turnId: "turn-pro-1",
      at: 1700000000000,
    });
    expect(cleanProactive).toMatchObject({ id: "b-pro-1", text: "刚想到昨天那个事" });
    expect(cleanProactive).not.toHaveProperty("proactive");
    expect(cleanBot?.proactive).toBeUndefined();

    expect(
      sanitizeThreadAccessFrame(
        { kind: "message", threadId: THREAD_ID, message: { id: "act-2", role: "bot", kind: "activity", tool: { name: "shell" } } },
        scope,
      ),
    ).toBeNull();
    expect(threadAccessFrameAllowed({ kind: "config", data: {} }, scope)).toBe(false);
    expect(threadAccessFrameAllowed({ kind: "message", threadId: OTHER_THREAD, message: { id: "x" } }, scope)).toBe(false);
    expect(
      sanitizeThreadAccessFrame(
        { kind: "runtime", event: { type: "turn.completed", threadId: THREAD_ID, turnId: "turn-9", secret: "drop" } },
        scope,
      ),
    ).toEqual({ kind: "runtime", event: { type: "turn.completed", threadId: THREAD_ID, turnId: "turn-9" } });
  });
});

describe("resolveRequestAuth with threadAccess", () => {
  it("authenticates bound requests cleanly and never falls back to loopback on invalid token", () => {
    const dir = makeTempDir();
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    const file = join(dir, "thread-access.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tokens: [{ id: "main", tokenHash: hashThreadAccessToken(VALID_TOKEN), botId: BOT_ID, threadId: THREAD_ID, enabled: true }],
      }),
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
    const threadAccess = new ThreadAccessRegistry(file);

    const okPath = `/api/bots/${BOT_ID}/messages`;
    const ok = resolveRequestAuth(
      fakeReq("POST", okPath, { authorization: `Bearer ${VALID_TOKEN}`, "x-forwarded-for": "203.0.113.10" }),
      { sessions, cookieName: "omb", streamPath: "/api/events", url: new URL(`https://example.test${okPath}`), threadAccess },
    );
    expect(ok.auth).not.toBeNull();
    const auth = ok.auth as Extract<RequestAuth, { kind: "session" }>;
    expect(auth.scopes).toEqual(["client"]);
    expect(auth.session.label).toBe("");
    expect(auth.session.email).toBeUndefined();
    expect(auth.threadScope?.allowFresh).toBe(false);

    const bad = resolveRequestAuth(
      fakeReq("GET", `/api/threads/${THREAD_ID}/messages`, { authorization: `Bearer ${OTHER_TOKEN}` }),
      { sessions, cookieName: "omb", streamPath: "/api/events", url: new URL(`http://127.0.0.1:8799/api/threads/${THREAD_ID}/messages`), threadAccess },
    );
    expect(bad.auth).toBeNull();
    expect(bad.status).toBe(401);

    const forbidden = resolveRequestAuth(
      fakeReq("GET", "/api/config", { authorization: `Bearer ${VALID_TOKEN}`, "x-forwarded-for": "203.0.113.10" }),
      { sessions, cookieName: "omb", streamPath: "/api/events", url: new URL("https://example.test/api/config"), threadAccess },
    );
    expect(forbidden.auth).toBeNull();
    expect(forbidden.status).toBe(403);
  });
});

describe("route-level threadScope hardening", () => {
  async function serveRoutes(routes: ReturnType<typeof createThreadRoutes>[], auth: RequestAuth): Promise<string> {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
          json(res, 404, {});
        }
      } catch (err) {
        json(res, 500, { error: String(err) });
      }
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("fences POST messages/:id/file strictly to botAttachment, blocks listFolder/entry/media/preview/workspace, and enforces upload rate/size limits", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const attPath = join(ATTACHMENTS_DIR, "bot-art.png");
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
      0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xff, 0x1f, 0x00,
      0x03, 0x03, 0x02, 0x00, 0xee, 0x9b, 0x48, 0x6d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
      0xae, 0x42, 0x60, 0x82,
    ]);
    writeFileSync(attPath, pngBytes);
    writeFileSync(join(ATTACHMENTS_DIR, "foreign.png"), pngBytes);

    let uploadsRemaining = 1;
    const botMsg: Message = {
      id: "m-bot-1",
      role: "bot",
      kind: "text",
      text: "See /opt/sample-tools/secret.txt and ![img](/opt/sample-tools/x.png)",
      attachments: [{ kind: "image", name: "bot-art.png", path: attPath, mime: "image/png" }],
      at: 1000,
    };
    insertMessage(THREAD_ID, botMsg);
    const deps = {
      store: {
        bot: () => ({ id: BOT_ID }),
        botByThread: (tid: string) => (tid === THREAD_ID ? { id: BOT_ID } : undefined),
        groupByThread: () => undefined,
        messagesFor: (tid: string) => (tid === THREAD_ID ? [botMsg] : []),
        activeLeaf: () => "m-bot-1",
      },
      viewerFor: () => ({}),
      visibleTo: () => ({ bot: () => true, group: () => true, attachment: () => true }),
      desktopMutationToken: () => undefined,
      companionMutationToken: () => undefined,
      cliOwnerToken: () => undefined,
      userName: () => "Owner",
      uploads: { note: () => {}, owns: () => false },
      attachmentInUse: () => true,
      attachmentThreads: (name: string) => (name === "bot-art.png" ? [THREAD_ID] : [OTHER_THREAD]),
      checkThreadUploadRate: () => {
        if (uploadsRemaining <= 0) return false;
        uploadsRemaining -= 1;
        return true;
      },
    } as unknown as ThreadRouteDeps;

    const base = await serveRoutes([createThreadRoutes(deps)], makeScopedAuth({ maxUploadBytes: 2048 }));

    // 1. Cross-thread attachment blocked; bound-thread allowed.
    expect((await fetch(`${base}/api/attachments/foreign.png`)).status).toBe(403);
    expect((await fetch(`${base}/api/attachments/bot-art.png`)).status).toBe(200);

    // 2. GET preview / media blocked.
    expect((await fetch(`${base}/api/threads/${THREAD_ID}/messages/m-bot-1/file?preview=1&ref=0`)).status).toBe(403);
    expect((await fetch(`${base}/api/threads/${THREAD_ID}/messages/m-bot-1/file?media=abc`)).status).toBe(403);

    // 3. POST listFolder / entry / media / workspace text-linked file all blocked with 403.
    const postFile = (body: Record<string, unknown>) =>
      fetch(`${base}/api/threads/${THREAD_ID}/messages/m-bot-1/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await postFile({ path: attPath, listFolder: true })).status).toBe(403);
    expect((await postFile({ path: attPath, entry: "foo.txt" })).status).toBe(403);
    expect((await postFile({ path: attPath, media: true })).status).toBe(403);
    expect((await postFile({ path: "/opt/sample-tools/secret.txt" })).status).toBe(403);

    // 4. Genuine botAttachment download allowed.
    expect((await postFile({ path: attPath })).status).toBe(200);

    // 5. Upload size cap (413) & rate limit (429).
    const firstUpload = await fetch(`${base}/api/attachments?uploadId=11111111-1111-4111-8111-111111111111`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: Buffer.alloc(4096),
    });
    expect(firstUpload.status).toBe(413);
    const secondUpload = await fetch(`${base}/api/attachments?uploadId=22222222-2222-4222-8222-222222222222`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes,
    });
    expect(secondUpload.status).toBe(429);
  });

  it("blocks mentions, dataContext, stickerId, replyToId, restart/steer followUp, /new when allowFresh=false, and skips typedCardAnswer", async () => {
    const typedCardSpy = vi.fn(async () => ({ status: 202, message: { id: "card-ans" } }));
    const inboxReplySpy = vi.fn(() => ({ status: 202, message: { id: "inbox-ans" } }));
    const acceptDirectSendSpy = vi.fn(async () => ({
      ok: true as const,
      threadId: THREAD_ID,
      message: { id: "u-ok", role: "user", kind: "text", text: "hello", at: 1000 },
    }));

    const deps = {
      store: {
        bot: (id: string) => (id === BOT_ID ? { id: BOT_ID, threadId: THREAD_ID, busy: false, tasks: [{ threadId: THREAD_ID, resumeCursors: {} }] } : undefined),
        taskByThread: (_b: string, tid: string) => (tid === THREAD_ID ? { threadId: THREAD_ID, resumeCursors: {} } : undefined),
        messagesFor: () => [],
      },
      cfg: {},
      routines: () => null,
      cloudThreadRefusal: () => null,
      cloudGuestSendRefusal: () => null,
      directSendRefusal: () => null,
      threadBusy: () => false,
      phoneSecretSubmissions: { hasThread: () => false },
      usageTriggerFor: () => ({ kind: "user" }),
      messageSender: () => undefined,
      owners: { admin: () => false },
      resolveReplyTarget: () => undefined,
      fromPhone: () => false,
      queuedSteeredMessage: () => false,
      appContextBlock: () => null,
      notePhoneSend: () => {},
      typedCardAnswer: typedCardSpy,
      inboxReply: inboxReplySpy,
      acceptDirectSend: acceptDirectSendSpy,
    } as unknown as BotMessageRouteDeps;

    const base = await serveRoutes([createBotMessageRoutes(deps)], makeScopedAuth({ allowFresh: false }));

    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await post(`/api/bots/${BOT_ID}/messages`, { text: "hi" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: OTHER_THREAD, text: "hi" })).status).toBe(403);
    expect((await post(`/api/bots/${OTHER_BOT}/messages`, { threadId: THREAD_ID, text: "hi" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages/guarded`, { threadId: THREAD_ID, text: "hi" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", mode: "goal" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", mentions: [OTHER_BOT] })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", dataContext: { table: "t" } })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", stickerId: "stk-1" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", replyToId: "m-1" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", followUp: "restart" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hi", followUp: "steer" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "/new" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "/reset" })).status).toBe(403);

    // Plain message with followUp="queue" passes AND never triggers typedCardAnswer / inboxReply.
    const ok = await post(`/api/bots/${BOT_ID}/messages`, { threadId: THREAD_ID, text: "hello", followUp: "queue" });
    expect(ok.status).toBe(202);
    expect(typedCardSpy).not.toHaveBeenCalled();
    expect(inboxReplySpy).not.toHaveBeenCalled();
    expect(acceptDirectSendSpy).toHaveBeenCalledTimes(1);
  });

  describe("ephemeral thread access & interrupt hardening", () => {
  const EPHEMERAL_ID = "ephemeral-thread-001";

  it("denies task create/delete when allowEphemeralThreads=false, and allows interrupt route only for bound bot", () => {
    const scope = makeScope({ allowEphemeralThreads: false });
    expect(threadAccessRouteAllowed("POST", `/api/bots/${BOT_ID}/interrupt`, scope)).toBe(true);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${OTHER_BOT}/interrupt`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${BOT_ID}/tasks`, scope)).toBe(false);
    expect(threadAccessRouteAllowed("DELETE", `/api/bots/${BOT_ID}/tasks/${EPHEMERAL_ID}`, scope, () => true)).toBe(false);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${EPHEMERAL_ID}/messages`, scope, () => true)).toBe(false);
  });

  it("allows owned ephemeral threads when allowEphemeralThreads=true while fencing unowned and bound deletion", () => {
    const dir = makeTempDir();
    const file = join(dir, "thread-access.json");
    writeFileSync(
      file,
      JSON.stringify({
        tokens: [
          {
            id: "painter",
            tokenHash: hashThreadAccessToken(VALID_TOKEN),
            botId: BOT_ID,
            threadId: THREAD_ID,
            allowFresh: true,
            allowEphemeralThreads: true,
            maxEphemeralThreads: 2,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const registry = new ThreadAccessRegistry(file);
    const scope = registry.authenticate(VALID_TOKEN)!;
    expect(scope.allowEphemeralThreads).toBe(true);
    expect(scope.maxEphemeralThreads).toBe(2);

    const owns = (tid: string) => registry.ownsEphemeralThread(scope.id, tid);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${BOT_ID}/tasks`, scope, owns)).toBe(true);
    expect(threadAccessRouteAllowed("POST", `/api/bots/${OTHER_BOT}/tasks`, scope, owns)).toBe(false);
    // Unowned thread is denied until registered.
    expect(threadAccessRouteAllowed("GET", `/api/threads/${EPHEMERAL_ID}/messages`, scope, owns)).toBe(false);
    expect(threadAccessRouteAllowed("DELETE", `/api/bots/${BOT_ID}/tasks/${EPHEMERAL_ID}`, scope, owns)).toBe(false);
    // Bound main thread can NEVER be deleted even if registered.
    expect(threadAccessRouteAllowed("DELETE", `/api/bots/${BOT_ID}/tasks/${THREAD_ID}`, scope, () => true)).toBe(false);

    registry.registerEphemeralThread(scope.id, EPHEMERAL_ID);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${EPHEMERAL_ID}/messages`, scope, owns)).toBe(true);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${EPHEMERAL_ID}/job`, scope, owns)).toBe(true);
    expect(threadAccessRouteAllowed("POST", `/api/threads/${EPHEMERAL_ID}/messages/m1/file`, scope, owns)).toBe(true);
    expect(threadAccessRouteAllowed("DELETE", `/api/bots/${BOT_ID}/tasks/${EPHEMERAL_ID}`, scope, owns)).toBe(true);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${OTHER_THREAD}/messages`, scope, owns)).toBe(false);

    // SSE frames preserve the actual ephemeral threadId and still drop unowned threads.
    expect(
      sanitizeThreadAccessFrame(
        { kind: "runtime", event: { type: "turn.completed", threadId: EPHEMERAL_ID, turnId: "t-1" } },
        scope,
        owns,
      ),
    ).toEqual({ kind: "runtime", event: { type: "turn.completed", threadId: EPHEMERAL_ID, turnId: "t-1" } });
    expect(
      sanitizeThreadAccessFrame(
        { kind: "message", threadId: EPHEMERAL_ID, message: { id: "m1", role: "bot", kind: "text", text: "done" } },
        scope,
        owns,
      ),
    ).toMatchObject({ kind: "message", threadId: EPHEMERAL_ID, message: { id: "m1", text: "done" } });
    expect(
      sanitizeThreadAccessFrame(
        { kind: "message", threadId: OTHER_THREAD, message: { id: "m2", role: "bot", kind: "text", text: "secret" } },
        scope,
        owns,
      ),
    ).toBeNull();

    registry.unregisterEphemeralThread(scope.id, EPHEMERAL_ID);
    expect(threadAccessRouteAllowed("GET", `/api/threads/${EPHEMERAL_ID}/messages`, scope, owns)).toBe(false);
  });

  it("enforces create/delete/cap/sanitized response on task routes and strict threadId fencing on interrupt", async () => {
    const dir = makeTempDir();
    const file = join(dir, "thread-access.json");
    writeFileSync(
      file,
      JSON.stringify({
        tokens: [
          {
            id: "painter",
            tokenHash: hashThreadAccessToken(VALID_TOKEN),
            botId: BOT_ID,
            threadId: THREAD_ID,
            allowFresh: true,
            allowEphemeralThreads: true,
            maxEphemeralThreads: 2,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const registry = new ThreadAccessRegistry(file);
    const scope = registry.authenticate(VALID_TOKEN)!;

    const tasksList: Array<{ threadId: string; title: string; createdAt: number }> = [
      { threadId: THREAD_ID, title: "Main", createdAt: 1000 },
      { threadId: OTHER_THREAD, title: "Secret Other", createdAt: 1001 },
    ];
    let seq = 0;
    const stopSpy = vi.fn(async () => {});

    const taskDeps = {
      store: {
        bot: (id: string) => (id === BOT_ID ? { id: BOT_ID, threadId: THREAD_ID, tasks: tasksList, modelSelection: {} } : undefined),
        tasks: (id: string) => (id === BOT_ID ? tasksList : []),
        taskByThread: (id: string, tid: string) => (id === BOT_ID ? tasksList.find((t) => t.threadId === tid) : undefined),
        createTask: (_botId: string, title: string | undefined, select: boolean) => {
          expect(select).toBe(false);
          seq += 1;
          const created = { threadId: `eph-${seq}`, title: title ?? "New", createdAt: 2000 + seq };
          tasksList.push(created);
          return created;
        },
        deleteTasks: (_botId: string, ids: string[]) => {
          const deleted: string[] = [];
          for (const tid of ids) {
            const idx = tasksList.findIndex((t) => t.threadId === tid);
            if (idx >= 0) {
              tasksList.splice(idx, 1);
              deleted.push(tid);
            }
          }
          return { bot: { id: BOT_ID, threadId: THREAD_ID, tasks: tasksList }, deleted, missing: [] };
        },
      },
      routines: () => ({ isActiveThread: () => false }),
      coordinator: { cancelDirect: () => {} },
      handoffs: { forget: () => {} },
      skillReview: { dropThread: () => {} },
      threadStarters: { set: () => {} },
      phoneSecretSubmissions: { hasBot: () => false, hasThread: () => false },
      titleRegenerations: new Set<string>(),
      directTurnGenerationByThread: new Map<string, number>(),
      actorKey: () => "thr_painter",
      cloudHome: false,
      desktopManaged: false,
      hostedWorkspace: false,
      hostedFullAccessRefusal: "",
      cloudOwnerSession: () => false,
      cloudThreadRefusal: () => null,
      sharedWorkspaceFullAccessEnabled: () => false,
      threadBusy: () => false,
      clearTurnDigestState: () => {},
      revokeInternalCapabilitiesForThread: () => {},
      settleDirectFollowup: () => {},
      stagedSkillCleanupsForThread: () => [],
      rejectDeletedThreadSkillStages: () => {},
      publicBot: (b: unknown) => b,
      wireTask: (t: unknown) => t,
      threadAccessEphemeral: {
        owns: (gid: string, tid: string) => registry.ownsEphemeralThread(gid, tid),
        register: (gid: string, tid: string) => registry.registerEphemeralThread(gid, tid),
        unregister: (gid: string, tid: string) => registry.unregisterEphemeralThread(gid, tid),
        activeCount: (gid: string, liveIds: ReadonlySet<string>) => registry.activeEphemeralThreads(gid, liveIds).length,
        staleIds: (gid: string) => registry.staleEphemeralThreads(gid),
      },
    } as unknown as TaskRouteDeps;

    const msgDeps = {
      store: {
        bot: (id: string) => (id === BOT_ID ? { id: BOT_ID, threadId: THREAD_ID, tasks: tasksList } : undefined),
        taskByThread: (id: string, tid: string) => (id === BOT_ID ? tasksList.find((t) => t.threadId === tid) : undefined),
      },
      routines: () => null,
      liveTurn: () => "turn-1",
      owners: { stopRefusal: () => null },
      stopThreadForPerson: stopSpy,
      messageSender: () => undefined,
      threadAccessAllowsThread: (sc: ThreadAccessScope, tid: string) => registry.isThreadAllowed(sc, tid),
    } as unknown as BotMessageRouteDeps;

    const base = await serveRoutes(
      [createTaskRoutes(taskDeps), createBotMessageRoutes(msgDeps)],
      makeScopedAuth({ id: scope.id, allowFresh: true, allowEphemeralThreads: true, maxEphemeralThreads: 2 }),
    );

    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Rejects select=true, cwd, approvalMode, projectId, and other bots.
    expect((await post(`/api/bots/${BOT_ID}/tasks`, { select: true })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/tasks`, { cwd: "/tmp" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/tasks`, { approvalMode: "full" })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/tasks`, { projectId: "p1" })).status).toBe(403);
    expect((await post(`/api/bots/${OTHER_BOT}/tasks`, { select: false })).status).toBe(403);

    // Creates up to maxEphemeralThreads=2 with minimal response (no `bot` leak).
    const r1 = await post(`/api/bots/${BOT_ID}/tasks`, { title: "绘图任务", select: false });
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as Record<string, unknown>;
    expect(b1.bot).toBeUndefined();
    expect((b1.task as { threadId: string }).threadId).toBe("eph-1");

    const r2 = await post(`/api/bots/${BOT_ID}/tasks`, { title: "绘图任务", select: false });
    expect(r2.status).toBe(201);

    // 3rd concurrent ephemeral thread hits cap (429).
    const r3 = await post(`/api/bots/${BOT_ID}/tasks`, { title: "绘图任务", select: false });
    expect(r3.status).toBe(429);

    // Interrupt works on owned ephemeral & bound thread, denied on missing threadId or unowned thread.
    expect((await post(`/api/bots/${BOT_ID}/interrupt`, {})).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/interrupt`, { threadId: OTHER_THREAD })).status).toBe(403);
    expect((await post(`/api/bots/${BOT_ID}/interrupt`, { threadId: "eph-1" })).status).toBe(200);
    expect((await post(`/api/bots/${BOT_ID}/interrupt`, { threadId: THREAD_ID })).status).toBe(200);
    expect(stopSpy).toHaveBeenCalledTimes(2);

    // Cannot delete bound main thread or unowned thread.
    expect((await fetch(`${base}/api/bots/${BOT_ID}/tasks/${THREAD_ID}`, { method: "DELETE" })).status).toBe(403);
    expect((await fetch(`${base}/api/bots/${BOT_ID}/tasks/${OTHER_THREAD}`, { method: "DELETE" })).status).toBe(403);

    // Deletes owned ephemeral thread, returns minimal payload, frees slot, revokes access.
    const del1 = await fetch(`${base}/api/bots/${BOT_ID}/tasks/eph-1`, { method: "DELETE" });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ ok: true, deleted: "eph-1" });
    expect((await post(`/api/bots/${BOT_ID}/interrupt`, { threadId: "eph-1" })).status).toBe(403);

    // Slot freed: creating another ephemeral thread succeeds now.
    const r4 = await post(`/api/bots/${BOT_ID}/tasks`, { title: "绘图任务", select: false });
    expect(r4.status).toBe(201);
  });
});

});

describe("thread-access autoApproveTools & trustAsOwner", () => {
  it("parses autoApproveTools and trustAsOwner opt-in safely and tracks active ownerGrantIds", () => {
    const dir = makeTempDir();
    const file = join(dir, "thread-access.json");
    const now = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        tokens: [
          {
            id: "painter-relay",
            botId: BOT_ID,
            threadId: THREAD_ID,
            tokenHash: hashThreadAccessToken(VALID_TOKEN),
            autoApproveTools: ["Generate_Image", "attach_file", "view_file", "generate_image", "bad tool!"],
          },
          {
            id: "owner-sync",
            botId: BOT_ID,
            threadId: THREAD_ID,
            tokenHash: hashThreadAccessToken(ROTATION_TOKEN),
            trustAsOwner: true,
          },
          {
            id: "expired-owner-sync",
            botId: BOT_ID,
            threadId: THREAD_ID,
            tokenHash: hashThreadAccessToken(OTHER_TOKEN),
            trustAsOwner: true,
            expiresAt: now - 10_000,
          },
        ],
      }),
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);

    const registry = new ThreadAccessRegistry(file);
    const painter = registry.authenticate(VALID_TOKEN, now);
    expect(painter?.autoApproveTools).toEqual(["generate_image", "attach_file", "view_file"]);
    expect(painter?.trustAsOwner).toBe(false);

    const ownerSync = registry.authenticate(ROTATION_TOKEN, now);
    expect(ownerSync?.autoApproveTools).toEqual([]);
    expect(ownerSync?.trustAsOwner).toBe(true);

    expect(registry.ownerGrantIds(now)).toEqual(["owner-sync"]);
  });



  it("recognizes trustAsOwner thread-access bearer auth in trustedGrantOwner without trusting default tokens or tickets", () => {
    const trusted = makeScopedAuth({ id: "owner-sync", trustAsOwner: true });
    const regular = makeScopedAuth({ id: "painter-relay", trustAsOwner: false });
    const ticket = { ...trusted, via: "ticket" as const };
    expect(trustedGrantOwner(trusted, false)).toBe(true);
    expect(trustedGrantOwner(regular, true)).toBe(false);
    expect(trustedGrantOwner(ticket, true)).toBe(false);
  });


});
