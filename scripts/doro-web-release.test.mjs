import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashes, releaseFile, webManifest } from "./doro-web-release.mjs";

const repo = resolve(import.meta.dirname, "..");
const home = process.env.OMB_TEST_HOME;
const project = join(home, "project");
const web = join(home, "web");
const first = "1.0.5";
const next = "1.0.6";
const read = (dir, path) => readFileSync(join(dir, path), "utf8");
const json = (dir, path) => JSON.parse(read(dir, path));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const gitHead = git("rev-parse", "HEAD");
const env = { ...process.env, GIT_DIR: git("rev-parse", "--absolute-git-dir") };

function cli(script, ...args) {
  return JSON.parse(execFileSync(process.execPath, [join(project, "scripts", script), ...args], {
    cwd: project, env, encoding: "utf8", stdio: "pipe", timeout: 30_000,
  }));
}

function build(version) {
  return cli("build-doro-web.mjs", "--version", version, "--out", join(web, version));
}

function release(command, root, version, ...args) {
  return cli("doro-web-release.mjs", command, "--root", root, "--version", version, ...args);
}

function dynamicFile(dir) {
  const graph = json(dir, ".vite/manifest.json");
  return graph[graph["index.html"].dynamicImports[0]].file;
}

let original;
beforeAll(() => {
  for (const file of ["package.json", "vite.config.ts", "scripts/build-doro-web.mjs", "scripts/doro-web-release.mjs",
    "shared/plugin-api/web.ts", "scripts/testing/duration-sequencer.ts", "scripts/testing/host-e2e.ts", "server/testing/host-timeout.ts"]) {
    cpSync(join(repo, file), join(project, file));
  }
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"), "junction");
  mkdirSync(join(project, "public", "brand"), { recursive: true });
  writeFileSync(join(project, "main.js"), 'import "./page.css"; window.openPage = () => import("./lazy.js");');
  writeFileSync(join(project, "page.css"), "body { color: #123; }");
  writeFileSync(join(project, "rail.js"), 'console.log("rail");');
  for (const dir of ["dist", "dist-server"]) {
    mkdirSync(join(project, dir));
    writeFileSync(join(project, dir, "index.js"), "packaged");
  }
  original = hashesOfPackage();
  for (const version of [first, next]) {
    for (const page of ["index", "rail"]) {
      const entry = page === "index" ? "main" : "rail";
      writeFileSync(join(project, page + ".html"), `<html><head><title>${page} ${version}</title></head><body><script type="module" src="/${entry}.js"></script></body></html>`);
    }
    writeFileSync(join(project, "lazy.js"), `export default "${version}";`);
    writeFileSync(join(project, "public/sw.js"), `self.version = "${version}";`);
    writeFileSync(join(project, "public/brand/name.txt"), version);
    build(version);
  }
}, 60_000);

function hashesOfPackage() {
  return ["dist", "dist-server"].map((name) => {
    const dir = join(project, name);
    return [hashes(dir), lstatSync(dir).ctimeMs, lstatSync(join(dir, "index.js")).ctimeMs];
  });
}

it("builds two Vite entries, dynamic code, CSS and public files without touching dist or dist-server", () => {
  expect(hashesOfPackage()).toEqual(original);
  expect(json(project, "package.json").version).toBe(json(repo, "package.json").version);
  const dir = join(web, next);
  const manifest = json(dir, releaseFile);
  expect(manifest).toMatchObject({ version: next, gitHead, hostApi: { min: 1, max: 1 }, files: hashes(dir) });
  expect(manifest.webBuild).toMatch(/^1\.0\.6-[a-f0-9]{64}$/);
  for (const file of ["index.html", "rail.html", "sw.js", "brand/name.txt", dynamicFile(dir)]) {
    expect(read(dir, file)).toContain(next);
  }
  expect(Object.keys(manifest.files).some((file) => file.endsWith(".css"))).toBe(true);
  const status = release("verify", web, next);
  expect(status.dynamicEntries).toBeGreaterThan(0);
  expect(release("verify", web, next)).toEqual(status);
});

it("never overwrites an existing output when the same Web version is rebuilt with different content", () => {
  const before = read(join(web, first), releaseFile);
  expect(() => build(first)).toThrow(/already exists with different content/);
  expect(read(join(web, first), releaseFile)).toBe(before);
  expect(release("verify", web, first).webBuild).toBe(JSON.parse(before).webBuild);
});

