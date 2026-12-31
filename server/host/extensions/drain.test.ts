import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { serverShutdown } from "../../boot/lifecycle.ts";
import { createExtensionRuntime } from "./runtime.ts";

const id = "sample", first = "1.0.0", next = "1.0.1";
let root: string;
let runtime: ReturnType<typeof createExtensionRuntime>;
let entries: Record<string, string>;

function stage(version: string, broken = false, name = id) {
  const dir = join(root, "source", name, version);
  mkdirSync(dir, { recursive: true });
  const manifest = { kind: "executor", id: name, version, hostApi: { min: 1, max: 1 }, entry: "index.ts" };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  const entry = join(dir, manifest.entry);
  if (broken) writeFileSync(entry, "process.exit(12);");
  else copyFileSync(join(import.meta.dirname, "../../testing/fake-extension.ts"), entry);
  return runtime.stage(dir, name, version).entry;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function delayed(version: string) {
  const started = deferred();
  const result = runtime.invoke(id, "delayed", version, { onEvent: started.resolve });
  await started.promise;
  const pid = runtime.status().find(row => row.version === version)!.pid!;
  const finish = () => writeFileSync(join(dirname(entries[version]), "finish"), "");
  return { result, finish, pid };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "drain-"));
  runtime = createExtensionRuntime(root);
  entries = { [first]: stage(first), [next]: stage(next) };
  await runtime.activate(id, first);
});
afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

it("starts on demand, switches new calls and drains both versions across rollback and disable", async () => {
  expect(runtime.status()).toEqual([]);
  const old = await delayed(first);
  await runtime.activate(id, next);
  const newer = await delayed(next);
  expect(old.pid).not.toBe(newer.pid);
  expect(runtime.status().map(row => row.version)).toEqual([first, next]);
  await expect(runtime.invoke(id, "echo", null)).resolves.toMatchObject({ version: next, pid: newer.pid });
  await runtime.rollback(id, first);
  await expect(runtime.invoke(id, "echo", null)).resolves.toMatchObject({ version: first, pid: old.pid });
  runtime.disable(id);
  await expect(runtime.invoke(id, "echo", null)).rejects.toThrow(/disabled/);
  newer.finish();
  await expect(newer.result).resolves.toMatchObject({ version: next });
  old.finish();
  await expect(old.result).resolves.toMatchObject({ version: first });
  await runtime.idle();
  for (const pid of [old.pid, newer.pid]) expect(() => process.kill(pid, 0)).toThrow();
  expect(runtime.status()).toEqual([]);
});

it("retains the old child separately for event handling and pending receipts after the answer", async () => {
  const event = deferred(), receipt = deferred();
  const seen: string[] = [];
  await runtime.invoke(id, "notify", null, {
    onEvent: message => {
      seen.push(message.type);
      return message.type === "event" ? event.promise : receipt.promise;
    },
  });
  expect(seen).toEqual(["event", "receipt"]);
  await runtime.activate(id, next);
  const [{ pid, refs }] = runtime.status();
  expect(refs).toBe(2);
  event.resolve();
  await expect(runtime.invoke(id, "echo", null)).resolves.toMatchObject({ version: next });
  expect(runtime.status()).toEqual([{ pid, refs: 1, id, version: first }]);
  expect(process.kill(pid!, 0)).toBe(true);
  receipt.resolve();
  await runtime.idle();
  expect(() => process.kill(pid!, 0)).toThrow();
});

it("leaves the selected version intact on startup failure and isolates an exit from another conversation", async () => {
  const saved = readFileSync(join(root, "active.json"));
  stage("1.0.2", true);
  await expect(runtime.activate(id, "1.0.2")).rejects.toThrow(/exited/);
  expect(readFileSync(join(root, "active.json"))).toEqual(saved);
  expect(runtime.current(id)).toEqual(first);
  stage(first, false, "chat");
  await runtime.activate("chat", first);
  const chat = runtime.invoke("chat", "echo", "hello");
  await expect(runtime.invoke(id, "exit", null)).rejects.toThrow(/exited/);
  await expect(chat).resolves.toMatchObject({ input: "hello" });
  await expect(runtime.invoke(id, "echo", "again")).resolves.toMatchObject({ version: first });
  await runtime.idle();
  expect(runtime.status()).toEqual([]);
});

it("does not re-enable a disabled extension when a concurrent probe returns", async () => {
  const change = runtime.activate(id, next);
  runtime.disable(id);
  await expect(change).rejects.toThrow(/selection changed/);
  expect(runtime.current(id)).toBeUndefined();
});

it("drains before the canonical flush and database shutdown", async () => {
  const call = await delayed(first);
  const exit = deferred(), closing = deferred();
  const order: string[] = [];
  const shutdown = serverShutdown({
    cleanup: [() => { order.push("cleanup"); }],
    closeExtensions: async () => {
      closing.resolve();
      await runtime.close();
      order.push("drained");
    },
    flushWithin: async () => { order.push("flush"); return true; },
    closeSessions: () => order.push("sessions"), closeMessageDb: () => order.push("db"),
    disposeOAuth: () => order.push("oauth"), release: () => order.push("release"),
    restarting: () => false, exit: code => { order.push("exit " + code); exit.resolve(); },
  });
  shutdown();
  await closing.promise;
  await expect(runtime.invoke(id, "echo", null)).rejects.toThrow(/closing/);
  expect(order).toEqual(["cleanup"]);
  call.finish();
  await expect(call.result).resolves.toMatchObject({ version: first });
  await exit.promise;
  expect(order).toEqual(["cleanup", "drained", "flush", "sessions", "db", "oauth", "release", "exit 0"]);
  expect(() => process.kill(call.pid, 0)).toThrow();
});
