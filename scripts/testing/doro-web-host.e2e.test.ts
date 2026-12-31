import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

import { openSse } from "../../server/testing/sse.ts";
import { runControlOmb } from "../control-omb.ts";
import { request } from "../mcp-server.ts";
import { compiledHost, health, packagedSite, sourceHost, testHome } from "./doro-web-fixture.ts";

async function checkShell(url: string, folder: string) {
  for (const [path, file, type] of [
    ["/", "index.html", "text/html"], ["/rail", "rail.html", "text/html"],
    ["/sw.js", "sw.js", "text/javascript"], ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
  ]) {
    const response = await fetch(url + path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("cache-control")).toContain("no-cache");
    expect(await response.text()).toBe(readFileSync(join(folder, file), "utf8"));
  }
  const asset = readFileSync(join(folder, "index.html"), "utf8").match(/src="(\/assets\/[^"]+\.js)"/)![1];
  const response = await fetch(url + asset);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript");
  expect(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(folder, asset)))).toBe(true);
  return asset;
}

async function checkSwitch(site: ReturnType<typeof packagedSite>, url: string, pid: number) {
  const old = await checkShell(url, site.previous);
  site.candidate();
  const next = await checkShell(url, resolve("dist"));
  if (process.env.DORO_PREVIOUS_DIST) expect(next).not.toBe(old);
  const prior = await fetch(url + old);
  expect(prior.status).toBe(200);
  expect(Buffer.from(await prior.arrayBuffer()).equals(readFileSync(join(site.previous, old)))).toBe(true);
  expect((await health(url)).pid).toBe(pid);
  site.old();
  expect(await checkShell(url, site.previous)).toBe(old);
  expect((await health(url)).pid).toBe(pid);
  return { old, next };
}

it("boots the compiled CLI and index.js, then reopens the same sample with the packaged dist", async () => {
  const site = packagedSite();
  const data = join(testHome, "compiled");
  const first = await compiledHost(data, site.site);
  let sample: string;
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Web sample", "--url", first.url]) as { bot: { id: string } };
    sample = bot.id;
    const assets = await checkSwitch(site, first.url, first.pid);
    console.info("H1 compiled stable", JSON.stringify({ cli: first.cli, pid: first.pid, sample, ...assets }));
  } finally {
    await first.close();
  }
  const fallback = await compiledHost(data);
  try {
    const asset = await checkShell(fallback.url, resolve("dist"));
    const { bots } = await request("/api/bots", {}, fallback.url);
    expect(bots).toContainEqual(expect.objectContaining({ id: sample, name: "Web sample" }));
    console.info("H1 compiled dist", JSON.stringify({ cli: fallback.cli, pid: fallback.pid, sample, asset }));
  } finally {
    await fallback.close();
  }
}, 150_000);

it("serves the ninth argument from source without taking over API, events or the environment", async () => {
  const site = packagedSite();
  const host = await sourceHost(site.site);
  const { url, pid } = host.info;
  try {
    expect(await runControlOmb(["doctor", "--url", url])).toMatchObject({ ok: true });
    const assets = await checkSwitch(site, url, pid);
    expect(await request("/.well-known/openmausbot/environment", {}, url)).toMatchObject({ environmentId: expect.any(String) });
    const missing = await fetch(url + "/api/no-web-file");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toMatch(/^application\/json/);
    const stream = await openSse(url + "/api/events");
    try {
      const hello = await stream.until(f => f.kind === "hello");
      expect(hello.cursor).toMatch(/^[a-f0-9]+:\d+$/);
      console.info("H1 source", JSON.stringify({ pid, cursor: hello.cursor, ...assets }));
    } finally {
      stream.close();
    }
  } finally {
    await host.close();
  }
}, 90_000);
