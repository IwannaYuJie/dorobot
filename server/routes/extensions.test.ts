import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ServerResponse, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExtensionHost } from "../boot/extensions.ts";
import { createExtensionCatalog, probeEntry } from "../host/extensions/catalog.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createExtensionRoutes } from "./extensions.ts";
import { PASS } from "./table.ts";

const first = "1.0.0", next = "1.0.1";
const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const limited: RequestAuth = { kind: "loopback", scopes: ["client"] };
const refusal = vi.fn((auth: RequestAuth) => auth === owner ? null : "Admin permission required.");
let dir: string;
let host: ReturnType<typeof createExtensionHost>;

function install(version: string, kind: "executor" | "ui" = "executor") {
  const key = { kind, id: "sample", version };
  const src = join(dir, "packages", kind, version);
  mkdirSync(src, { recursive: true });
  const manifest = { ...key, entry: "index.ts", hostApi: { min: 1, max: 1 } };
  writeFileSync(join(src, "manifest.json"), JSON.stringify(manifest));
  copyFileSync(join(import.meta.dirname, "../testing/fake-extension.ts"), join(src, manifest.entry));
  createExtensionCatalog(join(dir, "extensions"), probeEntry).stage(src, key);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "extension-api-"));
  host = createExtensionHost(dir, () => [{ id: "sample", version: first, waiting: ["job"], scheduled: ["daily"] }]);
  install(first);
  install(next);
});
afterEach(async () => {
  await host.close();
  rmSync(dir, { force: true, recursive: true });
});

async function request(action?: string, version = first, auth = owner, kind = "executor") {
  const route = createExtensionRoutes(host, refusal);
  const path = "/api/extensions" + (action ? "/sample/" + action : "");
  const req = {} as IncomingMessage;
  const res = new ServerResponse(req);
  let status = 0, body: unknown;
  const result = await route({
    method: action ? "POST" : "GET", path, auth, req, res, url: new URL(path, "http://localhost"),
    readBody: async () => ({ kind, version }),
    json: (_, code, value) => { status = code; body = value; },
  });
  expect(result).not.toBe(PASS);
  return { status, body };
}

it("uses the existing owner decision for both endpoints and only selects local versions", async () => {
  for (const action of [undefined, "activate"]) {
    expect(await request(action, first, limited)).toMatchObject({ status: 403, body: { code: "forbidden" } });
    expect(refusal).toHaveBeenLastCalledWith(limited);
  }
  expect((await request("activate", "../../other")).status).toBe(404);
  expect((await request("stage")).status).toBe(400);
  expect(host.current("sample")).toBeUndefined();
  expect((await request()).body).toMatchObject({ extensions: [
    { version: first, selected: false, refs: 0, waiting: ["job"], scheduled: ["daily"] },
    { version: next, selected: false, refs: 0, waiting: [], scheduled: [] },
  ] });
});

it("keeps selections independent, handles rollback and never enables a restored or disabled package on refresh", async () => {
  install(first, "ui");
  expect((await request("activate", first, owner, "ui")).status).toBe(200);
  expect((await request("activate", next)).status).toBe(200);
  expect((await request("rollback")).status).toBe(200);
  expect(host.current("sample")).toBe(first);
  expect((await request("disable", next)).status).toBe(400);
  expect((await request("disable")).status).toBe(200);
  expect((await request("uninstall")).status).toBe(200);
  expect((await request("activate")).status).toBe(404);
  expect((await request("restore")).status).toBe(200);
  await host.close();
  host = createExtensionHost(dir);
  expect((await request()).status).toBe(200);
  expect(host.list().filter(row => row.selected)).toMatchObject([{ kind: "ui", version: first }]);
  expect(host.current("sample")).toBeUndefined();
});

it("drains an old version before moving its files without holding up new work", async () => {
  await request("activate");
  const folder = join(dir, "extensions/versions/executor/sample", first);
  const pending = host.invoke("sample", "delayed", "first");
  await host.invoke("sample", "echo", null);
  expect(host.list()[0]).toMatchObject({ refs: 1, selected: true });
  await request("activate", next);
  expect((await request("uninstall")).status).toBe(200);
  expect(host.list()[0]).toMatchObject({ draining: true, uninstalling: true });
  await expect(host.invoke("sample", "echo", null)).resolves.toMatchObject({ version: next });
  writeFileSync(join(folder, "finish"), "");
  await expect(pending).resolves.toMatchObject({ version: first });
  expect(existsSync(folder)).toBe(false);
  expect(host.list().find(row => row.archived)).toMatchObject({ version: first, refs: 0 });
  expect(host.current("sample")).toBe(next);
});
