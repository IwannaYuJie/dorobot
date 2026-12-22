import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ragConfig } from "./config.ts";
import { appendMessage, closeMessageDb, getMessageDb, indexableMessagePages, indexMemoryFile, readLiveMemoryFileText, recallTerms, refreshExpiredMemory, setRagDbObserver } from "./message-db.ts";
import { deleteHistoryMessage, patchHistoryMessage } from "./message-mutations.ts";
import { chunkMemoryDocument, chunkMessageRecord, computeChunkHash } from "./rag-chunker.ts";
import { LocalWorkerEmbedder, OpenAIEmbeddingProvider, type RagEmbedder, type RagEmbedderStats } from "./rag-embedder.ts";
import { extractExactTokens, fuseConversationCandidates, fuseMemoryCandidates } from "./rag-hybrid.ts";
import { RagService } from "./rag-service.ts";
import { l2Normalize, RagStore } from "./rag-store.ts";
import { RagSyncCoordinator } from "./rag-sync.ts";
import { buildRecallHybrid } from "./recall.ts";
import { appendMemoryLog, writeMemoryFile, writeMemoryTopic, WORKSPACES_DIR } from "./workspace.ts";

/**
 * Deterministic semantic toy embedder for offline unit tests.
 * Maps semantic topic clusters onto orthogonal basis axes so paraphrases score high (>0.85)
 * while unrelated boilerplate scores low (<0.25).
 */
class TopicAxisEmbedder implements RagEmbedder {
  readonly provider = "local" as const;
  readonly modelId: string;
  private readonly dims: number;
  embedPassagesCalls = 0;
  failNext = false;

  constructor(modelId = "test/topic-axis-v1", dims = 8) {
    this.modelId = modelId;
    this.dims = dims;
  }

  private encode(text: string): Float32Array {
    const v = new Float32Array(this.dims);
    const t = text.toLowerCase();
    // Axis 0: Library catalog
    if (/library|catalog-east|分馆|借阅|书目|图书/.test(t)) v[0] += 3;
    // Axis 1: Travel plans
    if (/travel|trips\.txt|出游|行程|车票|路线/.test(t)) v[1] += 3;
    // Axis 2: Mobile UI bubble layout
    if (/移动端|手机端|气泡|排版|变窄|全宽/.test(t)) v[2] += 3;
    // Axis 3: Port / nginx / reverse proxy
    if (/8080|nginx|反代|域名|端口/.test(t)) v[3] += 3;
    // Axis 4: RAG / vector model boilerplate (distinct from unrelated topics!)
    if (/rag|向量模型|记忆系统/.test(t)) v[4] += 3;
    // Axis 5: Secret / private room
    if (/机密|密码|私密|财务/.test(t)) v[5] += 3;
    // Axis 6: Dinner / casual chat
    if (/晚饭|吃什么|天气/.test(t)) v[6] += 3;
    // Small base bias on last axis so empty/unknown text still yields valid unit vector
    v[this.dims - 1] += 0.25;
    return l2Normalize(v);
  }

  async ensureReady(): Promise<number> {
    return this.dims;
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    if (this.failNext) return null;
    return this.encode(text);
  }

  async embedPassages(texts: readonly string[]): Promise<Array<Float32Array | null>> {
    this.embedPassagesCalls += 1;
    if (this.failNext) return texts.map(() => null);
    return texts.map((t) => this.encode(t));
  }

  isReady(): boolean {
    return !this.failNext;
  }

  dim(): number {
    return this.dims;
  }

  async stats(): Promise<RagEmbedderStats> {
    return { provider: this.provider, modelId: this.modelId, ready: this.isReady(), dim: this.dims };
  }

