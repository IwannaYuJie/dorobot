import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { sampleTree, stats, summarize } from "./doro-measure.mjs";

it("uses nearest ranks and leaves unobserved values empty", () => {
  expect(stats([null, ...Array.from({ length: 20 }, (_, i) => 20 - i)])).toEqual({ n: 20, p50: 10, p95: 19, max: 20 });
  expect(stats([null])).toEqual({ n: 0, p50: null, p95: null, max: null });
});

it("never substitutes a zero footprint for a missing process", () => {
  expect(sampleTree(-1)).toMatchObject({
    pssKiB: null, processes: [{ pid: -1, pssKiB: null, reason: "ENOENT" }],
  });
});

function hashes(dist) {
  const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  return Object.fromEntries(files.map(f => {
    const path = join(f.parentPath, f.name);
    return [relative(dist, path), createHash("sha256").update(readFileSync(path)).digest("hex")];
  }));
}

describe("isolated server bundle", () => {
  const root = resolve(import.meta.dirname, "../..");
  const cwd = join(process.env.OMB_TEST_HOME, "doro-bundle");
  const dist = join(cwd, "dist-server");
  const meta = join(cwd, "sample-meta.json");
  const out = join(cwd, "sample.json");
  const env = { ...process.env };
  delete env.DORO_META;
  const run = (args, settings = env) => execFileSync(process.execPath, args, { cwd, env: settings, stdio: "pipe", timeout: 60_000 });
  let original, outputs, report;
  beforeAll(() => {
    for (const name of ["scripts", "server", "package.json", "tsconfig.json"]) {
      cpSync(join(root, name), join(cwd, name), { recursive: true });
    }
    for (const name of ["node_modules", "shared", "electron", "src", "packages", "companion", "announcements"]) {
      symlinkSync(join(root, name), join(cwd, name), "junction");
    }
    run(["scripts/bundle-server.mjs"]);
    expect(existsSync(meta)).toBe(false);
    original = hashes(dist);
    rmSync(dist, { recursive: true });
    run(["scripts/bundle-server.mjs"], { ...env, DORO_META: meta });
    outputs = JSON.parse(readFileSync(meta, "utf8")).outputs;
    run(["scripts/testing/doro-measure.mjs", "--rounds", "1", "--out", out]);
    report = JSON.parse(readFileSync(out, "utf8"));
  }, 150_000);

  it("preserves all output bytes and records inputs across all esbuild calls", () => {
    expect(hashes(dist)).toEqual(original);
    for (const entry of ["index.js", "rag-embed.worker.js", "mcp-server.js", "tunnel-guardian.js",
      "prepare-cloudflared.js", "drivers/pi-mcp-extension.ts"]) {
      expect(outputs["dist-server/" + entry].bytes).toBeGreaterThan(0);
    }
    const { bundle } = report;
    expect(bundle.entries).toHaveLength(Object.keys(outputs).length);
    expect(bundle.entries.find(e => e.file === "dist-server/index.js")).toMatchObject({
      inputs: expect.arrayContaining(["server/index.ts"]), bytes: readFileSync(join(dist, "index.js")).length,
    });
  });

  it("follows one engine through reuse, replacement, idle close and a fresh reply", () => {
    const { method, rounds, summary } = report;
    expect(method.concurrency).toBe(1);
    expect(rounds).toHaveLength(1);
    const [row] = rounds;
    expect(row.cold.enginePid).toBe(row.warm.enginePid);
    expect(row.switch.enginePid).not.toBe(row.warm.enginePid);
    expect(row.idle.reclaimed).toBe(true);
    expect(row.idle.after.processes.map(p => p.pid)).not.toContain(row.switch.enginePid);
    expect(row.resume.enginePid).not.toBe(row.switch.enginePid);
    for (const name of ["cold", "warm", "switch", "resume"]) {
      const turn = row[name];
      expect(turn.firstMs).toBeGreaterThan(0);
      expect(turn.seq).toBeLessThan(turn.endSeq);
      expect(turn.peakKiB).toBeGreaterThan(0);
      expect(summary.phases[name].firstMs).toMatchObject({ n: 1, p50: turn.firstMs, p95: turn.firstMs });
    }
    expect(summary).toEqual(summarize(rounds));
  });

  it("counts only unique descendants and keeps incomplete tree totals null", () => {
    expect(report.method).toMatchObject({ cgroup: null, cgroupReason: expect.stringContaining("tree PSS") });
    const [row] = report.rounds;
    expect(row.samples.length).toBeGreaterThan(0);
    for (const point of row.samples) {
      expect(Date.parse(point.at)).toBeGreaterThan(0);
      const pids = point.processes.map(p => p.pid);
      expect(pids[0]).toBe(row.pid);
      expect(new Set(pids).size).toBe(pids.length);
      expect(point.pssKiB).toBe(point.processes.some(p => p.pssKiB === null)
        ? null : point.processes.reduce((sum, p) => sum + p.pssKiB, 0));
    }
  });

  it("closes the stream, handles and fixture process tree", () => {
    expect(report.rounds[0].exit).toMatchObject({ code: 0, signal: null, subscriptions: 0, openHandles: 0, extraResources: [], remainingPids: [] });
  });
});
