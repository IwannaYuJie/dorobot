import { afterEach, expect, it, vi } from "vitest";
import { RagStore, type RagDenseQuery } from "./rag-store.ts";

const stores: RagStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

const query: RagDenseQuery = {
  sourceKind: "message", scopeIds: ["a", "b", "a"], queryVector: Float32Array.of(1, 0), limit: 500, minSimilarity: -1,
};
const exact = { ...query, tokens: ["log.ts", "8765", "LOG.TS", "common"] };
function item(i: number, scopeId = "a", chunkIndex = 0) {
  const docKey = "d" + i;
  return {
    draft: {
      chunkId: [scopeId, docKey, chunkIndex].join(":"), sourceKind: "message" as const, scopeId, docKey,
      chunkIndex, chunkHash: String(i), text: "common " + (i % 13 ? "187650" : "log.ts 8765"), label: "user",
      meta: { role: "user" }, docAt: i % 8,
    },
    vector: Float32Array.of(i % 3, 2),
  };
}
function fixture() {
  const store = new RagStore(":memory:");
  stores.push(store);
  for (let i = 0; i < 300; i++) store.upsertDocChunks("message", "a", "d" + i, [item(i)]);
  store.upsertDocChunks("message", "b", "d0", [item(0, "b")]);
  return store;
}

it("yields during cold loading and returns identical scores, stable ties and exact token order", async () => {
  const store = fixture();
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const [dense, literal] = await Promise.all([store.searchDenseAsync(query), store.searchExactTokensAsync(exact)]);
  expect(yielded).toBe(true);
  const reference = fixture();
  expect(dense).toHaveLength(301);
  expect(literal).toHaveLength(25);
  expect(dense).toEqual(reference.searchDense(query));
  expect(literal).toEqual(reference.searchExactTokens(exact));
});

it("yields on both warm scans and preserves exclusions, ranges and limits", async () => {
  const store = fixture();
  const opts = { ...exact, range: { since: 1, until: 6 }, excludeDocKeys: new Set(["d13"]), excludeDocPrefixes: ["d2"], limit: 12 };
  const dense = store.searchDense(opts), literal = store.searchExactTokens(opts);
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock += 10);
  let turns = 0;
  setImmediate(() => turns++);
  expect(await store.searchDenseAsync(opts)).toEqual(dense);
  expect(turns).toBe(1);
  setImmediate(() => turns++);
  expect(await store.searchExactTokensAsync(opts)).toEqual(literal);
  expect(turns).toBe(2);
});

it("updates only the cached document, including normalized vectors, replacements and deletes", async () => {
  const store = fixture();
  const cache = store["scopeCache"];
  expect(cache.size).toBe(0);
  await store.searchDenseAsync(query);
  const chunks = cache.get("message\0a")!;
  const unchanged = chunks[1];
  const next = item(0, "a", 1);
  next.vector.set([3, 4]);
  store.upsertDocChunks("message", "a", "d0", [item(0), next]);
  next.vector.fill(0);
  next.draft.meta.role = "changed";
  expect(cache.get("message\0a")).toBe(chunks);
  expect(chunks[0]).toBe(unchanged);
  const hit = (await store.searchDenseAsync(query)).find(h => h.scopeId === "a" && h.docKey === "d0");
  expect(hit).toMatchObject({ chunkIndex: 1, meta: { role: "user" } });
  expect(hit?.similarity).toBeCloseTo(0.6);
  store.deleteDoc("message", "a", "d0");
  expect(cache.get("message\0a")).toBe(chunks);
  expect(chunks).toHaveLength(299);
  expect((await store.searchExactTokensAsync(exact)).filter(h => h.docKey === "d0").map(h => h.scopeId)).toEqual(["b"]);
});

it("does not publish stale batches over intervening writes or a deleted scope", async () => {
  const store = fixture();
  const pending = store.searchDenseAsync(query);
  store.deleteDoc("message", "a", "d0");
  store.upsertDocChunks("message", "a", "d301", [item(301)]);
  expect(await pending).toEqual(store.searchDense(query));
  const other = fixture();
  const literal = other.searchExactTokensAsync(exact);
  other.deleteScope("message", "a");
  expect((await literal).map(h => h.scopeId)).toEqual(["b"]);
});

it("keeps committed rows and order when an upsert rolls back, and handles empty queries", async () => {
  const store = fixture();
  const before = await store.searchDenseAsync(query);
  expect(() => store.upsertDocChunks("message", "a", "d1", [item(1), item(1)])).toThrow();
  expect(await store.searchDenseAsync(query)).toEqual(before);
  expect(await store.searchDenseAsync({ ...query, limit: 0 })).toEqual([]);
  expect(await store.searchExactTokensAsync({ ...exact, tokens: ["", "x"] })).toEqual([]);
});
