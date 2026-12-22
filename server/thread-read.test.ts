import { readFileSync } from "node:fs";
import { recallThreadIds } from "./recall.ts";
import { expect, it, vi } from "vitest";
import { threadIndex, withThreadRead } from "./thread-read.ts";
import { RoutineManager } from "./routines.ts";
import { Store } from "./store.ts";

it("never leaks a read pass to other stores, nested calls, exceptions or later tasks", async () => {
  const build = vi.fn((source: number[]) => [...source]);
  const index = threadIndex(build), rows = [1];
  expect(index(rows)).toBeUndefined();
  withThreadRead(() => {
    const first = index(rows);
    expect(index(rows)).toBe(first);
    expect(index([2])).toEqual([2]);
    expect(() => withThreadRead(() => { expect(index(rows)).not.toBe(first); throw Error("stop"); })).toThrow("stop");
    expect(index(rows)).toBe(first);
  });
  expect(build).toHaveBeenCalledTimes(3);
  rows.push(2);
  expect(withThreadRead(() => index(rows))).toEqual([1, 2]);
  expect(await withThreadRead(() => Promise.resolve().then(() => index(rows)))).toBeUndefined();
});

it("keeps original owner order, latest live run, fallback and copies", () => {
  const store = Object.assign(Object.create(Store.prototype) as Store, {
    bots: [{ id: "one", threadId: "main", tasks: [{ threadId: "t" }] }, { id: "two", threadId: "t" }],
  });
  const runs = ["completed", "running", "waiting", "completed"].map((status, i) =>
    ({ status, threadId: "t", id: String(i), attachments: [] }));
  const manager: RoutineManager = Object.assign(Object.create(RoutineManager.prototype), { runs });
  const read = () => manager.runForThread("t");
  const baseline = read();
  withThreadRead(() => {
    expect(store.botByThread("t")?.id).toBe("one");
    expect(store.botByThread("absent")).toBeNull();
    expect(read()).toEqual(baseline);
    expect(read()?.id).toBe("2");
    expect(read()).not.toBe(read());
    expect(manager.runForThread("missing")).toBeNull();
  });
  runs.forEach(row => { row.status = "completed"; });
  expect(withThreadRead(read)?.id).toBe("3");
});

it("keeps autoRecallPrompt visibility checks inside a single synchronous read before hybrid retrieval", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const prompt = source.slice(source.indexOf("async function autoRecallPrompt(")).split("await buildRecallHybrid(")[0]!;
  expect(prompt).toMatch(/opts\.conversations\s*\? withThreadRead\(\(\) => recallThreadIds\(bot, roomByThread\)\.filter\(/);
  expect(prompt).toContain("id !== threadId && canRecall(id) && threadReadableFrom(threadId)(id) && outsideLineage.mayReach(id, threadId)");
  const bot = { id: "bot", threadId: "here", tasks: [{ threadId: "allowed" }, { threadId: "hidden" }] };
  const build = vi.fn(() => new Set(["allowed", "room"]));
  const visible = threadIndex(build);
  const ids = withThreadRead(() => recallThreadIds(bot, new Map([["room", {}]])).filter(id => id !== "here" && visible(bot)!.has(id)));
  expect(ids).toEqual(["allowed", "room"]);
  expect(build).toHaveBeenCalledTimes(1);
  expect(visible(bot)).toBeUndefined();
});
