import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";
import { SessionRegistry } from "./sessions.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let PORT: number;
const HOST = "acme.example.test";
const EMAIL = "member@example.test";
let home: string;
let child: ChildProcess;
let log = "";
let pairedToken: string;

function call(path: string, options: { method?: string; token?: string; local?: boolean } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: PORT, path, method: options.method ?? "GET", headers: {
      ...(options.local ? {} : { host: HOST, "x-forwarded-for": "203.0.113.8", "x-forwarded-proto": "https" }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    } }, (res) => {
      let raw = ""; res.on("data", (chunk) => raw += chunk);
      res.on("end", () => { let body: unknown = raw; try { body = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode!, body }); });
    });
    req.on("error", reject); req.end();
  });
}
beforeAll(async () => {
  PORT = await freePortBlock([0, 1], 35_000, 5_000);
  home = mkdtempSync(join(tmpdir(), "omb-hosted-server-"));
  const data = join(home, ".openmausbot");
  mkdirSync(join(home, "static"));
  writeFileSync(join(home, "static", "index.html"), "<!doctype html><title>Fixture workspace</title>");
  const sessions = new SessionRegistry({ file: join(data, "sessions.json") });
  pairedToken = sessions.issue({ label: "Pre-existing QR device", scopes: ["admin", "client"] }).token;
  writeFileSync(join(data, "config.json"), JSON.stringify({
    signIn: { admins: [EMAIL] }, instances: { fixture: { driver: "hosted-access-test-shadow" } },
  }));
  child = spawn(process.execPath, [join(ROOT, "server/index.ts")], { cwd: ROOT, env: {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(PORT + 1),
    OMB_STATIC_DIR: join(home, "static"), OMB_BROWSER_CONNECTION: join(home, "browser-connection.json"),
    OMB_ADMIN_URL: "https://admin.example.test", OMB_ADMIN_MEMBERSHIP: "portal", OMB_SHARED_WORKSPACE_FULL_ACCESS: "1",
    OMB_ADMIN_WORKSPACE: "acme", OMB_PUBLIC_URL: `https://${HOST}`,
    OMB_LOOPBACK_TRUST: "owner",
  }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk) => log += chunk); child.stderr?.on("data", (chunk) => log += chunk);
  const deadline = Date.now() + hostTimeout(20_000);
  while (Date.now() < deadline) {
    try { if ((await call("/api/health", { local: true })).status === 200) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Owned hosted fixture failed to start:\n${log}`);
}, hostTimeout(30_000));
afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
});

describe("hosted configuration on the open-source server", () => {
  it("keeps the local owner but does not grant shared access", async () => {
    expect((await call("/api/edition", { local: true })).body).toEqual({ edition: "oss", features: [] });
    const health = await call("/api/health", { local: true });
    expect(health.body.capabilities.sharedWorkspaceFullAccess).toBeUndefined();
    expect((await call("/api/auth/session", { local: true })).body.kind).toBe("loopback");
  });

  it("refuses hosted sign-in, email and pairing even for a previously paired device", async () => {
    expect((await call("/api/health/hosted")).status).toBe(503);
    expect((await call("/api/auth/hosted/start")).status).toBe(503);
    expect((await call("/")).status).toBe(503);
    expect((await call("/pair")).status).toBe(503);
    expect((await call("/api/auth/session", { token: pairedToken })).status).toBe(503);
    expect((await call("/api/auth/email/verify", { method: "POST" })).status).toBe(403);
    expect((await call("/api/auth/pair", { method: "POST" })).status).toBe(403);
    expect((await call("/api/auth/pairing", { method: "POST", local: true })).status).toBe(403);
  });

  it("keeps service trust by default even when hosted configuration is incomplete", async () => {
    const fixture = await launchVerificationServer({}, undefined, undefined, undefined, { workspace: "acme" });
    try {
      const session = await fetch(`${fixture.info.url}/api/auth/session`);
      expect(await session.json()).toMatchObject({ kind: "loopback", scopes: ["client"], trust: "service" });
      expect((await fetch(`${fixture.info.url}/api/health/hosted`)).status).toBe(503);
    } finally {
      await fixture.close();
    }
  }, hostTimeout(30_000));
});
