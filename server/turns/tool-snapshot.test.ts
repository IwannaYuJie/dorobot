import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";

import type { AppConfig } from "../config.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import { createExtensionRuntime } from "../host/extensions/runtime.ts";
import { createMcpServersHost } from "../host/mcp-servers-host.ts";
import { createBookmarkData, createStickerData, createTaskBoardData } from "../host/tool-data.ts";
import { AppConnections } from "../mcp-app-connections.ts";
import { createStickerRoutes } from "../routes/stickers.ts";
import type { RouteContext } from "../routes/table.ts";
import { projectStickerText } from "../sticker-chat.ts";
import { searchStickers } from "../sticker-search.ts";
import { startFakeHttpMcp, type FakeHttpMcpOptions } from "../testing/fake-http-mcp-server.ts";
import { createToolSnapshot } from "./tool-snapshot.ts";

const bot = { id: "iris", name: "Iris" };
const read = { name: "read_notes", arguments: {} };
const answer = (text: string) => ({ content: [{ type: "text", text }] });

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "tool-turn-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(mcpServers: Record<string, unknown>) {
  const host = createMcpServersHost({
    dataDir: directory(), cfg: () => ({ mcpServers } as AppConfig), bots: () => [bot],
    startsServers: () => true, boxed: () => false, persist() {}, tell() {},
    policy: ({ excluded: _, ...allowed }) => allowed,
  });
  const connections = new AppConnections();
  onTestFinished(() => connections.closeAll());
  return { snapshot: () => host.snapshot(bot), connections, signal: AbortSignal.timeout(5000) };
}

function command(env: Record<string, string> = {}) {
  return { command: process.execPath, args: [join(import.meta.dirname, "../testing/fake-mcp-server.ts")], env, enabled: true };
}

async function remote(options: FakeHttpMcpOptions = {}) {
  const http = await startFakeHttpMcp({ tools: [{ name: read.name }], ...options });
  onTestFinished(() => http.close());
  return { http, server: { type: "http", url: http.url, headers: {}, enabled: true } };
}

function delayedCall() {
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const answered = new Promise<void>(resolve => { finish = resolve; });
  const options: FakeHttpMcpOptions = {
    callDelayMs: 80, guard: "tools/call", acceptBearer: () => { start(); return true; },
    callResult: params => { finish(); return params; },
  };
  return { started, answered, options };
}

it("pins the permitted command and URL specs without sharing mutable credentials or arguments", () => {
  const notes = command({ SAMPLE: "old" });
  const wiki = { type: "http", url: "https://example.test/mcp", headers: { sample: "one" }, enabled: true };
  const { snapshot } = setup({ notes, wiki, excluded: command(), other: { ...command(), bot: "paul" } });
  const old = snapshot();
  const copy = old.servers;
  if ("command" in copy.notes!) copy.notes.args.length = 0;
  notes.env.SAMPLE = "new";
  wiki.headers.sample = "two";
  expect(Object.keys(old.servers)).toEqual(["notes", "wiki"]);
  expect(old.servers.notes).toMatchObject({ args: notes.args, env: { SAMPLE: "old" } });
  expect(old.servers.wiki).toMatchObject({ headers: { sample: "one" } });
  expect(snapshot().servers.wiki).toMatchObject({ headers: { sample: "two" } });
});

it("keeps a pending command on the original process across replacement and one-step rollback", async () => {
  const dir = directory();
  function version(tag: string) {
    const file = join(dir, tag);
    writeFileSync(file, tag);
    return command({ FAKE_MCP_DESCRIPTION: tag, FAKE_MCP_RESULT_FILE: file });
  }
  const versions = { notes: version("first") };
  const original = versions.notes;
  const { snapshot, connections, signal } = setup(versions);
  const old = snapshot();
  expect(await old.tools(connections, "notes", signal)).toMatchObject([{ description: "first" }]);
  const first = old.call(connections, "notes", read, signal);
  versions.notes = version("second");
  const next = snapshot();
  expect(await next.tools(connections, "notes", signal)).toMatchObject([{ description: "second" }]);
  const second = next.call(connections, "notes", read, signal);
  versions.notes = original;
  const restored = snapshot();
  expect(await Promise.all([first, second, restored.call(connections, "notes", read, signal)]))
    .toEqual([answer("first"), answer("second"), answer("first")]);
  expect(connections.size).toBe(2);
});

it("lets a started HTTP call finish after disable and still discovers the command tool", async () => {
  const slow = delayedCall();
  const { server, http } = await remote(slow.options);
  const { snapshot, connections, signal } = setup({ wiki: server, notes: command() });
  const pending = snapshot().call(connections, "wiki", read, signal);
  await slow.started;
  server.enabled = false;
  const next = snapshot();
  expect(Object.keys(next.servers)).toEqual(["notes"]);
  await expect(next.call(connections, "wiki", read, signal)).rejects.toThrow(/unavailable/);
  expect(await next.tools(connections, "notes", signal)).toMatchObject([{ name: read.name }]);
  expect(await pending).toEqual(read);
  expect(http.calls).toEqual([read]);
});

it("keeps the discovered list for this turn when the HTTP server announces a new catalog", async () => {
  const { http, server } = await remote({ listChangedOnCall: true });
  const { snapshot, connections, signal } = setup({ wiki: server });
  const old = snapshot();
  const tools = await old.tools(connections, "wiki", signal);
  tools[0]!.name = "changed_by_consumer";
  http.setTools([{ name: "next" }]);
  await old.call(connections, "wiki", read, signal);
  expect(await old.tools(connections, "wiki", signal)).toEqual([{ name: read.name }]);
  expect(await snapshot().tools(connections, "wiki", signal)).toEqual([{ name: "next" }]);
  expect(http.toolsLists).toBe(2);
});

