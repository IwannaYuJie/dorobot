import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("runs the offline commands in separate processes and never executes a package on install", () => {
  const root = mkdtempSync(join(tmpdir(), "release-"));
  const site = join(root, "site");
  const marker = join(root, "checked");
  const id = "sample", kind = "executor", first = "1.0.0", next = "1.0.1";
  function run(command, version = first) {
    const args = command === "stage" ? ["--root", root, "--target", site] : ["--root", site];
    const out = execFileSync(process.execPath, [
      join(import.meta.dirname, "doro-extension-release.mjs"), command, ...args, "--id", id, "--kind", kind, "--version", version,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out).active;
  }
  try {
    for (const version of [first, next]) {
      const dir = join(root, id, version);
      mkdirSync(dir, { recursive: true });
      const manifest = { id, kind, version, hostApi: { min: 1, max: 2 }, entry: "index.mjs" };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, manifest.entry), 'import { writeFileSync } from "node:fs"; writeFileSync(' +
        JSON.stringify(marker) + ', "loaded"); export const check = () => ' + (version === first) + ';');
      expect(run("stage", version)).toBeNull();
    }
    expect(existsSync(marker)).toBe(false);
    expect(run("check")).toBeNull();
    expect(existsSync(marker)).toBe(true);
    expect(run("activate")).toBe(first);
    expect(() => run("activate", next)).toThrow();
    expect(run("check")).toBe(first);
    expect(run("disable")).toBeNull();
    expect(run("rollback")).toBe(first);
    expect(run("uninstall")).toBeNull();
    expect(run("restore")).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
