import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { guardStaleChunk } from "../../src/lib/stale-chunk.ts";
import { launchVerificationServer } from "../control-omb.ts";
import { launchChrome, type Chrome } from "./bench-desktop-page.ts";

const home = process.env.OMB_TEST_HOME!;

it.each(["activate", "rollback"])("explains %s on an empty site", (command) => {
  const result = spawnSync(process.execPath, ["scripts/doro-web-release.mjs", command, "--root", home, "--version", "1.0.0"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Web version has not been staged: 1.0.0");
});

it("stops on a reload when storage cannot persist the retry timestamp", () => {
  const reload = vi.fn();
  const navigation = vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as PerformanceNavigationTiming]);
  try {
    expect(guardStaleChunk(new Event("vite:preloadError"), {
      now: Date.now, read: () => null, write() { throw new Error("unavailable"); }, remove() {}, reload,
    })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  } finally {
    navigation.mockRestore();
  }
});

it("keeps pages with and without a worker on the active shell, leaving missing assets uncached", async () => {
  const site = join(home, "site");
  mkdirSync(join(site, "assets"), { recursive: true });
  const activate = (name: string) => {
    const folder = join(site, "versions", name);
    mkdirSync(folder, { recursive: true });
    copyFileSync("public/sw.js", join(folder, "sw.js"));
    copyFileSync("public/app-icon.svg", join(folder, "app-icon.svg"));
    writeFileSync(join(folder, "index.html"), "<title>" + name + "</title>");
    writeFileSync(join(folder, "rail.html"), "<title>rail " + name + "</title>");
    writeFileSync(join(folder, "manifest.webmanifest"), JSON.stringify({ name }));
    writeFileSync(join(site, "assets", name + ".js"), "export default '" + name + "'");
    symlinkSync(join("versions", name), join(site, "next"), "dir");
    renameSync(join(site, "next"), join(site, "current"));
  };
  activate("first");
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, site);
  let chrome: Chrome | undefined;
  try {
    chrome = await launchChrome(process.env.OMB_UI_CHROMIUM!);
    const page = await chrome.newPage({ storage: {} });
    await page.send("Page.navigate", { url: fixture.info.url });
    expect(await page.waitFor("document.title === 'first'", 15_000)).toBe(true);
    expect(await page.evaluate("navigator.serviceWorker.controller === null")).toBe(true);
    const read = (path: string) => page.evaluate(`fetch('${path}').then(async r => [r.status, r.headers.get('content-type'), await r.text()])`);
    expect(await read("/assets/gone.js")).toEqual([404, "text/javascript", ""]);
    expect(await read("/settings")).toEqual([200, "text/html", "<title>first</title>"]);
    await page.evaluate("navigator.serviceWorker.register('/sw.js').then(() => true)");
    expect(await page.waitFor("navigator.serviceWorker.controller", 15_000)).toBe(true);
    expect(await read("/")).toEqual([200, "text/html", "<title>first</title>"]);
    expect(await read("/manifest.webmanifest")).toEqual([200, "application/manifest+json", '{"name":"first"}']);
    activate("second");
    expect(await read("/")).toEqual([200, "text/html", "<title>second</title>"]);
    expect(await read("/rail")).toEqual([200, "text/html", "<title>rail second</title>"]);
    expect(await read("/manifest.webmanifest")).toEqual([200, "application/manifest+json", '{"name":"second"}']);
    expect(await read("/assets/first.js")).toEqual([200, "text/javascript", "export default 'first'"]);
    expect(await read("/assets/gone.js")).toEqual([404, "text/javascript", ""]);
    expect(await page.evaluate("caches.match('/assets/gone.js').then(Boolean)")).toBe(false);
    expect(await page.evaluate("caches.match('/index.html').then(r => r.text())")).toBe("<title>second</title>");
    expect(await page.evaluate("document.title")).toBe("first");
  } finally {
    await chrome?.close();
    await fixture.close();
  }
}, 120_000);
