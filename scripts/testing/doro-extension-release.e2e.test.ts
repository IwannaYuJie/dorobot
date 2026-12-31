import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { initialExecutors, initialUi, verifyInitial } from "../verify-doro-extensions.mjs";
import { compiledHost, packageVersion, testHome } from "./doro-web-fixture.ts";

const root = resolve("release/extensions");
const site = resolve("release/dist");
const version = "1.0.0";
const selection = Object.fromEntries(initialExecutors.map(id => [id, version]));
const prepare = (target: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath, [
  join(root, "prepare.mjs"), "--set", "initial", "--root", root, "--host-root", ".", "--install", target, ...args,
], { encoding: "utf8" })).active.executor;

it("pairs both Web entries, five UI extensions and four separate executors, including a selective cold install", () => {
  const release = verifyInitial(root, process.cwd());
  expect(release.host).toBe(packageVersion);
  expect(existsSync("dist/extensions/catalog.json")).toBe(false);
  expect(existsSync("dist/assets/extensions")).toBe(false);
  for (const page of ["index.html", "rail.html"]) {
    expect(readFileSync(join(site, page))).toEqual(readFileSync(join("dist", page)));
  }
  expect(Object.keys(release.ui)).toEqual(initialUi);
  expect(Object.keys(release.executors)).toEqual(initialExecutors);
  const target = join(testHome, "subset");
  expect(prepare(target, "--select", "qq,mail")).toEqual({ qq: version, mail: version });
  expect(existsSync(join(target, "versions/executor/webhook"))).toBe(false);
  expect(prepare(target)).toEqual({ qq: version, mail: version });
  const copy = join(testHome, "changed");
  cpSync(root, copy, { recursive: true });
  appendFileSync(join(copy, "qq", version, "index.mjs"), "\n");
  expect(() => verifyInitial(copy)).toThrow("SHA-256");
}, 30_000);

it("runs dist-server/index.js through cold install, disabled restart, missing executors and full recovery", async () => {
  const home = mkdtempSync(join(testHome, "h2-"));
  const target = join(home, "extensions");
  const saved = join(testHome, "recovery");
  expect(prepare(target)).toEqual(selection);
  cpSync(target, saved, { recursive: true });
  const phrases = "/api/quick-phrases";
  let server = await compiledHost(home, site);
  async function api(path: string, body?: unknown, status = 200) {
    const response = await fetch(server.url + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    const result = await response.json() as any;
    expect(response.status, path + " " + JSON.stringify(result)).toBe(status);
    return result;
  }
  const action = (id: string, name: string, status = 200) => api(`/api/extensions/${id}/${name}`, { version }, status);
  const selected = async () => Object.fromEntries((await api("/api/extensions")).extensions
    .filter((row: { selected: boolean }) => row.selected).map((row: { id: string; version: string }) => [row.id, row.version]));
  async function checkParser(id: string, expected: number) {
    const { credential } = await api("/api/webhooks/" + id + "/address");
    const response = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(response.status, await response.text()).toBe(expected);
  }
  try {
    console.info("cold", server.pid, await selected());
    expect(await selected()).toEqual(selection);
    const catalog = await (await fetch(server.url + "/extensions/catalog.json")).json() as { extensions: { entry: string }[] };
    expect(catalog.extensions).toHaveLength(6);
    for (const { entry } of catalog.extensions) {
      const asset = await fetch(server.url + entry);
      expect(asset.headers.get("content-type")).toContain("javascript");
      await asset.arrayBuffer();
    }
    for (const id of initialExecutors) await action(id, "activate");
    const { phrase } = await api(phrases, { content: "Retained" }, 201);
    const history = readFileSync(join(home, "quick-phrases.json"));
    const { bot } = await api("/api/bots", { name: "Local" }, 201);
    const { webhook } = await api("/api/webhooks", { botId: bot.id, name: "Test", prompt: "Read" }, 201);
    await checkParser(webhook.id, 400);
    for (const id of initialExecutors) await action(id, "disable");
    await server.close();
    expect(prepare(target)).toEqual({});
    server = await compiledHost(home, site);
    console.info("disabled", server.pid, await selected());
    expect(await selected()).toEqual({});
    expect(await api(phrases, undefined, 503)).toMatchObject({ code: "extension_disabled" });
    await checkParser(webhook.id, 503);
    for (const id of initialExecutors) await action(id, "rollback");
    expect(await selected()).toEqual(selection);
    await server.close();
    renameSync(join(target, "versions"), join(testHome, "missing"));
    server = await compiledHost(home, site);
    console.info("missing", server.pid, initialExecutors);
    expect(await selected()).toEqual({});
    for (const id of initialExecutors) await action(id, "activate", 404);
    expect(await api(phrases, { content: "Must not write" }, 503)).toMatchObject({ code: "extension_unavailable" });
    await checkParser(webhook.id, 503);
    expect(readFileSync(join(home, "quick-phrases.json"))).toEqual(history);
    await server.close();
    renameSync(target, join(testHome, "old-selection"));
    renameSync(saved, target);
    server = await compiledHost(home, site);
    console.info("recovered", server.pid, await selected());
    expect(await selected()).toEqual(selection);
    expect((await api(phrases)).phrases).toEqual([phrase]);
    await checkParser(webhook.id, 400);
    for (const id of initialExecutors) await action(id, "rollback");
  } finally {
    await server.close();
  }
}, 150_000);
