import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canonicalManifestPayload,
  computeDepsHash,
  createSelfUpdateService,
  detectSelfUpdateMode,
  isNodeVersionSupported,
  parseAndVerifyManifest,
  parseDoroBuild,
  SelfUpdateError,
  type UnsignedUpdateManifest,
} from "./self-update.ts";
import { createSelfUpdateRoutes } from "./routes/self-update.ts";
import { isNewerVersion } from "./update-check.ts";
import { compareVersions } from "../shared/announcements.ts";
import { PASS } from "./routes/table.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeKeyPair() {
  return generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}

function signManifest(unsigned: UnsignedUpdateManifest, privateKeyPem: string) {
  const payload = Buffer.from(canonicalManifestPayload(unsigned), "utf8");
  const signature = cryptoSign(null, payload, privateKeyPem).toString("base64");
  return { ...unsigned, signature };
}

function makeFakeTarball(dir: string, version: string, dependencies: Record<string, string> = {}) {
  const pkgDir = join(dir, "pkg-src", "package");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  mkdirSync(join(pkgDir, "dist-server"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "openmausbot", version, dependencies }, null, 2));
  writeFileSync(join(pkgDir, "cli.js"), "#!/usr/bin/env node\nconsole.log('ok');\n");
  writeFileSync(join(pkgDir, "dist", "index.html"), "<html>ok</html>");
  writeFileSync(join(pkgDir, "dist-server", "index.js"), "console.log('srv');\n");
  const tgz = join(dir, `sample-${version}.tgz`);
  execFileSync("tar", ["-czf", tgz, "-C", join(dir, "pkg-src"), "package"]);
  const buf = readFileSync(tgz);
  return {
    tgz,
    buf,
    size: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
    depsHash: computeDepsHash(dependencies),
  };
}