  async close(): Promise<void> {}
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeMessageDb();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RAG chunker, store, and vector-space lifecycle", () => {
  it("cleans only retired chunks on each open of an existing index", () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-reopen-"));
    const file = join(dir, "memory-rag.db");
    const store = new RagStore(file);
    try {
      store.stats();
      store.close();
      const db = new DatabaseSync(file);
      try {
        const insert = db.prepare(`INSERT INTO rag_chunks
          (chunk_id, source_kind, scope_id, doc_key, chunk_index, chunk_hash, text, label, meta_json, doc_at, embedding, updated_at)
          VALUES (?, ?, 'owner', 'doc', 0, 'hash', ?, 'label', '{}', 1, x'0000803f', 1)`);
        for (const kind of ["team", "memory", "message"]) insert.run(kind, kind, kind);
      } finally {
        db.close();
      }
      for (let round = 0; round < 2; round++) {
        expect(store.stats().byKind).toEqual({ memory: 1, message: 1 });
        store.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chunks markdown by heading while preserving context and skips trivial messages", () => {
    const md = `---\ntitle: 图书管理\naliases: [分馆, 借阅]\n---\n## 借阅规则\n图书借阅使用 catalog-east 和 catalog-west 两个分馆的书目。\n\n## 端口映射\n服务监听 127.0.0.1:8080 并经 nginx 反代。`;
    const chunks = chunkMemoryDocument("bot-1", "memory/library.md", md, 1_700_000_000_000);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.text).toContain("[图书管理 / 借阅规则]");
    expect(chunks[1]!.text).toContain("8080");
    expect(chunks[0]!.chunkHash).toBe(computeChunkHash(chunks[0]!.text));

    expect(chunkMessageRecord({ threadId: "t1", messageId: "m1", at: 1000, role: "user", kind: "text", text: "好的" })).toEqual([]);
    expect(chunkMessageRecord({ threadId: "t1", messageId: "m2", at: 1000, role: "user", kind: "activity", text: "ignored activity payload" })).toEqual([]);
  });

  it("pages by rowid through gaps and yields even when a whole page has no chunks", async () => {
    const dir = makeTempDir("rag-pages-");
    const store = new RagStore(join(dir, "test.db"));
    const sync = new RagSyncCoordinator(store, new TopicAxisEmbedder());
    try {
      const db = getMessageDb();
      const insert = db.prepare("INSERT INTO messages (rowid, thread_id, id, at, role, kind, text, json) VALUES (?, 'paged', ?, 10, 'user', ?, ?, '{}')");
      for (let i = 1; i <= 130; i++) insert.run(i * 3, String(i), i === 65 ? "activity" : "text", i === 130 ? "A long enough final document for indexing" : "ok");
      const seen: string[] = [];
      let yielded = false;
      const result = await sync.runFullSync({
        listMemoryDocs: () => [],
        *listMessagePages() {
          for (const page of indexableMessagePages()) {
            if (seen.length) expect(yielded).toBe(true);
            expect(page.length).toBeLessThanOrEqual(64);
            seen.push(...page.map((msg) => msg.messageId));
            yielded = false;
            setImmediate(() => { yielded = true; });
            yield page;
          }
        },
      });
      expect(result.lastError).toBeUndefined();
      expect(result.state).toBe("done");
      expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => String(i + 1)).filter((id) => id !== "65"));
      expect(store.stats().byKind.message).toBe(1);
    } finally {
      sync.close();
      store.close();
    }
  });

  it("refreshes only changed expiry text once per date, without replaying messages or logs", async () => {
    const dir = makeTempDir("rag-expiry-");
    const rag = new RagService(ragConfig({ memory: { rag: { enabled: true } } }, {}), {
      dbPath: join(dir, "test.db"), embedder: new TopicAxisEmbedder(),
    });
    const expired = "- 2026-12-01 · old note · until 2026-12-21";
    const live = "- 2026-12-01 · keep through today · until 2026-12-22";
    const stat = { mtimeMs: 12, bytes: 123 };
    const listMessagePages = vi.fn(() => []);
    const listMemoryDocs = vi.fn(() => []);
    try {
      for (const [path, text] of [["memory/topic.md", expired + "\n" + live], ["memory/log/1.md", expired], ["memory/archive.md", expired], ["MEMORY.md", live], ["memory/gone.md", expired]]) {
        indexMemoryFile("expiry", path, text, stat);
      }
      const indexed = vi.fn(rag.onMemoryIndexed.bind(rag));
      setRagDbObserver({ onMemoryIndexed: indexed });
      rag.startBackgroundSync({ listMemoryDocs, listMessagePages, refreshExpiredMemory }, 60_000, "2026-12-21");
      rag.checkMemoryDateRollover("2026-12-22");
      rag.checkMemoryDateRollover("2026-12-22");
      indexMemoryFile("expiry", "MEMORY.md", live, stat);
      expect(indexed).toHaveBeenCalledTimes(2);
      expect(indexed).toHaveBeenCalledWith("expiry", "memory/topic.md", live, 12);
      expect(indexed).toHaveBeenCalledWith("expiry", "memory/gone.md", "", 12);
      expect(readLiveMemoryFileText("expiry", "memory/gone.md")).toBeNull();
      expect(readLiveMemoryFileText("expiry", "memory/log/1.md")?.text).toBe(expired);
      expect(listMessagePages).not.toHaveBeenCalled();
      expect(listMemoryDocs).not.toHaveBeenCalled();
    } finally {
      setRagDbObserver(null);
      await rag.close();
    }
  });

  it("deduplicates embeddings by chunk_hash and auto-resets index on model/dimension switch", async () => {
    const dir = makeTempDir("rag-store-");
    const store = new RagStore(join(dir, "memory-rag.db"));
    const embedderA = new TopicAxisEmbedder("local/bge-small-zh", 8);
    const syncA = new RagSyncCoordinator(store, embedderA);

    const sources = {
      listMemoryDocs: () => [
        { botId: "b1", path: "memory/ops.md", text: "图书借阅使用东馆书目 catalog-east", mtimeMs: 1_700_000_000_000 },
      ],
      listMessagePages: () => [],
    };

    const first = await syncA.runFullSync(sources);
    expect(first.state).toBe("done");
    expect(embedderA.embedPassagesCalls).toBe(1);
    expect(store.stats().chunkCount).toBe(1);

    // Second sync with identical content must reuse chunk_hash with zero new inference calls.
    const second = await syncA.runFullSync(sources);
    expect(second.reusedHashHits).toBeGreaterThanOrEqual(1);
    expect(embedderA.embedPassagesCalls).toBe(1);

    // Switching model or dimension must automatically wipe old vectors and rebuild.
    const embedderB = new TopicAxisEmbedder("openai/bge-m3", 12);
    const syncB = new RagSyncCoordinator(store, embedderB);
    const rebuilt = await syncB.runFullSync(sources);
    expect(rebuilt.state).toBe("done");
    expect(store.getVectorSpace()?.modelId).toBe("openai/bge-m3");
    expect(store.getVectorSpace()?.dim).toBe(12);
    expect(store.stats().chunkCount).toBe(1);

    store.close();
  });
});

