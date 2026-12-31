import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { invoke } from "../../extensions/quick-phrases/index.ts";
import { QUICK_PHRASES_MAX } from "../../shared/quick-phrases.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createQuickPhraseRoutes } from "./quick-phrases.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

function harness() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-quick-phrases-"));
  dirs.push(dataDir);
  const broadcasts: Array<{ kind: string; at: number }> = [];
  const route = createQuickPhraseRoutes({
    dataDir,
    execute: invoke,
    broadcast: (event) => broadcasts.push(event),
  });

  async function call(method: string, path: string, body?: unknown) {
    let status = 200;
    let payload: unknown;
    const headers: Record<string, string> = {};
    const res = {
      setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
    } as unknown as ServerResponse;
    await route({
      req: {} as IncomingMessage,
      res,
      url: new URL(`http://127.0.0.1${path}`),
      path,
      method,
      auth: { kind: "loopback", scopes: ["admin", "read", "write"] } as never,
      json: (_res: ServerResponse, code: number, data: unknown) => {
        status = code;
        payload = data;
      },
      readBody: async () => body,
    } as never);
    return { status, payload: payload as Record<string, unknown>, headers };
  }

  return { dataDir, broadcasts, call };
}

describe("quick-phrases API routes", () => {
  it("supports full CRUD, reorder, persistence and live broadcast", async () => {
    const h = harness();

    const empty = await h.call("GET", "/api/quick-phrases");
    expect(empty.status).toBe(200);
    expect(empty.payload).toEqual({ phrases: [], max: QUICK_PHRASES_MAX });

    const created1 = await h.call("POST", "/api/quick-phrases", { title: "日报模板", content: "今日进展：\n明日计划：" });
    expect(created1.status).toBe(201);
    const id1 = (created1.payload.phrase as { id: string }).id;

    const created2 = await h.call("POST", "/api/quick-phrases", { content: "请帮我先复核风险再动手。" });
    expect(created2.status).toBe(201);
    const id2 = (created2.payload.phrase as { id: string }).id;
    expect((created2.payload.phrase as { title: string }).title).toBe("请帮我先复核风险再动手。");

    const updated = await h.call("PATCH", `/api/quick-phrases/${id1}`, { title: "周报模板", content: "本周总结：" });
    expect(updated.status).toBe(200);
    expect((updated.payload.phrase as { title: string; content: string }).title).toBe("周报模板");

    const reordered = await h.call("PUT", "/api/quick-phrases/reorder", { ids: [id2, id1] });
    expect(reordered.status).toBe(200);
    expect((reordered.payload.phrases as Array<{ id: string }>).map((p) => p.id)).toEqual([id2, id1]);

    const removed = await h.call("DELETE", `/api/quick-phrases/${id2}`);
    expect(removed.status).toBe(200);
    expect((removed.payload.phrases as Array<{ id: string }>).map((p) => p.id)).toEqual([id1]);

    expect(h.broadcasts.length).toBe(5);
    expect(h.broadcasts.every((b) => b.kind === "quick_phrases.updated")).toBe(true);
  });

  it("enforces empty-content validation, 404 on unknown id, and 50-item cap", async () => {
    const h = harness();
    const bad = await h.call("POST", "/api/quick-phrases", { title: "空内容", content: "   " });
    expect(bad.status).toBe(400);

    const missing = await h.call("DELETE", "/api/quick-phrases/does-not-exist");
    expect(missing.status).toBe(404);

    for (let i = 1; i <= QUICK_PHRASES_MAX; i++) {
      const res = await h.call("POST", "/api/quick-phrases", { title: `P${i}`, content: `Content ${i}` });
      expect(res.status).toBe(201);
    }
    const overflow = await h.call("POST", "/api/quick-phrases", { title: "Over", content: "51st" });
    expect(overflow.status).toBe(400);
    expect(overflow.payload.code).toBe("limit_reached");
  });
});
