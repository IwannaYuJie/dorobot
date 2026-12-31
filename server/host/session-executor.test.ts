import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BrowserRuntime, browserRuntimeEnv } from "../browser-runtime.ts";
import { SharedComputerControl } from "../shared-computer-control.ts";
import { TurnResources } from "../turn-resources.ts";
import { createExtensionCatalog, probeEntry } from "./extensions/catalog.ts";
import { createSessionExecutor, type Session, type SessionExecutor } from "./session-executor.ts";

const dir = mkdtempSync(join(tmpdir(), "session-executor-"));
const root = join(dir, "extensions");
const catalog = createExtensionCatalog(root, probeEntry);
const ids = ["browser-session", "view-transport"] as const;
const key = (id: string, version = "1.0.0") => ({ kind: "executor" as const, id, version });
const browser = "browser:work", screen = "computer:host";
const first = { threadId: "one", generation: "a" }, next = { threadId: "two", generation: "b" };
const picture = { png: "/9j/AA==", format: "jpeg" };

let resources: TurnResources;
let sessions: SessionExecutor;
let control: SharedComputerControl;
let runtime: BrowserRuntime;

beforeAll(() => {
  for (const id of ids) {
    execFileSync(process.execPath, ["scripts/build-doro-executor.mjs", id, "--out", dir]);
    const built = join(dir, id, "1.0.0");
    const manifest = JSON.parse(readFileSync(join(built, "manifest.json"), "utf8"));
    catalog.stage(built, key(id));
    const candidate = join(dir, id, "1.0.1");
    cpSync(built, candidate, { recursive: true });
    writeFileSync(join(candidate, "manifest.json"), JSON.stringify({ ...manifest, version: "1.0.1" }));
    appendFileSync(join(candidate, manifest.entry), `
      import { writeFileSync as markStarted } from "node:fs";
      if (process.send) markStarted(${JSON.stringify(join(dir, id))} + "/" + process.pid, import.meta.url);
    `);
    catalog.stage(candidate, key(id, "1.0.1"));
  }
});

beforeEach(async () => {
  resources = new TurnResources();
  sessions = createSessionExecutor(root, resources);
  control = new SharedComputerControl(resources, undefined, sessions);
  runtime = new BrowserRuntime();
  for (const id of ids) await catalog.activate(key(id));
});

