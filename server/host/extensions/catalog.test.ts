import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionVersion } from "../../../shared/plugin-api/manifest.ts";
import { createExtensionCatalog } from "./catalog.ts";

const one = { kind: "executor", id: "sample", version: "1.0.0" } as const;
const two = { ...one, version: "1.0.1" };
const ui = { ...one, kind: "ui" } as const;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "catalog-")); });
afterEach(() => rmSync(root, { force: true, recursive: true }));

function source(key: ExtensionVersion, entry = "index.mjs") {
  const dir = join(root, "source", key.kind, key.version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...key, hostApi: { min: 1, max: 1 }, entry }));
  writeFileSync(join(dir, "index.mjs"), "export function check() { return true; }");
  return dir;
}

it("stages immutable copies without invoking them and gives UI and executors separate entries and selections", async () => {
  const probe = vi.fn(async () => {});
  const catalog = createExtensionCatalog(root, probe);
  const dir = source(one);
  const installed = catalog.stage(dir, one);
  expect(catalog.stage(dir, one)).toEqual(installed);
  writeFileSync(join(dir, "index.mjs"), "changed");
  expect(() => catalog.stage(dir, one)).toThrow(/different content/);
  expect(readFileSync(installed.entry, "utf8")).toContain("return true");
  expect(catalog.stage(source(ui), ui).entry).toBe(join(root, "versions/ui/sample/1.0.0/index.mjs"));
  expect(installed.entry).toBe(join(root, "versions/executor/sample/1.0.0/index.mjs"));
  expect(probe).not.toHaveBeenCalled();
  expect(catalog.active()).toEqual({ ui: {}, executor: {} });
  await catalog.activate(ui);
  await catalog.activate(one);
  catalog.disable(one.kind, one.id);
  expect(createExtensionCatalog(root, probe).active()).toEqual({ ui: { sample: "1.0.0" }, executor: {} });
});

it("keeps the selection byte-identical on compatibility and invocation failures in either direction", async () => {
  const probe = vi.fn(async () => {});
  const catalog = createExtensionCatalog(root, probe);
  catalog.stage(source(one), one);
  catalog.stage(source(two), two);
  await catalog.activate(one);
  const bytes = () => readFileSync(join(root, "active.json"));
  const previous = bytes();
  await expect(createExtensionCatalog(root, probe, 2).activate(two)).rejects.toThrow(/hostApi/);
  probe.mockRejectedValueOnce(new Error("unavailable"));
  await expect(catalog.activate(two)).rejects.toThrow(/unavailable/);
  expect(bytes()).toEqual(previous);
  await catalog.activate(two);
  await expect(createExtensionCatalog(root, probe, 0).rollback(one)).rejects.toThrow(/hostApi/);
  expect(catalog.current("executor", one.id)).toBe(two.version);
  await catalog.rollback(one);
  expect(bytes()).toEqual(previous);
});

it("keeps history and settings across uninstall, restore and reinstallation without auto-enabling", async () => {
  const catalog = createExtensionCatalog(root, async () => {});
  const dir = source(one);
  const file = join(root, "settings.json");
  writeFileSync(file, "local settings");
  const installed = catalog.stage(dir, one);
  await catalog.activate(one);
  catalog.uninstall(one);
  expect(() => catalog.installed(one)).toThrow();
  expect(catalog.restore(one)).toEqual(installed);
  expect(catalog.current(one.kind, one.id)).toBeUndefined();
  catalog.uninstall(one);
  expect(catalog.stage(dir, one)).toEqual(installed);
  expect(readFileSync(file, "utf8")).toBe("local settings");
});

it("checks the manifest identity and keeps entries in their own directory", () => {
  const catalog = createExtensionCatalog(root, async () => {});
  expect(() => catalog.stage(source(one), ui)).toThrow(/manifest/);
  expect(() => catalog.stage(source(one, "../view.js"), one)).toThrow(/directory/);
  expect(() => catalog.stage(source(ui, "executor/index.mjs"), ui)).toThrow(/directory/);
  expect(() => catalog.stage(source(one, "ui/index.mjs"), one)).toThrow(/directory/);
  expect(() => catalog.installed({ ...one, version: "1.0" })).toThrow(/major/);
});