it("cancels just one HTTP call and discards its late reply while the next turn uses the same name", async () => {
  const slow = delayedCall();
  const { http, server } = await remote(slow.options);
  const { snapshot, connections, signal } = setup({ wiki: server });
  const stop = new AbortController();
  const old = snapshot().call(connections, "wiki", read, stop.signal);
  await slow.started;
  stop.abort();
  await expect(old).rejects.toThrow(/abort/i);
  const params = { ...read, arguments: { turn: 2 } };
  const next = snapshot().call(connections, "wiki", params, signal);
  await slow.answered;
  expect(await next).toEqual(params);
  expect(http.calls).toEqual([read, params]);
});

it("isolates a failed tool from a sibling on the same server and from other servers", async () => {
  const { server } = await remote({
    tools: [{ name: "broken" }, { name: read.name }],
    callError: params => (params as { name: string }).name === "broken" ? { code: -32001, message: "fixture failed" } : undefined,
  });
  const { connections, snapshot, signal } = setup({ wiki: server, notes: command() });
  const turn = snapshot();
  await expect(turn.call(connections, "wiki", { name: "broken" }, signal)).rejects.toThrow(/fixture failed/);
  expect(await turn.call(connections, "wiki", read, signal)).toEqual(answer("remote execution recorded"));
  expect(await turn.call(connections, "notes", read, signal)).toEqual(answer("Fixture notes read through MCP."));
});

it("does not deliver an answer from a transport that ignored cancellation", async () => {
  const stop = new AbortController();
  const turn = createToolSnapshot({ local: command() });
  const transport = { tools: async () => [], request: async () => { stop.abort(); return "late"; } };
  await expect(turn.call(transport, "local", read, stop.signal)).rejects.toThrow(/abort/i);
});

function database() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  return db;
}

it("keeps bookmark and board changes on the host without any installed extension", () => {
  const db = database();
  const bookmarks = createBookmarkData(() => db);
  const board = createTaskBoardData(() => db);
  const mark = bookmarks().create({ threadId: "t", botId: "b", isGroup: false, targetKind: "quote", quoteExact: "sample" });
  bookmarks().update(mark.id, { note: "saved" });
  expect(bookmarks().list("t")).toMatchObject([{ note: "saved" }]);
  expect(bookmarks().query({ isThreadVisible: () => false }).items).toEqual([]);
  const row = board.open().upsert({ kind: "manual", customTitle: "sample" });
  expect(board.open().get(row.id)?.customTitle).toBe("sample");
  expect(board.open().delete(row.id)).toBe(true);
  expect(bookmarks().get(mark.id)?.note).toBe("saved");
});

it("sends only candidate IDs and match features to search, keeping the text and files on the host", async () => {
  const dir = directory();
  const db = database();
  const storage = createStickerData(() => db, dir, {
    current: () => "1.0.0",
    async invoke(id, method, input) {
      expect([id, method]).toEqual(["sticker-search", "search"]);
      expect(input).toEqual([{
        id: "sample", emotionMatch: false, labelMatch: 1, contextScore: 1, semanticScore: 0, personaMatch: false,
      }]);
      return ["sample"];
    },
  });
  const row = {
    id: "sample", packId: "pack", filename: "cat.png", mime: "image/png", ext: "png", bytes: 1,
    sha256: "digest", keywords: "happy", url: "/api/stickers/files/pack/sample.png", createdAt: 1, updatedAt: 1,
  };
  const options = { label: "happy", userText: "private context happy" };
  expect(await storage.search([row], options)).toBe(row);
  expect(await createStickerData(() => db, dir).search([row], options)).toBe(row);
  expect(await storage.search([row], { label: "unrelated" })).toBeUndefined();
});

it("drains the real search process and keeps archived sticker history and image bytes after removal", async () => {
  const dir = directory();
  const db = database();
  const key = { kind: "executor", id: "sticker-search", version: "1.0.0" } as const;
  const root = join(dir, "extensions");
  const catalog = createExtensionCatalog(root, probeEntry);
  const runtime = createExtensionRuntime(root);
  onTestFinished(() => runtime.close());
  execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", key.id, "--out", dir]);
  catalog.stage(join(dir, key.id, key.version), key);
  await runtime.activate(key.id, key.version);
  const storage = createStickerData(() => db, dir, runtime);
  const host = storage.open();
  const pack = host.createPack({ name: "Sample" });
  const buffer = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
  const { sticker } = host.create({ packId: pack.id, filename: "sample.png", buffer, keywords: "happy" });
  const rows = host.list();
  const options = { label: "happy" };
  const pending = storage.search(rows, options);
  const [{ pid }] = runtime.status();
  runtime.disable(key.id);
  expect(await pending).toEqual(searchStickers(db, rows, options));
  await runtime.idle();
  expect(() => process.kill(pid!, 0)).toThrow();
  expect(await storage.search(rows, options)).toBeUndefined();
  catalog.uninstall(key);
  host.delete(sticker.id);
  expect(host.list()).toEqual([]);
  expect(host.list({ includeArchived: true })).toMatchObject([{ id: sticker.id }]);
  expect(projectStickerText(db, `{{sticker:${sticker.id}}}`)).toContain("happy");
  const route = createStickerRoutes({
    toolData: storage, db: () => { throw new Error("unexpected database access"); },
    dataDir: dir, attachmentsDir: dir, config: () => ({ stickersEnabled: false } as AppConfig), broadcast() {},
  });
  const seen: unknown[] = [];
  await route({
    method: "GET", path: sticker.url,
    res: { writeHead: (status: number) => seen.push(status), end: (bytes: Buffer) => seen.push(bytes) },
  } as unknown as RouteContext);
  expect(seen).toEqual([200, buffer]);
});