afterEach(async () => {
  vi.useRealTimers();
  control.close();
  await runtime.closeAll();
  await sessions.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function open(resource: string, owner = first) {
  expect(resources.claim(resource, owner)).toBe(true);
  return sessions.open(resource, owner);
}

const engine = `
let page = "blank";
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  if (params?.arguments?.page) page = params.arguments.page;
  const result = method === "initialize" ? { protocolVersion: "2024-11-05" }
    : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { properties: { session: {}, page: {} } } }] }
    : { content: [{ type: "text", text: page }], pid: process.pid, args: params.arguments,
        structuredContent: {}, home: process.env.HOME, extra: process.env.EXTRA };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`;
const spec = (executor: Session) => ({
  command: process.execPath, args: ["-e", engine], env: { HOME: dir, EXTRA: undefined }, executor,
});
const call = (executor: Session, page?: string) => runtime.agentRpc("work", spec(executor), "tools/call", {
  name: "echo", arguments: { session: "other", ...(page && { page }) },
}) as Promise<{ pid: number; content: { text: string }[] }>;

it("keeps the original native window and worker through activation and switches only after release", async () => {
  const old = open(browser);
  const list = await runtime.agentRpc("work", spec(old), "tools/list", {}) as { tools: { inputSchema: { properties: object } }[] };
  expect(list.tools[0].inputSchema.properties).toEqual({ page: {} });
  const before = await call(old, "draft");
  expect(before).toMatchObject({ home: dir, args: { page: "draft" }, content: [{ text: "draft" }] });
  expect(before).not.toHaveProperty("structuredContent");
  expect(before).not.toHaveProperty("extra");
  await catalog.activate(key("browser-session", "1.0.1"));
  expect(open(browser, { ...first })).toBe(old);
  expect(old.version).toBe("1.0.0");
  expect(resources.claim(browser, next)).toBe(false);
  expect(() => sessions.open(browser, next)).toThrow(/does not own/);
  expect(await call(old)).toMatchObject({ pid: before.pid, content: [{ text: "draft" }] });
  await old.release();
  const replacement = open(browser, next);
  expect(replacement.version).toBe("1.0.1");
  expect(replacement.pid).not.toBe(old.pid);
  await expect(call(old, "stale")).rejects.toThrow(/released/);
  expect(await call(replacement)).toMatchObject({ pid: before.pid, content: [{ text: "draft" }] });
  expect(readFileSync(join(dir, "browser-session", String(replacement.pid)), "utf8")).toContain("/1.0.1/");
});

it("allows the original person to continue across a tool update and a view reconnect", async () => {
  const old = open(browser);
  const { pid } = await call(old, "form");
  const stop = runtime.watch("work", spec(old));
  await runtime.take("work", "operator");
  await catalog.activate(key("browser-session", "1.0.1"));
  stop();
  const disconnect = runtime.watch("work", spec(old));
  expect(runtime.canControl("work", "operator")).toBe(true);
  await expect(call(old)).rejects.toThrow(/paused/);
  await expect(runtime.withHumanAction("work", "operator", async () => "typed")).resolves.toBe("typed");
  runtime.release("work", "operator");
  expect(await call(old)).toMatchObject({ pid, content: [{ text: "form" }] });
  disconnect();
});

it("keeps the same lent screen and frame sequence on heartbeat, then starts the selected transport", async () => {
  expect(control.acquire("loan")).toBeUndefined();
  const lease = resources.holder(screen)!;
  const old = sessions.open(screen, lease);
  expect(await control.frame("loan", picture)).toEqual({ type: "frame", seq: 1, data: picture.png, format: "jpeg" });
  await catalog.activate(key("view-transport", "1.0.1"));
  control.renew("loan");
  expect(control.acquire("loan")).toBeUndefined();
  expect(sessions.open(screen, lease)).toBe(old);
  expect(resources.claim(screen, next)).toBe(false);
  expect(await control.frame("loan", picture)).toMatchObject({ seq: 2 });
  control.release("loan");
  await old.closed;
  expect(control.acquire("new")).toBeUndefined();
  const current = sessions.open(screen, resources.holder(screen)!);
  expect(current.version).toBe("1.0.1");
  expect(await control.frame("new", picture)).toMatchObject({ seq: 1 });
  expect(readFileSync(join(dir, "view-transport", String(current.pid)), "utf8")).toContain("/1.0.1/");
  expect(() => control.frame("loan", picture)).toThrow(/No active/);
});

it("uses the host queue, lets a stopped waiter leave and never lets a later claim skip the front", async () => {
  const old = open(screen);
  const last = { threadId: "three", generation: "c" };
  expect(resources.startWaiting(screen, next)).toBe(1);
  expect(resources.startWaiting(screen, last)).toBe(2);
  await catalog.activate(key("view-transport", "1.0.1"));
  expect(control.acquire("loan")).toContain("Another bot");
  expect(resources.claim(screen, next)).toBe(false);
  resources.stopWaiting(screen, next);
  expect(resources.waitPosition(screen, last)).toBe(1);
  expect(await old.invoke("frame", picture)).toMatchObject({ seq: 1 });
  const independent = open(browser);
  sessions.release(first, screen);
  expect(open(browser)).toBe(independent);
  expect(resources.claim(screen, next)).toBe(false);
  const selected = open(screen, last);
  expect(selected.version).toBe("1.0.1");
  await old.closed;
  expect(resources.owns(screen, last)).toBe(true);
  await expect(old.invoke("frame", picture)).rejects.toThrow(/released/);
});

it("releases just the crashed executor's resource, including when the same turn owns another one", async () => {
  const view = open(screen);
  const live = open(browser);
  const other = open("computer:vm:other", next);
  const { pid } = await call(live, "unsaved");
  await view.invoke("frame", picture);
  await catalog.activate(key("view-transport", "1.0.1"));
  process.kill(view.pid!, "SIGKILL");
  await view.closed;
  expect(resources.free(screen)).toBe(true);
  expect(resources.owns(browser, first)).toBe(true);
  expect(await call(live)).toMatchObject({ pid, content: [{ text: "unsaved" }] });
  expect(await other.invoke("frame", picture)).toMatchObject({ seq: 1 });
  const reconnect = open(screen);
  expect(reconnect.version).toBe("1.0.1");
  await view.release();
  expect(resources.owns(screen, first)).toBe(true);
  expect(await reconnect.invoke("frame", picture)).toMatchObject({ seq: 1 });
});

it("cancels a queued browser call on stop without repeating a dispatched action", async () => {
  let notify!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const finish = new Promise<void>(resolve => { resume = resolve; });
  const relayCommand = vi.fn(async () => {
    notify();
    await finish;
    return { success: true, data: {} };
  });
  runtime = new BrowserRuntime({ relayCommand });
  const old = open(browser);
  const hover = () => runtime.agentRpc("work", spec(old), "tools/call", { name: "agent_browser_hover", arguments: { selector: "@e1" } });
  const active = hover();
  await started;
  const queued = hover();
  await catalog.activate(key("browser-session", "1.0.1"));
  const other = open(screen, next);
  expect(await other.invoke("frame", picture)).toMatchObject({ seq: 1 });
  sessions.release(first);
  resume();
  const results = await Promise.allSettled([active, queued]);
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
  expect(relayCommand).toHaveBeenCalledTimes(1);
  expect(open(browser, next).version).toBe("1.0.1");
});

it("drops a crashed screen lease and ignores its old timer when the same borrower reconnects", async () => {
  control.acquire("loan");
  const old = sessions.open(screen, resources.holder(screen)!);
  await control.frame("loan", picture);
  process.kill(old.pid!, "SIGKILL");
  await old.closed;
  expect(resources.free(screen)).toBe(true);
  vi.useFakeTimers();
  control.acquire("loan");
  vi.advanceTimersByTime(30_000);
  control.renew("loan");
  vi.advanceTimersByTime(10_001);
  expect(resources.free(screen)).toBe(false);
  vi.advanceTimersByTime(30_000);
  expect(resources.free(screen)).toBe(true);
});

it("rolls back the candidate without changing either open version, then reopens on the original", async () => {
  const original = open(screen);
  await catalog.activate(key("view-transport", "1.0.1"));
  const candidate = open("computer:vm:other", next);
  expect(candidate.version).toBe("1.0.1");
  for (const view of [original, candidate]) expect(await view.invoke("frame", picture)).toMatchObject({ seq: 1 });
  await catalog.rollback(key("view-transport"));
  expect(open(screen)).toBe(original);
  expect(open("computer:vm:other", next)).toBe(candidate);
  for (const view of [original, candidate]) expect(await view.invoke("frame", picture)).toMatchObject({ seq: 2 });
  await candidate.release();
  const reopened = open("computer:vm:other", next);
  expect(reopened.version).toBe("1.0.0");
  expect(await reopened.invoke("frame", picture)).toMatchObject({ seq: 1 });
});

it("does not reassign another resource or leave a lease behind if opening the transport fails", () => {
  resources.claim(browser, first);
  catalog.disable("executor", "view-transport");
  expect(() => control.acquire("loan")).toThrow(/disabled/);
  expect(resources.free(screen)).toBe(true);
  expect(resources.owns(browser, first)).toBe(true);
});

it("reconnects after a browser worker exit without reopening the page, including across rollback", async () => {
  const old = open(browser);
  const { pid } = await call(old, "unsaved");
  await catalog.activate(key("browser-session", "1.0.1"));
  process.kill(old.pid!, "SIGKILL");
  await old.closed;
  expect(resources.free(browser)).toBe(true);
  const live = open(browser);
  expect(live.version).toBe("1.0.1");
  expect(await call(live)).toMatchObject({ pid, content: [{ text: "unsaved" }] });
  await catalog.rollback(key("browser-session"));
  expect(open(browser)).toBe(live);
  expect(await call(live, "more")).toMatchObject({ pid, content: [{ text: "more" }] });
  await live.release();
  const restored = open(browser);
  expect(restored.version).toBe("1.0.0");
  expect(await call(restored)).toMatchObject({ pid, content: [{ text: "more" }] });
});

it("discards an in-flight frame from a stopped borrower even if its id is reused immediately", async () => {
  control.acquire("same");
  const original = sessions.open(screen, resources.holder(screen)!);
  const late = control.frame("same", picture);
  control.release("same");
  control.acquire("same");
  const nextFrame = control.frame("same", picture);
  await expect(late).rejects.toThrow(/released|exited/);
  await original.closed;
  expect(await nextFrame).toMatchObject({ seq: 1 });
  expect(await control.frame("same", picture)).toMatchObject({ seq: 2 });
});

it("keeps environment plumbing and explicit values but never passes undefined entries", () => {
  const env = browserRuntimeEnv({ EXTRA: undefined, EMPTY: "", HOME: dir });
  expect(env).toMatchObject({ PATH: process.env.PATH, HOME: dir, EMPTY: "" });
  expect(Object.hasOwn(env, "EXTRA")).toBe(false);
});

it("pins a local lease when optional transport is absent and preserves a live worker on disable", async () => {
  catalog.disable("executor", "view-transport");
  const loan = new SharedComputerControl(resources, undefined, { open: sessions.openIfEnabled, release: sessions.release });
  try {
    expect(loan.acquire("local")).toBeUndefined();
    const original = resources.holder(screen)!;
    expect(await sessions.frame(screen, original, picture)).toBe(picture);
    await catalog.activate(key("view-transport"));
    expect(loan.acquire("local")).toBeUndefined();
    expect(sessions.openIfEnabled(screen, original)).toBeUndefined();
    expect(resources.claim(screen, next)).toBe(false);
    loan.release("local");
    const worker = open(screen, next);
    catalog.disable("executor", "view-transport");
    expect(await sessions.frame(screen, next, picture)).toEqual(picture);
    expect(sessions.openIfEnabled(screen, next)).toBe(worker);
    await worker.release();
    expect(resources.claim(screen, first)).toBe(true);
    expect(sessions.openIfEnabled(screen, first)).toBeUndefined();
  } finally { loan.close(); }
});

it("ends a quiet browser binding alone and releases the remaining screen on generation change", async () => {
  const { createTurnRelease } = await import("../turns/release.ts");
  const { createBrowserSeats } = await import("./browser-seats.ts");
  const turns = createTurnRelease(() => {}, () => {}, owner => sessions.release(owner));
  resources = turns.turnResources;
  sessions = createSessionExecutor(root, resources);
  const owner = turns.beginResources(first.threadId, first.generation);
  const waiter = turns.beginResources(next.threadId, next.generation);
  let clock = 1;
  const seats = createBrowserSeats({
    resources, releaseSession: sessions.release, claim: (turn, key) => resources.claim(key, turn),
    working: () => false, active: turns.currentOwner, language: () => undefined, holderOf: () => ({}),
    row: () => {}, waitStarted: () => {}, waitEnded: () => {}, callWaitMs: 500, actWithinMs: 500,
    idleHandoverMs: 10, pollMs: 1, now: () => clock,
  });
  expect(await seats.take(owner, "work")).toBeNull();
  const original = sessions.open(browser, owner);
  const view = open(screen, owner);
  seats.used(owner, "work");
  clock += 20;
  expect(await seats.take(waiter, "work")).toBeNull();
  await original.closed;
  expect(resources.owns(screen, owner)).toBe(true);
  const current = sessions.open(browser, waiter);
  turns.beginResources(owner.threadId, "replacement");
  await view.closed;
  expect(resources.free(screen)).toBe(true);
  expect(resources.owns(browser, waiter)).toBe(true);
  turns.releaseTurnComputer(waiter);
  await current.closed;
  expect(resources.free(browser)).toBe(true);
});
