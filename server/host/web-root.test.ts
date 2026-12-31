import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";

import { serveStatic } from "../static-files.ts";

const home = process.env.OMB_TEST_HOME!;
const site = join(home, "site");
const dist = join(home, "dist");

function get(path: string, root = site) {
  const reply = { status: 0, headers: {} as Record<string, string>, body: "" };
  const res = {
    writeHead(status: number, headers: Record<string, string>) { Object.assign(reply, { status, headers }); },
    end(bytes?: Buffer) { reply.body = bytes?.toString() ?? ""; },
  };
  expect(serveStatic(res as unknown as ServerResponse, path, root)).toBe(true);
  return reply;
}

function install(folder: string, name: string) {
  mkdirSync(folder, { recursive: true });
  for (const path of ["index.html", "rail.html", "sw.js", "manifest.webmanifest", "web-release.json"]) {
    writeFileSync(join(folder, path), name + "/" + path);
  }
}

it("resolves an ordinary dist as well as a changing shell and one shared asset pool", () => {
  install(dist, "packaged");
  expect(get("/", dist).body).toBe("packaged/index.html");
  expect(get("/rail", dist).body).toBe("packaged/rail.html");
  mkdirSync(join(site, "assets"), { recursive: true });
  for (const name of ["first", "second"]) {
    install(join(site, "versions", name), name);
    writeFileSync(join(site, "assets", name + ".js"), name);
    symlinkSync(join("versions", name), join(site, "next"), "dir");
    renameSync(join(site, "next"), join(site, "current"));
    for (const [path, file] of Object.entries({
      "/": "index.html", "/settings": "index.html", "/rail": "rail.html", "/sw.js": "sw.js",
      "/manifest.webmanifest": "manifest.webmanifest", "/web-release.json": "web-release.json",
    })) {
      const reply = get(path);
      expect(reply.body).toBe(name + "/" + file);
      expect(reply.headers["cache-control"]).toContain("no-cache");
    }
    expect(get("/sw.js").headers["service-worker-allowed"]).toBe("/");
    expect(get("/assets/first.js")).toMatchObject({
      status: 200, body: "first", headers: { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" },
    });
  }
});

it.each([
  ["/assets/missing-abc123.js", "text/javascript"], ["/missing.mjs", "text/javascript"],
  ["/missing.css", "text/css"], ["/assets/a.css", "text/css"], ["/web-release.json", "application/json"],
  ["/.vite/manifest.json", "application/json"], ["/manifest.webmanifest", "application/manifest+json"],
])("returns a typed non-cacheable 404 for %s in either layout", (path, type) => {
  const root = join(home, "missing", path.slice(1).replaceAll("/", "-"));
  for (const folder of [root, join(root, "current")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.html"), "<html>app</html>");
    expect(get(path, root)).toEqual({ status: 404, body: "", headers: { "content-type": type, "cache-control": "no-store" } });
    expect(get("/settings/profile", root).body).toBe("<html>app</html>");
  }
});
