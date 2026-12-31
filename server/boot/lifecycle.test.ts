import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireDataDirLease } from "../data-dir-lease.ts";
import { markEngineRunClean, startEngineRecords } from "../engine-records.ts";
import { applyPendingWorkspaceRestore, readLastWorkspaceRestore } from "../workspace-backup.ts";
import { attachProviders, openWorkspace, serverShutdown, startAfterEngineRead } from "./lifecycle.ts";
import { serverOptions } from "./options.ts";

vi.mock("../engine-records.ts", () => ({ startEngineRecords: vi.fn(), markEngineRunClean: vi.fn() }));
vi.mock("../workspace-backup.ts", () => ({ applyPendingWorkspaceRestore: vi.fn(), readLastWorkspaceRestore: vi.fn() }));

it("keeps legacy and explicit port precedence and empty defaults", () => {
  expect(serverOptions({})).toStrictEqual({ PORT: 8799, WEBHOOK_PORT: 8800, STATIC_DIR: null, WEBHOOK_PUBLIC_URL: undefined });
  expect(serverOptions({ OGB_PORT: "23960" }).WEBHOOK_PORT).toBe(23961);
  expect(serverOptions({ OMB_PORT: "23962", OGB_PORT: "23960", OMB_WEBHOOK_PORT: "23966" }).PORT).toBe(23962);
});

it("checks before writes, restores before config, attaches before Store and starts work after listen", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  let last = -1;
  for (const marker of ["openWorkspace(DATA_DIR", "loadEnvironmentId(DATA_DIR)", "loadBootConfig(DATA_DIR)",
    "new ProviderRegistry(", "await registry.load(", "attachProviders(bus,", "new Store(", "followupAtBoot(\"\")",
    "server.listen(PORT", "companyRuntimeReady();", "followupsReady = true", "drainQueuedSends();",
    "startUpkeep({", "startAfterEngineRead(", "routines!.start()", "startRagRuntime(2_000)"]) {
    const at = source.indexOf(marker, last + 1);
    expect(at, marker).toBeGreaterThan(last);
    last = at;
  }
  const order: string[] = [];
  attachProviders({ attach: () => { order.push("attach"); }, subscribe: () => {
    order.push("subscribe");
    return () => {};
  } }, [], () => {});
  expect(order).toEqual(["attach", "subscribe"]);
});

it("stamps an empty directory, keeps the lease through cleanup, then permits reopening", async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "boot-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = openWorkspace(dir, () => {});
  expect(workspace.workspaceRestore).toEqual({ restored: false });
  expect(existsSync(join(dir, "data-format.json"))).toBe(true);
  const order: string[] = [];
  let exit!: (code: number) => void;
  const done = new Promise<number>((resolve) => { exit = resolve; });
  const stop = serverShutdown({
    cleanup: [async () => { await Promise.resolve(); order.push("cleanup"); }],
    flushWithin: async (ms) => { order.push("flush " + ms); return true; },
    closeSessions: () => order.push("sessions"), closeMessageDb: () => order.push("db"),
    disposeOAuth: () => order.push("oauth"), restarting: () => false,
    release: () => { order.push("release"); workspace.release(); }, exit,
  });
  stop();
  stop();
  expect(() => acquireDataDirLease(dir)).toThrow();
  expect(await done).toBe(0);
  expect(order).toEqual(["cleanup", "flush 1000", "sessions", "db", "oauth", "release"]);
  expect(markEngineRunClean).toHaveBeenCalledOnce();
  const next = openWorkspace(dir, () => {});
  workspace.release();
  expect(() => acquireDataDirLease(dir)).toThrow();
  next.release();
});

it("runs pending restore under lease before stamping, distinguishes receipts, releases on failure", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".backups"));
  vi.mocked(applyPendingWorkspaceRestore).mockImplementationOnce(() => {
    expect(startEngineRecords).toHaveBeenCalledWith(dir);
    expect(() => acquireDataDirLease(dir)).toThrow();
    expect(existsSync(join(dir, "data-format.json"))).toBe(false);
    return { restored: true, id: "new" };
  }).mockImplementationOnce(() => { throw new Error("partial"); }).mockReturnValueOnce({ restored: false });
  vi.mocked(readLastWorkspaceRestore).mockReturnValueOnce({ restored: true, id: "old" });
  const first = openWorkspace(dir, () => {});
  expect(first.restoredAtStart).toBe("new");
  first.release();
  expect(() => openWorkspace(dir, () => {})).toThrow("partial");
  const next = openWorkspace(dir, () => {});
  expect(next.restoredAtStart).toBeUndefined();
  expect(next.workspaceRestore.id).toBe("old");
  next.release();
});

it("starts immediately without a read and never resumes delayed work during shutdown", async () => {
  const start = vi.fn();
  const immediate = startAfterEngineRead(null, () => false, start);
  expect(start).toHaveBeenCalledOnce();
  await immediate;
  let stopped = false;
  const delayed = startAfterEngineRead(Promise.resolve(), () => stopped, start);
  stopped = true;
  await delayed;
  expect(start).toHaveBeenCalledOnce();
  await startAfterEngineRead(Promise.resolve(), () => false, start);
  expect(start).toHaveBeenCalledTimes(2);
});
