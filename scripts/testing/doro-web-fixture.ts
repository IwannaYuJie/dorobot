import { spawn } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect } from "vitest";

import { waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { launchVerificationServer, verificationServerEnvironment } from "../control-omb.ts";
import { request } from "../mcp-server.ts";

export const testHome = process.env.OMB_TEST_HOME!;
export const packageVersion: string = JSON.parse(readFileSync("package.json", "utf8")).version;

export function sourceHost(site: string, scripted = false) {
  return launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted }, [], undefined, site);
}

export async function health(url: string) {
  const status = await request("/api/health", {}, url);
  expect(status).toMatchObject({ app: "openmausbot", version: packageVersion, pid: expect.any(Number), static: true });
  return status as { pid: number; version: string };
}

export function packagedSite() {
  const site = mkdtempSync(join(testHome, "site-"));
  const previous = process.env.DORO_PREVIOUS_DIST || join(testHome, "previous-dist");
  if (!process.env.DORO_PREVIOUS_DIST && !existsSync(previous)) {
    cpSync("dist", previous, { recursive: true });
    for (const file of ["index.html", "rail.html"]) {
      const path = join(previous, file);
      writeFileSync(path, readFileSync(path, "utf8") + "\n<!-- previous -->");
    }
  }
  const activate = (name: string, source: string) => {
    const dir = join(site, "versions", name);
    if (!existsSync(dir)) {
      cpSync(source, dir, { recursive: true });
      for (const file of readdirSync(join(dir, "assets"), { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name);
        const shared = join(site, relative(dir, path));
        mkdirSync(dirname(shared), { recursive: true });
        if (existsSync(shared)) expect(readFileSync(shared).equals(readFileSync(path)), file.name).toBe(true);
        else linkSync(path, shared);
      }
    }
    symlinkSync(join("versions", name), join(site, "next"), "dir");
    renameSync(join(site, "next"), join(site, "current"));
    return dir;
  };
  const old = () => activate("previous", previous);
  const candidate = () => activate("candidate", resolve("dist"));
  old();
  return { site, old, candidate, previous };
}

export async function compiledHost(dataDir: string, site?: string) {
  const port = await freePortBlock([0, 1], 23960, 29);
  const url = "http://127.0.0.1:" + port;
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const config = join(dataDir, "config.json");
  if (!existsSync(config)) writeFileSync(config, JSON.stringify({
    language: "en", features: { smartSetupChoices: false },
    instances: { claude: { driver: "claudeAgent", config: { cli: resolve("server/testing/fake-claude-cli.ts") } } },
  }));
  const env = verificationServerEnvironment({ OMB_DEV_TRUST_LOCAL_BROWSER: "0" }, dataDir, port);
  if (site) env.OMB_STATIC_DIR = site;
  const child = spawn(process.execPath, [
    resolve("dist-server/openmausbot.js"), "serve", "--local", "--port", String(port), "--data-dir", dataDir,
  ], { env, stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-1500); });
  const close = () => waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
  try {
    await expect.poll(async () => {
      if (child.exitCode !== null) return "exited: " + errors;
      return fetch(url + "/api/health").then(r => r.status, () => 0);
    }, { timeout: 45_000 }).toBe(200);
    const { pid } = await health(url);
    expect(pid).not.toBe(child.pid);
    if (process.platform === "linux") {
      expect(readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0")).toContain(resolve("dist-server/index.js"));
    }
    return { url, pid, cli: child.pid, close };
  } catch (error) {
    await close();
    throw error;
  }
}