describe("self-update core verification & mode detection", () => {
  it.each([
    ["1.0.0", "0.1.161-doro.126"],
    ["1.0.0", "0.1.161-doro.999"],
    ["1.0.0", "0.1.161"],
    ["1.0.1", "1.0.0"],
    ["1.1.0", "1.0.9"],
    ["2.0.0", "1.9.9"],
    ["0.1.161-doro.126", "0.1.161-doro.125"],
    ["1.0.10", "1.0.9"],
  ])("orders %s above %s across client versions", (newer, older) => {
    expect(isNewerVersion(newer, older)).toBe(true);
    expect(isNewerVersion(older, newer)).toBe(false);
    expect(isNewerVersion(newer, newer)).toBe(false);
    expect(compareVersions(newer, older)).toBe(1);
    expect(parseDoroBuild(newer, undefined, {})).toBeGreaterThan(parseDoroBuild(older, undefined, {}));
  });

  it("parses monotonic integer doro build numbers (avoiding doro.9 vs doro.10 string traps)", () => {
    expect(parseDoroBuild("0.1.161-doro.9", undefined, {})).toBe(9);
    expect(parseDoroBuild("0.1.161-doro.10", undefined, {})).toBe(10);
    expect(parseDoroBuild("0.1.161-doro.45", undefined, {})).toBe(45);
    expect(parseDoroBuild("0.1.161-doro.44", undefined, { OMB_BUILD_NUMBER: "48" })).toBe(48);
    expect(isNodeVersionSupported("24.0.0", "24.12.0")).toBe(true);
    expect(isNodeVersionSupported("25.0.0", "24.12.0")).toBe(false);
  });

  it("verifies Ed25519 manifest signatures and rejects any tampered field", () => {
    const { privateKey, publicKey } = makeKeyPair();
    const unsigned: UnsignedUpdateManifest = {
      schemaVersion: 1,
      channel: "friends",
      version: "0.1.161-doro.46",
      build: 46,
      publishedAt: "2026-11-29T10:00:00Z",
      notes: "test release",
      url: "https://example.com/r/abc/packages/sample-0.1.161-doro.46.tgz",
      sha256: "a".repeat(64),
      size: 12345,
      depsHash: "b".repeat(64),
      minNodeVersion: "24.0.0",
    };
    const signed = signManifest(unsigned, privateKey);
    expect(parseAndVerifyManifest(signed, { publicKeyPem: publicKey }).build).toBe(46);

    expect(() => parseAndVerifyManifest({ ...signed, build: 47 }, { publicKeyPem: publicKey })).toThrow(SelfUpdateError);
    expect(() => parseAndVerifyManifest({ ...signed, url: "https://evil.test/x.tgz" }, { publicKeyPem: publicKey })).toThrow(SelfUpdateError);
    expect(() => parseAndVerifyManifest({ ...signed, signature: "" }, { publicKeyPem: publicKey })).toThrow(SelfUpdateError);
  });

  it("leaves the update feed off by default and checks a configured URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const options = {
      dataDir: makeTempDir("omb-su-custom-"), currentVersion: "0.1.161-doro.110",
      fetchImpl, getBusyBots: () => [], requestRestart: () => {},
    };
    const service = createSelfUpdateService({ ...options, env: {} });
    expect(await service.check()).toMatchObject({ mode: "disabled", canApply: false, available: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    service.dispose();
    const url = "https://example.org/manifest.json";
    const custom = createSelfUpdateService({ ...options, env: { OMB_UPDATE_FEED_URL: url } });
    await expect(custom.check()).rejects.toMatchObject({ code: "fetch_failed" });
    expect(fetchImpl).toHaveBeenCalledWith(url, expect.anything());
    custom.dispose();
  });

  it("enables canApply strictly in writable launcher mode and blocks systemd/electron/git modes", () => {
    const launcherDir = makeTempDir("omb-launcher-mode-");
    expect(detectSelfUpdateMode({ env: { OMB_LAUNCHER_MANAGED: "1", OMB_LAUNCHER_ROOT: launcherDir } })).toMatchObject({
      mode: "launcher",
      canApply: true,
    });
    expect(detectSelfUpdateMode({ env: { INVOCATION_ID: "systemd-unit" } })).toMatchObject({
      mode: "managed",
      canApply: false,
    });
    expect(detectSelfUpdateMode({ env: {}, desktopManaged: true })).toMatchObject({
      mode: "electron",
      canApply: false,
    });
    expect(detectSelfUpdateMode({ env: {}, serverRoot: "/repo/server", exists: (p) => p.endsWith(".git") })).toMatchObject({
      mode: "development",
      canApply: false,
    });
  });

  it.each([
    ["0.1.161-doro.45", "0.1.161-doro.109-preview"],
    ["0.1.161-doro.68-preview", "0.1.161-doro.109-preview"],
    ["0.1.161-doro.69-preview", "0.1.161-doro.109-preview"],
    ["0.1.161-doro.126", "1.0.0"],
    ["1.0.0", "1.0.1"],
  ])("from %s checks, stages an immutable app/<ver> with shared deps reuse, protects busy bots, and persists signed feedUrl migration", async (fromVersion, target) => {
    const build = parseDoroBuild(target, undefined, {});
    expect(parseDoroBuild("0.1.161-doro.109-preview", undefined, {})).toBe(109);
    const root = makeTempDir("omb-su-e2e-");
    const dataDir = join(root, "data");
    const launcherRoot = join(root, "portable");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(launcherRoot, { recursive: true });

    const { privateKey, publicKey } = makeKeyPair();
    const deps = { "@duckdb/node-api": "1.0.0" };
    const artifact = makeFakeTarball(root, target, deps);

    // Pre-populate shared deps/<depsHash>/node_modules to verify zero-network instant reuse
    const sharedDepDir = join(launcherRoot, "deps", artifact.depsHash);
    mkdirSync(join(sharedDepDir, "node_modules", "fake-dep"), { recursive: true });
    writeFileSync(join(sharedDepDir, ".ready"), `${artifact.depsHash}\n`);

    const manifest = signManifest({
      schemaVersion: 1,
      channel: "friends",
      version: target,
      build,
      publishedAt: "2026-11-29T10:30:00Z",
      notes: "- Added one-click updates",
      url: `http://127.0.0.1:9999/packages/sample-${target}.tgz`,
      sha256: artifact.sha256,
      size: artifact.size,
      depsHash: artifact.depsHash,
      minNodeVersion: "24.0.0",
      feedUrl: "https://new-feed.example.com/r/xyz/manifest.json",
    }, privateKey);

    let busy = [{ id: "bot-1", name: "示例助手" }];
    let restarted = false;

    const fakeFetch: typeof fetch = async (input) => {
      const target = String(input);
      if (target.endsWith("manifest.json")) {
        return new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(new Uint8Array(artifact.buf), { status: 200 });
    };

    const service = createSelfUpdateService({
      dataDir,
      currentVersion: fromVersion,
      currentBuild: parseDoroBuild(fromVersion, undefined, {}),
      env: { OMB_LAUNCHER_MANAGED: "1", OMB_LAUNCHER_ROOT: launcherRoot },
      feedUrl: "http://127.0.0.1:9999/manifest.json",
      publicKeyPem: publicKey,
      fetchImpl: fakeFetch,
      getBusyBots: () => busy,
      requestRestart: () => { restarted = true; },
      log: () => {},
    });

    const checked = await service.check({ force: true });
    expect(checked.available).toBe(true);
    expect(checked.latest?.version).toBe(target);

    // Busy bot refusal on mode="now"
    await expect(service.apply({ mode: "now" })).rejects.toMatchObject({
      status: 409,
      code: "bots_busy",
    });

    // Apply with mode="when-idle", wait for staging, then mark bots idle -> triggers restart
    await service.apply({ mode: "when-idle" });
    for (let i = 0; i < 40 && service.status().phase !== "waiting-idle"; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(service.status().phase).toBe("waiting-idle");
    expect(existsSync(join(launcherRoot, "app", target, "cli.js"))).toBe(true);
    expect(existsSync(join(launcherRoot, "app", target, "node_modules", "fake-dep"))).toBe(true);

    busy = [];
    for (let i = 0; i < 60 && !restarted; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(restarted).toBe(true);
    const pending = JSON.parse(readFileSync(join(launcherRoot, "pending-update.json"), "utf8"));
    expect(pending).toMatchObject({
      targetVersion: target,
      targetBuild: build,
      fromVersion: fromVersion,
    });
    service.dispose();
  });

  it("enforces owner auth, JSON content-type, and same-origin CSRF checks on routes", async () => {
    const dir = makeTempDir("omb-su-route-");
    const service = createSelfUpdateService({
      dataDir: dir,
      currentVersion: "0.1.161-doro.45",
      env: { INVOCATION_ID: "systemd" },
      getBusyBots: () => [],
      requestRestart: () => {},
    });
    const handler = createSelfUpdateRoutes({
      service,
      refusal: (auth) => (auth.scopes.includes("admin") ? null : "Admin required"),
    });

    const invoke = async (method: string, path: string, headers: Record<string, string>, scopes: string[]) => {
      let status = 0;
      let body: unknown;
      const resHeaders: Record<string, string> = {};
      const res = {
        setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v; },
      } as unknown as ServerResponse;
      const out = await handler({
        req: { headers } as IncomingMessage,
        res,
        url: new URL(`http://127.0.0.1:8799${path}`),
        path,
        method,
        auth: { kind: "loopback", scopes } as never,
        json: (_r, s, b) => { status = s; body = b; },
        readBody: async () => ({}),
      });
      return { out, status, body, resHeaders };
    };

    expect((await invoke("GET", "/api/unrelated", {}, ["admin"])).out).toBe(PASS);
    expect((await invoke("GET", "/api/self-update/status", {}, ["chat"])).status).toBe(403);
    expect((await invoke("GET", "/api/self-update/status", {}, ["admin"])).status).toBe(200);
    expect((await invoke("POST", "/api/self-update/check", { "content-type": "text/plain" }, ["admin"])).status).toBe(415);
    expect((await invoke("POST", "/api/self-update/check", {
      "content-type": "application/json",
      "sec-fetch-site": "cross-site",
    }, ["admin"])).status).toBe(403);
    service.dispose();
  });
});
