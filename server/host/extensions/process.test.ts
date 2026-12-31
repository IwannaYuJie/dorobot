import { getEventListeners } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startExecutor } from "./process.ts";

let dir: string;
let worker: ReturnType<typeof startExecutor>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "process-"));
  const entry = join(dir, "index.ts");
  copyFileSync(join(import.meta.dirname, "../../testing/fake-extension.ts"), entry);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version: "1.0.0" }));
  worker = startExecutor(entry);
});

afterEach(async () => {
  await worker.dispose();
  rmSync(dir, { recursive: true, force: true });
});

it("matches overlapping results, events and cancellation to the right invocation", async () => {
  const controller = new AbortController();
  const ids = new Set<string>();
  const first = worker.invoke("hold", "one", {
    signal: controller.signal, onEvent: event => { ids.add(event.requestId); },
  });
  const second = worker.invoke("hold", "two", { onEvent: event => { ids.add(event.requestId); } });
  await expect(worker.invoke("echo", "third")).resolves.toMatchObject({ input: "third" });
  expect(ids.size).toBe(2);
  controller.abort();
  await expect(first).rejects.toThrow(/Cancelled/);
  expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  await worker.invoke("finish", null);
  await expect(second).resolves.toMatchObject({ input: "two" });
});

it("inherits no host settings and awaits the matching dispose result and exit", async () => {
  expect(await worker.invoke("environment", null)).toEqual([]);
  const pid = worker.pid!;
  expect(await worker.dispose()).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(worker.invoke("echo", null)).rejects.toThrow(/stopped/);
});

it("settles all outstanding requests when the child exits", async () => {
  const calls = [worker.invoke("hold", null), worker.invoke("exit", null)];
  const results = await Promise.allSettled(calls);
  expect(results.map(row => row.status)).toEqual(["rejected", "rejected"]);
  await worker.closed;
  expect(await worker.dispose()).toBe(false);
});
