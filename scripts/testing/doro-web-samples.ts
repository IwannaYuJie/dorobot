import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { WebReleaseStatus } from "../../shared/plugin-api/web.ts";
import { testHome } from "./doro-web-fixture.ts";

const project = join(testHome, "project");
const web = join(testHome, "web");
export const site = join(testHome, "site");
const panel = "src/components/KeyboardShortcutsModal.tsx";
const versions = { A: "1.0.5", B: "1.0.6", C: "1.0.7" };
export type Label = keyof typeof versions;

export function prepareSamples() {
  mkdirSync(project);
  for (const file of ["src", "public", "package.json", "tsconfig.json", "vite.config.ts", "scripts/build-doro-web.mjs",
    "scripts/doro-web-release.mjs", "scripts/testing/duration-sequencer.ts", "scripts/testing/host-e2e.ts", "server/testing/host-timeout.ts"]) {
    cpSync(file, join(project, file), { recursive: true });
  }
  for (const dir of ["node_modules", "shared", "packages", "electron"]) symlinkSync(resolve(dir), join(project, dir), "junction");
}

export async function buildSample(label: Label) {
  const version = versions[label];
  for (const entry of ["index", "rail"]) {
    const marker = '<output id="web-sample" style="position:fixed;top:0;right:0;z-index:10000">' + entry + " " + label + "</output>";
    const html = readFileSync(entry + ".html", "utf8").replace("</body>", marker + "</body>");
    writeFileSync(join(project, entry + ".html"), html);
  }
  const source = readFileSync(panel, "utf8").replace('{t("shortcuts.title")}', '{t("shortcuts.title")} · Panel ' + label);
  writeFileSync(join(project, panel), source);
  const out = join(web, version);
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/build-doro-web.mjs", "--version", version, "--out", out], {
    cwd: project, timeout: 300_000, maxBuffer: 8_000_000, env: { ...process.env, NODE_ENV: "production", GIT_DIR: gitDir },
  });
  const built: WebReleaseStatus = JSON.parse(stdout);
  const chunk = JSON.parse(readFileSync(join(out, ".vite/manifest.json"), "utf8"))[panel];
  if (!chunk.isDynamicEntry) throw new Error("Expected a lazy shortcuts panel");
  const path: string = chunk.file;
  const sha256: string = JSON.parse(readFileSync(join(out, "web-release.json"), "utf8")).files[path];
  console.info("Web sample", label, built.webBuild, path);
  return { label, version, webBuild: built.webBuild, path, sha256 };
}

export type Sample = Awaited<ReturnType<typeof buildSample>>;

export async function release(command: "stage" | "activate" | "rollback", sample: Sample) {
  const args = command === "stage" ? ["--root", web, "--target", site] : ["--root", site];
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/doro-web-release.mjs", command, ...args, "--version", sample.version]);
  const result: WebReleaseStatus = JSON.parse(stdout);
  if (result.command !== command || result.webBuild !== sample.webBuild) throw new Error(command + " build mismatch");
}
