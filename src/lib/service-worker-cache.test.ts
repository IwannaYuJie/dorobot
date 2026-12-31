import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SW_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "sw.js");
const SW_SOURCE = readFileSync(SW_PATH, "utf8");

function makeResponse(contentType: string, ok = true, type = "basic") {
  const headers = new Headers({ "content-type": contentType });
  const response = { url: "https://doro.example/", redirected: false, ok, type, headers, clone: () => ({ ok, type, headers }) };
  return response;
}

function loadServiceWorker(fetchImpl: (request: { url: string }) => Promise<unknown>) {
  const listeners = new Map<string, (event: unknown) => void>();
  const stores = new Map<string, Map<string, unknown>>();
  const openCache = async (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new Map<string, unknown>();
      stores.set(name, store);
    }
    return {
      match: async (req: string | { url: string }) => store!.get(typeof req === "string" ? req : req.url),
      put: async (req: string | { url: string }, res: unknown) => {
        store!.set(typeof req === "string" ? req : req.url, res);
      },
      addAll: async () => undefined,
    };
  };
  const deletedCaches: string[] = [];
  const caches = {
    open: openCache,
    keys: async () => ["dorobot-assets-v1", "dorobot-shell-v1", "dorobot-shell-v2", "dorobot-assets-v2", "other", "dorobot-other", "dorobot-assets-v3", "dorobot-shell-v3", "dorobot-assets-v4", "dorobot-shell-v4", ...stores.keys()],
    delete: async (key: string) => {
      deletedCaches.push(key);
      return stores.delete(key);
    },
  };
  const selfObj = {
    location: { origin: "https://doro.example" },
    addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, fn); },
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  };
  vm.runInNewContext(SW_SOURCE, { self: selfObj, caches, fetch: fetchImpl, URL, Set, Promise });
  return { listeners, stores, deletedCaches, caches };
}

describe("public/sw.js asset cache guard", () => {
  it("bumps cache version to v4 and purges older caches on activate", async () => {
    const sw = loadServiceWorker(async () => makeResponse("application/javascript"));
    const activate = sw.listeners.get("activate");
    expect(activate).toBeTypeOf("function");
    let settled: Promise<unknown> | undefined;
    activate!({ waitUntil: (p: Promise<unknown>) => { settled = p; } });
    await settled;
    expect(sw.deletedCaches).toEqual(["dorobot-assets-v1", "dorobot-shell-v1", "dorobot-shell-v2", "dorobot-assets-v2", "dorobot-assets-v3", "dorobot-shell-v3"]);
    expect(sw.deletedCaches).toContain("dorobot-shell-v1");
  });

  it("refuses to cache 200 text/html SPA fallback responses under /assets/", async () => {
    const htmlRes = makeResponse("text/html; charset=utf-8", true, "basic");
    const sw = loadServiceWorker(async () => htmlRes);
    const onFetch = sw.listeners.get("fetch");
    expect(onFetch).toBeTypeOf("function");

    let responded: Promise<unknown> | undefined;
    const request = {
      method: "GET",
      url: "https://doro.example/assets/stale-chunk-abc123.js",
      mode: "cors",
      headers: new Headers(),
    };
    onFetch!({ request, respondWith: (p: Promise<unknown>) => { responded = p; } });
    const out = await responded;
    expect(out).toBe(htmlRes);
    const assetStore = sw.stores.get("dorobot-assets-v4");
    expect(assetStore).toBeDefined();
    expect(assetStore!.size).toBe(0);
  });

  it("still caches real 200 JavaScript assets under /assets/ in dorobot-assets-v4", async () => {
    const jsRes = makeResponse("application/javascript; charset=utf-8", true, "basic");
    const sw = loadServiceWorker(async () => jsRes);
    const onFetch = sw.listeners.get("fetch");

    let responded: Promise<unknown> | undefined;
    const request = {
      method: "GET",
      url: "https://doro.example/assets/index-abc123.js",
      mode: "cors",
      headers: new Headers(),
    };
    onFetch!({ request, respondWith: (p: Promise<unknown>) => { responded = p; } });
    await responded;
    const assetStore = sw.stores.get("dorobot-assets-v4");
    expect(assetStore?.has(request.url)).toBe(true);
  });

  function navigate(sw: ReturnType<typeof loadServiceWorker>, path: string) {
    let result: Promise<unknown> | undefined;
    sw.listeners.get("fetch")!({
      request: { url: "https://doro.example" + path, method: "GET", headers: new Headers(), mode: "navigate" },
      respondWith: (p: Promise<unknown>) => { result = p; },
    });
    return result;
  }

  it("leaves release and extension metadata to the network", () => {
    const sw = loadServiceWorker(async () => makeResponse("application/json"));
    for (const path of ["/web-release.json", "/extensions/catalog.json"]) {
      let handled = false;
      sw.listeners.get("fetch")!({
        request: { url: "https://doro.example" + path, method: "GET", mode: "cors", headers: new Headers() },
        respondWith: () => { handled = true; },
      });
      expect(handled).toBe(false);
    }
  });

  it("loads the shell and chunks over the network if static cache access fails", async () => {
    const response = makeResponse("text/html");
    const sw = loadServiceWorker(async () => response);
    sw.caches.open = async () => { throw new Error("cache unavailable"); };
    expect(await navigate(sw, "/?_doroReload=123")).toBe(response);
    let asset: Promise<unknown> | undefined;
    sw.listeners.get("fetch")!({
      request: { url: "https://doro.example/assets/a.js", method: "GET", mode: "cors", headers: new Headers() },
      respondWith: (result: Promise<unknown>) => { asset = result; },
    });
    expect(await asset).toBe(response);
  });

  it("shares one shell key across deep links, excluding other navigations even offline", async () => {
    let offline = false;
    const sw = loadServiceWorker(async () => {
      if (offline) throw new Error("offline");
      return makeResponse("text/html; charset=utf-8");
    });
    for (const path of ["/", "/index.html", "/?thread=a&bot=b", "/?thread=c"]) await navigate(sw, path);
    const shell = sw.stores.get("dorobot-shell-v4")!;
    expect([...shell.keys()]).toEqual(["/index.html"]);
    offline = true;
    expect(await navigate(sw, "/?thread=other")).toBe(shell.get("/index.html"));
    for (const path of ["/rail", "/rail.html", "/pair", "/home", "/desktop-viewer", "/mcp-oauth/callback",
      "/api/x", "/.well-known/x", "/mascot/x", "/sw.js", "/unknown", "/assets/page"]) {
      expect(navigate(sw, path)).toBeUndefined();
    }
  });

  it("never seeds fallback from redirected, foreign, non-HTML or failed responses", async () => {
    for (const response of [makeResponse("text/htmlx"), makeResponse("text/html", false), makeResponse("text/html", true, "opaque"),
      { ...makeResponse("text/html"), redirected: true }, { ...makeResponse("text/html"), url: "https://other.example/" }]) {
      const sw = loadServiceWorker(async () => response);
      expect(await navigate(sw, "/")).toBe(response);
      expect(sw.stores.get("dorobot-shell-v4")!.size).toBe(0);
    }
  });
});
