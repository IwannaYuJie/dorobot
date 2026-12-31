// DoroBot lightweight Service Worker
// - Cache-First for content-hashed immutable /assets/*
// - Network-First with offline fallback for controlled App Shell (navigation + icons/manifest)
// - Never caches /api/*, /.well-known/*, SSE streams, or non-GET requests
// - Automatically purges old cache versions on activate

const CACHE_VERSION = "v4";
const ASSET_CACHE = `dorobot-assets-${CACHE_VERSION}`;
const SHELL_CACHE = `dorobot-shell-${CACHE_VERSION}`;
const ACTIVE_CACHES = new Set([ASSET_CACHE, SHELL_CACHE]);

const SHELL_PATHS = new Set([
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/app-icon.svg",
  "/favicon.ico",
  "/app-icon-192.png",
  "/app-icon-512.png",
  "/apple-touch-icon.png",
]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(["/manifest.webmanifest", "/app-icon.svg"]).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => /^dorobot-(assets|shell)-/.test(key) && !ACTIVE_CACHES.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function openStaticCache(name) {
  try {
    return await caches.open(name);
  } catch {
    return null;
  }
}

function isBypassPath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/mcp-oauth/callback" ||
    pathname === "/sw.js" ||
    pathname.startsWith("/mascot/")
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const accept = request.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (isBypassPath(url.pathname)) return;

  const mainShell = url.pathname === "/" || url.pathname === "/index.html";
  if (request.mode === "navigate" && !mainShell) return;

  // 1. Vite content-hashed assets: Cache-First
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      openStaticCache(ASSET_CACHE).then(async (cache) => {
        if (!cache) return fetch(request);
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        const contentType = (response?.headers.get("content-type") || "").toLowerCase();
        if (response && response.ok && response.type === "basic" && !contentType.includes("text/html")) {
          void cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      }),
    );
    return;
  }

  // 2. Navigation & App Shell metadata: Network-First with graceful cache fallback
  if (SHELL_PATHS.has(url.pathname)) {
    event.respondWith(
      openStaticCache(SHELL_CACHE).then(async (cache) => {
        const policy = mainShell ? "no-store" : "no-cache";
        if (!cache) return fetch(request, { cache: policy });
        try {
          const response = await fetch(request, { cache: policy });
          if (response?.ok && response.type === "basic" && !response.redirected &&
              (url.pathname !== "/manifest.webmanifest" || response.headers.get("content-type")?.startsWith("application/manifest+json")) &&
              (!mainShell || (new URL(response.url).origin === self.location.origin &&
                response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/html"))) {
            const key = mainShell ? "/index.html" : request;
            await cache.put(key, response.clone()).catch(() => {});
          }
          return response;
        } catch (err) {
          const fallback = await cache.match(mainShell ? "/index.html" : request);
          if (fallback) return fallback;
          throw err;
        }
      }),
    );
  }
});