describe("Hybrid RAG recall, denoising, permissions, and fallback", () => {
  it("recalls semantic paraphrases, preserves exact technical tokens, and suppresses noisy boilerplate", async () => {
    const dir = makeTempDir("rag-hybrid-");
    const botId = `bot-rag-${Date.now()}`;
    const otherBot = `bot-other-${Date.now()}`;
    const threadOwn = `thread-own-${Date.now()}`;
    const threadPrivate = `thread-priv-${Date.now()}`;

    try {
      writeMemoryFile(botId, "# MEMORY\n- Seeded overview about catalog-east\n");
      writeMemoryTopic(botId, "ops.md", "---\ntitle: 书目查询\n---\n图书借阅使用 catalog-east 和 catalog-west。\n");
      writeMemoryTopic(botId, "mobile.md", "---\ntitle: 移动端样式\n---\n修复手机端气泡变窄，改为全宽排版。\n");
      writeMemoryTopic(botId, "exp.md", "- 临时测试密码只今天有效 (until: 2020-01-01)\n- [superseded] 旧端口 7777 已废弃\n");
      appendMemoryLog(botId, "今天的日志：catalog-east 日志不应进入 auto-recall");
      writeMemoryTopic(otherBot, "secret.md", "---\ntitle: 他人机密\n---\n财务机密密码 998877 绝对保密。\n");

      appendMessage(threadOwn, {
        id: "m-own-1",
        at: Date.now() - 3_600_000,
        role: "bot",
        kind: "text",
        text: "示例服务监听 127.0.0.1:8080，经 nginx 反代对外提供服务。",
      });
      appendMessage(threadPrivate, {
        id: "m-priv-1",
        at: Date.now() - 1_800_000,
        role: "bot",
        kind: "text",
        text: "私密房间机密财务密码 998877 不允许跨房间召回。",
      });

      const embedder = new TopicAxisEmbedder();
      const rag = new RagService(ragConfig({ memory: { rag: { enabled: true } } }, {}), {
        dbPath: join(dir, "memory-rag.db"),
        embedder,
      });

      await rag.sync.runFullSync({
        listMemoryDocs: () => [
          { botId, path: "MEMORY.md", text: "Seeded overview about catalog-east", mtimeMs: Date.now() },
          { botId, path: "memory/ops.md", text: "图书借阅使用 catalog-east 和 catalog-west。", mtimeMs: Date.now() },
          { botId, path: "memory/mobile.md", text: "修复手机端气泡变窄，改为全宽排版。", mtimeMs: Date.now() },
          { botId, path: "memory/log/2026-11-21.md", text: "今天的日志：catalog-east 日志不应进入 auto-recall", mtimeMs: Date.now() },
          { botId: otherBot, path: "memory/secret.md", text: "财务机密密码 998877 绝对保密。", mtimeMs: Date.now() },
        ],
        listMessagePages: () => [[
          { threadId: threadOwn, messageId: "m-own-1", at: Date.now() - 3_600_000, role: "bot", kind: "text", text: "示例服务监听 127.0.0.1:8080，经 nginx 反代对外提供服务。" },
          { threadId: threadPrivate, messageId: "m-priv-1", at: Date.now() - 1_800_000, role: "bot", kind: "text", text: "私密房间机密财务密码 998877 不允许跨房间召回。" },
        ]],
      });

      // 1. Paraphrase recall: "哪些分馆支持图书借阅" -> hits ops.md, never MEMORY.md or memory/log/
      const paraphrase = await buildRecallHybrid({
        botId,
        message: "哪些分馆支持图书借阅",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(paraphrase?.text).toContain("memory/ops.md");
      expect(paraphrase?.text).not.toContain("MEMORY.md");
      expect(paraphrase?.text).not.toContain("memory/log/");

      // 2. Exact technical token recall: "8080 端口反代配置" -> hits own conversation
      const exact = await buildRecallHybrid({
        botId,
        message: "8080 端口对应的反代配置是什么",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(exact?.text).toContain("8080");

      // 3. Noisy boilerplate negative queries -> 0 false recalls!
      const noise1 = await buildRecallHybrid({
        botId,
        message: "记忆系统能否采用rag方式检索",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(noise1).toBeNull();

      const noise2 = await buildRecallHybrid({
        botId,
        message: "此处也有合适的向量模型吗",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(noise2).toBeNull();

      // 4. Permission isolation: botId cannot read otherBot's memory or threadPrivate's messages
      const isolation = await buildRecallHybrid({
        botId,
        message: "机密财务密码 998877 是多少",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(isolation).toBeNull();

      // 5. Fault degradation: when embedder fails, transparently falls back to FTS5 without throwing
      embedder.failNext = true;
      const fallback = await buildRecallHybrid({
        botId,
        message: "catalog-east 借阅规则",
        threadIds: [threadOwn],
        label: () => "your main chat",
        author: () => "bot",
      }, rag);
      expect(fallback?.text).toContain("catalog-east");

      await rag.close();
    } finally {
      rmSync(join(WORKSPACES_DIR, botId), { recursive: true, force: true });
      rmSync(join(WORKSPACES_DIR, otherBot), { recursive: true, force: true });
      rmSync(join(DATA_DIR, "messages.db"), { force: true });
    }
  });

  it("extracts exact technical tokens and suppresses generic-only FTS hits when dense is active", () => {
    expect(extractExactTokens("检查 192.0.2.44 和 8080 端口 以及 sample-deploy.sh --check")).toEqual(
      expect.arrayContaining(["192.0.2.44", "8080", "sample-deploy.sh", "--check"]),
    );
    expect(recallTerms("此处也有合适的向量模型吗")).not.toContain("也有");
    expect(recallTerms("能不能改成那种")).not.toContain("那种");

    const memRejected = fuseMemoryCandidates({
      query: "此处也有合适的向量模型吗",
      ftsHits: [{ botId: "b1", file: "memory/models.md", at: 1_700_000_000_000, snippet: "团队 [模型] 分工规则" }],
      denseHits: [],
      docSimilarities: new Map([["b1\0memory/models.md", 0.31]]),
      denseActive: true,
      limit: 4,
    });
    expect(memRejected).toEqual([]);

    const convExactKept = fuseConversationCandidates({
      query: "8080 端口反代",
      ftsHits: [{ threadId: "t1", messageId: "m1", at: 1_700_000_000_000, role: "bot", snippet: "监听 [8080] 端口" }],
      denseHits: [],
      docSimilarities: new Map([["t1\0m1", 0.32]]),
      denseActive: true,
      limit: 4,
    });
    expect(convExactKept).toHaveLength(1);
    expect(convExactKept[0]!.hit.messageId).toBe("m1");

    // Boilerplate-only FTS + moderate dense (< minSimilarity) must NOT trigger false hybrid corroboration
    const falseCorrob = fuseMemoryCandidates({
      query: "此处也有合适的向量模型吗",
      ftsHits: [{ botId: "b1", file: "memory/models.md", at: 1_700_000_000_000, snippet: "团队 [模型] 分工规则" }],
      denseHits: [{
        chunkId: "memory\0b1\0memory/models.md\x000",
        sourceKind: "memory",
        scopeId: "b1",
        docKey: "memory/models.md",
        chunkIndex: 0,
        text: "团队模型分工规则",
        label: "memory/models.md",
        meta: {},
        docAt: 1_700_000_000_000,
        similarity: 0.53,
      }],
      denseActive: true,
      limit: 4,
    });
    expect(falseCorrob).toEqual([]);
  });

  it("supports RagStore.searchExactTokens for dotted IPs and script filenames", () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-exact-"));
    try {
      const store = new RagStore(join(dir, "memory-rag.db"));
      store.ensureVectorSpace({ provider: "local", modelId: "test", dim: 2 });
      store.upsertDocChunks("memory", "", "ops.md", [{
        draft: {
          chunkId: "memory\0\0ops.md\x000",
          sourceKind: "memory",
          scopeId: "",
          docKey: "ops.md",
          chunkIndex: 0,
          chunkHash: "h-ip",
          text: "示例地址为 192.0.2.44，脚本见 sample-deploy.sh",
          label: "演示环境",
          meta: {},
          docAt: 1_700_000_000_000,
        },
        vector: new Float32Array([1, 0]),
      }]);
      const hits = store.searchExactTokens({
        sourceKind: "memory",
        scopeIds: [""],
        tokens: extractExactTokens("192.0.2.44 是干嘛的"),
        queryVector: new Float32Array([0, 1]),
        limit: 5,
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.docKey).toBe("ops.md");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenAI-compatible embedding provider and RAG config", () => {
  it("calls /v1/embeddings with Bearer auth, normalizes vectors, and degrades cleanly on HTTP 429", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }));

    const provider = new OpenAIEmbeddingProvider({
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "sk-test-secret",
      modelId: "BAAI/bge-m3",
      dimensions: 2,
      queryTimeoutMs: 1_000,
      fetchImpl: fetchMock,
    });

    const vec = await provider.embedQuery("测试查询");
    expect(vec).not.toBeNull();
    expect(vec!.length).toBe(2);
    expect(vec![0]).toBeCloseTo(0.6, 5);
    expect(vec![1]).toBeCloseTo(0.8, 5);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.siliconflow.cn/v1/embeddings",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer sk-test-secret" }),
      }),
    );

    const degraded = await provider.embedQuery("第二次请求触发429");
    expect(degraded).toBeNull();
  });

  it("resolves defaults and env overrides for local and openai providers", () => {
    const localDefault = ragConfig({}, {});
    expect(localDefault.enabled).toBe(true);
    expect(localDefault.provider).toBe("local");
    expect(localDefault.model).toBe("Xenova/bge-small-zh-v1.5");

    const remote = ragConfig(
      { memory: { rag: { provider: "openai", baseUrl: "https://api.siliconflow.cn/v1", model: "BAAI/bge-m3" } } },
      { OMB_RAG_API_KEY: "sk-env-key" },
    );
    expect(remote.provider).toBe("openai");
    expect(remote.model).toBe("BAAI/bge-m3");
    expect(remote.apiKey).toBe("sk-env-key");
  });
});

describe("doro.27 P1 hardening regressions (P1-1 through P1-6)", () => {
  it("P1-1: patchHistoryMessage and deleteHistoryMessage fire RAG hooks and live verifier blocks ghost recall", () => {
    const threadId = "t-p1-1-mutations";
    const db = getMessageDb();
    const upserted: Array<{ threadId: string; messageId: string; text: string }> = [];
    const deleted: Array<{ threadId: string; messageIds: readonly string[] }> = [];
    try {
      const m1 = { id: "m1", role: "user" as const, kind: "text" as const, text: "旧敏感信息 secret-token-99", at: 1_700_000_000_000, turnId: "turn-1" };
      const m2 = { id: "m2", role: "bot" as const, kind: "text" as const, text: "已收到 secret-token-99", at: 1_700_000_001_000, turnId: "turn-1", parentId: "m1" };
      appendMessage(threadId, m1);
      appendMessage(threadId, m2);

      const memThread = { messages: [m1, m2], activeLeafId: "m2" };
      const mockStore = {
        threads: new Map([[threadId, memThread]]),
        bots: [],
        groups: [],
      } as never;

      setRagDbObserver({
        onMessageUpserted: (msg) => upserted.push({ threadId: msg.threadId, messageId: msg.messageId, text: msg.text }),
        onMessageDeleted: (tid, ids) => deleted.push({ threadId: tid, messageIds: ids }),
      });

      const patched = patchHistoryMessage(mockStore, db, threadId, "m1", "已经脱敏清理完毕");
      expect(patched).not.toBeNull();
      expect(upserted.some((u) => u.threadId === threadId && u.messageId === "m1" && u.text === "已经脱敏清理完毕")).toBe(true);

      const delRes = deleteHistoryMessage(mockStore, db, threadId, "m2");
      expect(delRes).not.toBeNull();
      expect(deleted.some((d) => d.threadId === threadId && d.messageIds.includes("m2"))).toBe(true);

      // Even if a stale vector chunk remains in memory-rag.db before async sync catches up,
      // verifyLiveMessage drops deleted messages and suppresses stale pre-edit chunks.
      const staleDense = [
        {
          chunkId: "message\0t-p1-1-mutations\0m2\x000",
          sourceKind: "message" as const,
          scopeId: threadId,
          docKey: "m2",
          chunkIndex: 0,
          text: "已收到 secret-token-99",
          label: "bot",
          meta: { role: "bot", kind: "text" },
          docAt: 1_700_000_001_000,
          similarity: 0.94,
        },
        {
          chunkId: "message\0t-p1-1-mutations\0m1\x000",
          sourceKind: "message" as const,
          scopeId: threadId,
          docKey: "m1",
          chunkIndex: 0,
          text: "旧敏感信息 secret-token-99",
          label: "user",
          meta: { role: "user", kind: "text" },
          docAt: 1_700_000_000_000,
          similarity: 0.92,
        },
      ];
      const verifiedConv = fuseConversationCandidates({
        query: "secret-token-99 在哪",
        ftsHits: [],
        denseHits: staleDense,
        exactHits: staleDense,
        denseActive: true,
        limit: 4,
        verifyLiveMessage: (tid, mid) => {
          if (tid === threadId && mid === "m1") return { text: "已经脱敏清理完毕", at: 1_700_000_000_000, role: "user", kind: "text" };
          return null; // m2 deleted
        },
      });
      expect(verifiedConv).toEqual([]);

      // Memory live verification drops deleted/forgotten memory file
      const verifiedMem = fuseMemoryCandidates({
        query: "secret-token-99",
        ftsHits: [],
        denseHits: [{
          chunkId: "memory\0b1\0memory/secret.md\x000",
          sourceKind: "memory",
          scopeId: "b1",
          docKey: "memory/secret.md",
          chunkIndex: 0,
          text: "secret-token-99 机密条目",
          label: "memory/secret.md",
          meta: {},
          docAt: 1_700_000_000_000,
          similarity: 0.95,
        }],
        denseActive: true,
        limit: 4,
        verifyLiveMemory: () => null,
      });
      expect(verifiedMem).toEqual([]);
    } finally {
      setRagDbObserver(null);
      closeMessageDb();
      rmSync(join(DATA_DIR, "messages.db"), { force: true });
    }
  });

  it("P1-2: concurrent delete/forget/edit during runFullSync is never overwritten by stale snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-p1-2-"));
    try {
      const store = new RagStore(join(dir, "memory-rag.db"));
      let releaseSlowBatch!: () => void;
      const slowGate = new Promise<void>((resolve) => { releaseSlowBatch = resolve; });
      let hitSlow = false;
      const slowEmbedder: RagEmbedder = {
        provider: "local",
        modelId: "test/slow-epoch",
        async ensureReady() { return 2; },
        async embedQuery() { return l2Normalize(new Float32Array([1, 0])); },
        async embedPassages(texts) {
          if (!hitSlow) {
            hitSlow = true;
            await slowGate;
          }
          return texts.map(() => l2Normalize(new Float32Array([1, 0])));
        },
        isReady() { return true; },
        dim() { return 2; },
        async stats() { return { provider: "local", modelId: "test/slow-epoch", ready: true, dim: 2 }; },
        async close() {},
      };

      const sync = new RagSyncCoordinator(store, slowEmbedder, { debounceMs: 5 });
      const fullPromise = sync.runFullSync({
        listMemoryDocs: () => [
          { botId: "b1", path: "memory/to-forget.md", text: "即将被遗忘的旧秘密内容，长度足够进入向量切片。", mtimeMs: 100 },
          { botId: "b1", path: "memory/keep.md", text: "保留的正常记忆内容，长度足够进入向量切片。", mtimeMs: 100 },
        ],
        listMessagePages: () => [[
          { threadId: "t1", messageId: "m-del", at: 100, role: "user", kind: "text", text: "并发删除的消息内容，长度足够进入向量切片。" },
        ]],
      });

      // Wait until embedPassages starts and blocks on slowGate
      await new Promise((r) => setTimeout(r, 20));
      // Simulate concurrent forget + message delete + new message creation while fullSync is mid-flight
      sync.deleteMemoryDoc("b1", "memory/to-forget.md");
      sync.deleteMessages("t1", ["m-del"]);
      sync.enqueueMemoryDoc("b1", "memory/brand-new.md", "全量同步期间新增的记忆文档，不应被旧快照剪掉。", 200);

      releaseSlowBatch();
      await fullPromise;
      await sync.flushPending();

      // Deleted memory & message must NOT have been written back by the stale fullSync snapshot
      expect(store.getDocChunkHashes("memory", "b1", "memory/to-forget.md").size).toBe(0);
      expect(store.getDocChunkHashes("message", "t1", "m-del").size).toBe(0);
      // Kept & brand-new docs must exist
      expect(store.getDocChunkHashes("memory", "b1", "memory/keep.md").size).toBeGreaterThan(0);
      expect(store.getDocChunkHashes("memory", "b1", "memory/brand-new.md").size).toBeGreaterThan(0);

      sync.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-3: deletes apply immediately while failed incremental jobs stay queued and index on recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-p1-3-"));
    try {
      const store = new RagStore(join(dir, "memory-rag.db"));
      let healthy = true;
      const flakyEmbedder: RagEmbedder = {
        provider: "local",
        modelId: "test/flaky",
        async ensureReady() { return healthy ? 2 : 0; },
        async embedQuery() { return healthy ? l2Normalize(new Float32Array([1, 0])) : null; },
        async embedPassages(texts) {
          if (!healthy) return texts.map(() => null);
          return texts.map(() => l2Normalize(new Float32Array([1, 0])));
        },
        isReady() { return healthy; },
        dim() { return healthy ? 2 : 0; },
        retryAfterMs() { return healthy ? 0 : 80; },
        async stats() { return { provider: "local", modelId: "test/flaky", ready: healthy, dim: healthy ? 2 : 0 }; },
        async close() {},
      };

      const sync = new RagSyncCoordinator(store, flakyEmbedder, { debounceMs: 5, retryFlushMs: 80 });
      sync.enqueueMemoryDoc("b1", "memory/existing.md", "初始正常写入的文档内容，确保成功入库。", 100);
      await sync.flushPending();
      expect(store.getDocChunkHashes("memory", "b1", "memory/existing.md").size).toBeGreaterThan(0);

      // Now embedder goes down:
      healthy = false;
      // 1) Delete must take effect immediately even while embedder is down
      sync.enqueueMemoryDoc("b1", "memory/existing.md", "", 200);
      expect(store.getDocChunkHashes("memory", "b1", "memory/existing.md").size).toBe(0);

      // 2) New write fails to embed -> MUST remain queued (not lost!)
      sync.enqueueMessage({
        threadId: "t1",
        messageId: "m-retry",
        at: 300,
        role: "user",
        kind: "text",
        text: "在 worker 退避重启期间发出的重要消息，恢复后必须补索引。",
      });
      await sync.flushPending();
      expect(sync.getStatus().pendingJobs).toBe(1);
      expect(store.getDocChunkHashes("message", "t1", "m-retry").size).toBe(0);

      // 3) Embedder recovers -> scheduled retry flush indexes the preserved job automatically
      healthy = true;
      await new Promise((r) => setTimeout(r, 260));
      expect(sync.getStatus().pendingJobs).toBe(0);
      expect(store.getDocChunkHashes("message", "t1", "m-retry").size).toBeGreaterThan(0);

      sync.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-4 & P1-5: watchdog kills hung worker, fast-falls back during backoff, self-heals, and drains >128KB stderr without deadlock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-p1-45-"));
    const flagFile = join(dir, "hang.flag");
    const workerScript = join(dir, "mock-worker.mjs");
    writeFileSync(
      workerScript,
      `
import { existsSync } from "node:fs";
const flagFile = ${JSON.stringify(flagFile)};
const b64 = Buffer.from(new Float32Array([0.6, 0.8]).buffer).toString("base64");
process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.op === "init") {
    // Emit >128KB (>2x OS 64KB pipe buffer) to stderr to prove parent drains stderr without deadlocking
    const line = "warn-from-mock-worker-" + "x".repeat(180) + "\\n";
    for (let i = 0; i < 700; i++) process.stderr.write(line);
    process.send({ id: msg.id, ok: true, dim: 2 });
    return;
  }
  if (msg.op === "embed") {
    if (existsSync(flagFile)) {
      // Simulate wedged native ONNX worker (never responds)
      return;
    }
    process.send({ id: msg.id, ok: true, dim: 2, vectorsBase64: msg.texts.map(() => b64) });
  }
});
`,
      "utf8",
    );

    const stderrLines: string[] = [];
    const embedder = new LocalWorkerEmbedder({
      modelId: "mock/watchdog-test",
      dtype: "q8",
      cacheDir: dir,
      maxThreads: 1,
      queryTimeoutMs: 120,
      initTimeoutMs: 5_000,
      workerPath: workerScript,
      maxConsecutiveTimeouts: 2,
      backoffMs: [250],
      onStderrLine: (line) => stderrLines.push(line),
    });

    try {
      // P1-5: init succeeds despite >128KB stderr flood (no pipe deadlock) and captures stderr
      const dim = await embedder.ensureReady();
      expect(dim).toBe(2);
      expect(embedder.isReady()).toBe(true);
      const firstVec = await embedder.embedQuery("normal query");
      expect(firstVec).not.toBeNull();
      expect(stderrLines.length).toBeGreaterThan(0);
      const st = await embedder.stats();
      expect(st.recentStderr?.length).toBeGreaterThan(0);

      // P1-4: wedge the worker -> 2 consecutive timeouts trip watchdog, kill child, enter backoff
      writeFileSync(flagFile, "1");
      expect(await embedder.embedQuery("hung 1", 80)).toBeNull();
      expect(await embedder.embedQuery("hung 2", 80)).toBeNull();
      expect(embedder.isReady()).toBe(false);
      expect(embedder.retryAfterMs()).toBeGreaterThan(0);

      // During backoff window, embedQuery must return null immediately (0ms fast fallback, not 80ms)
      const t0 = Date.now();
      expect(await embedder.embedQuery("fast fallback", 500)).toBeNull();
      expect(Date.now() - t0).toBeLessThan(40);

      // Un-wedge and wait for backoff window to expire -> worker respawns and self-heals
      rmSync(flagFile, { force: true });
      await new Promise((r) => setTimeout(r, 300));
      const healedDim = await embedder.ensureReady();
      expect(healedDim).toBe(2);
      const healedVec = await embedder.embedQuery("self healed");
      expect(healedVec).not.toBeNull();
    } finally {
      await embedder.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-6: tightens exact-token extraction against years/generic English words and enforces numeric boundaries", () => {
    // High-noise false positives must NOT be extracted as exact bypass tokens
    expect(extractExactTokens("2026年有什么重要记忆")).toEqual([]);
    expect(extractExactTokens("Claude 和 Google Gemini 哪个好用")).toEqual([]);
    expect(extractExactTokens("花了 500 块钱买菜")).toEqual([]);
    expect(extractExactTokens("记忆系统能否采用rag方式检索")).toEqual([]);

    // Genuine technical tokens and contextual ports MUST still be extracted
    expect(extractExactTokens("192.0.2.44 是做什么用的")).toEqual(["192.0.2.44"]);
    expect(extractExactTokens("8080 端口对应的服务和配置")).toEqual(["8080"]);
    expect(extractExactTokens("端口 18080 在跑什么")).toEqual(["18080"]);
    expect(extractExactTokens("sample-deploy.sh --check --rollback")).toEqual(
      expect.arrayContaining(["sample-deploy.sh", "--check", "--rollback"]),
    );
    expect(extractExactTokens("OpenMausBot 的 RagService 架构")).toEqual(
      expect.arrayContaining(["openmausbot", "ragservice"]),
    );

    // Boundary matching in RagStore.searchExactTokens: "8080" must match ":8080" but NOT "180800"
    const dir = mkdtempSync(join(tmpdir(), "rag-p1-6-"));
    try {
      const store = new RagStore(join(dir, "memory-rag.db"));
      store.ensureVectorSpace({ provider: "local", modelId: "test", dim: 2 });
      store.upsertDocChunks("message", "t1", "m-real", [{
        draft: {
          chunkId: "message\0t1\0m-real\x000",
          sourceKind: "message",
          scopeId: "t1",
          docKey: "m-real",
          chunkIndex: 0,
          chunkHash: "h-real",
          text: "示例服务监听 127.0.0.1:8080 提供接口",
          label: "bot",
          meta: {},
          docAt: 100,
        },
        vector: new Float32Array([1, 0]),
      }]);
      store.upsertDocChunks("message", "t1", "m-false", [{
        draft: {
          chunkId: "message\0t1\0m-false\x000",
          sourceKind: "message",
          scopeId: "t1",
          docKey: "m-false",
          chunkIndex: 0,
          chunkHash: "h-false",
          text: "订单编号 180800 已完成归档",
          label: "bot",
          meta: {},
          docAt: 200,
        },
        vector: new Float32Array([1, 0]),
      }]);
      const hits = store.searchExactTokens({
        sourceKind: "message",
        scopeIds: ["t1"],
        tokens: extractExactTokens("8080 端口服务"),
        queryVector: new Float32Array([1, 0]),
        limit: 5,
      });
      expect(hits.map((h) => h.docKey)).toEqual(["m-real"]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