describe("stable Web site", () => {
  let site, current, oldBuild, candidate, dir;
  const stage = (version) => release("stage", candidate, version, "--target", site);
  const pointer = () => [readlinkSync(current), lstatSync(current).ino];
  function refused(operation, message) {
    const before = pointer();
    expect(operation).toThrow(message);
    expect(pointer()).toEqual(before);
  }
  function refresh(version = next) {
    writeFileSync(join(dir, releaseFile), JSON.stringify(webManifest(dir, version, gitHead)));
  }

  beforeEach(() => {
    site = mkdtempSync(join(home, "site-"));
    current = join(site, "current");
    candidate = mkdtempSync(join(home, "candidate-"));
    dir = join(candidate, next);
    cpSync(join(web, next), dir, { recursive: true });
    oldBuild = release("stage", web, first, "--target", site).webBuild;
    expect(existsSync(current)).toBe(false);
    release("activate", site, first);
    expect(readlinkSync(current)).toBe(join("versions", oldBuild));
  });

  it("stages twice, activates and rolls back both entries and public files together, keeping both lazy chunks", () => {
    const before = pointer();
    const staged = stage(next);
    expect(stage(next)).toEqual(staged);
    expect(pointer()).toEqual(before);
    const check = (version, build) => {
      expect(readlinkSync(current)).toBe(join("versions", build));
      for (const file of ["index.html", "rail.html", "sw.js", "brand/name.txt", releaseFile]) {
        expect(read(current, file)).toBe(read(join(web, version), file));
      }
      for (const v of [first, next]) expect(read(site, dynamicFile(join(web, v)))).toContain(v);
    };
    release("activate", site, next);
    check(next, staged.webBuild);
    release("rollback", site, first);
    check(first, oldBuild);
  });

  it("rejects a missing dynamic file even with an updated inventory and keeps current", () => {
    rmSync(join(dir, dynamicFile(dir)));
    refresh();
    refused(() => stage(next), /Missing Web file: assets\/lazy/);
  });

  it("rejects an unresolved dynamic import even if all output files are present", () => {
    const graph = json(dir, ".vite/manifest.json");
    delete graph[graph["index.html"].dynamicImports[0]];
    writeFileSync(join(dir, ".vite/manifest.json"), JSON.stringify(graph));
    refresh();
    refused(() => stage(next), /Missing Vite dependency/);
  });

  it("rejects conflicting bytes at an existing fingerprint without replacing any old bytes", () => {
    const path = dynamicFile(current);
    const original = read(site, path);
    writeFileSync(join(dir, path), "changed");
    refresh();
    refused(() => stage(next), /SHA-256 conflict/);
    expect(read(site, path)).toBe(original);
    expect(existsSync(join(site, dynamicFile(dir)))).toBe(false);
  });

  it("rejects a different valid artifact with the same formal version", () => {
    refresh(first);
    cpSync(dir, join(candidate, first), { recursive: true });
    refused(() => stage(first), /already exists with different content/);
    expect(json(current, releaseFile).webBuild).toBe(oldBuild);
  });

  it("checks hostApi at stage and again before activation and rollback", () => {
    refused(() => release("stage", candidate, next, "--target", site, "--host-api", "2"), /Incompatible hostApi/);
    stage(next);
    refused(() => release("activate", site, next, "--host-api", "2"), /Incompatible hostApi/);
    release("activate", site, next);
    refused(() => release("rollback", site, first, "--host-api", "2"), /Incompatible hostApi/);
  });

  it("rechecks the shared dynamic chunk before switching even if its versioned copy exists", () => {
    const staged = stage(next);
    const path = dynamicFile(dir);
    rmSync(join(site, path));
    expect(existsSync(join(site, "versions", staged.webBuild, path))).toBe(true);
    refused(() => release("activate", site, next), /ENOENT/);
    writeFileSync(join(site, path), "changed");
    refused(() => release("activate", site, next), /Shared asset SHA-256 conflict/);
  });

  it("keeps the active version when staged shell bytes change or rollback files disappear", () => {
    const staged = stage(next);
    const sw = join(site, "versions", staged.webBuild, "sw.js");
    writeFileSync(sw, "changed");
    refused(() => release("activate", site, next), /SHA-256 conflict: sw.js/);
    cpSync(join(dir, "sw.js"), sw);
    release("activate", site, next);
    rmSync(join(site, "versions", oldBuild, "rail.html"));
    refused(() => release("rollback", site, first), /Missing Web file: rail.html/);
  });
});
