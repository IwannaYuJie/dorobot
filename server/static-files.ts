// The desktop bundle served from OMB_STATIC_DIR: content types, cache rules and the SPA fallback.
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, join } from "node:path";

import { webRoot } from "./host/web-root.ts";

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Never framed (a hidden frame could act on a pair or sign-in page unseen), and no Referer. */
const PAGE_HEADERS = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } as const;

/** Pages with an entry of their own: the app, and the desktop window's rail of places. */
const PAGES: Record<string, string> = { "/": "/index.html", "/rail": "/rail.html" };

/** Public by design: the same bundle anyone can download, with no secrets, and /pair must load before a session exists. */
export function serveStatic(res: ServerResponse, path: string, staticDir: string | null): boolean {
  if (!staticDir) return false;
  const safe = PAGES[path] ?? path.replace(/\.\./g, "");
  const root = webRoot(staticDir, safe);
  const file = join(root, safe);
  const ext = extname(file).toLowerCase();
  const type = MIME[ext] ?? "application/octet-stream";
  try {
    const data = readFileSync(file);
    // Vite content-hashes every file under /assets/, so those URLs are immutable while public/ has no assets/ dir.
    const isServiceWorker = safe === "/sw.js";
    const cache = safe.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : safe === "/index.html" || isServiceWorker ? "no-store, no-cache, must-revalidate" : "no-cache";
    res.writeHead(200, {
      "content-type": type,
      ...(type === "text/html" ? PAGE_HEADERS : {}),
      ...(isServiceWorker ? { "service-worker-allowed": "/" } : {}),
      "cache-control": cache,
    });
    res.end(data);
    return true;
  } catch {
    if (safe.startsWith("/assets/") || ext in MIME) {
      res.writeHead(404, { "content-type": type, "cache-control": "no-store" });
      res.end();
      return true;
    }
    try {
      const data = readFileSync(join(root, "index.html"));
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store, no-cache, must-revalidate", ...PAGE_HEADERS });
      res.end(data);
      return true;
    } catch {
      return false;
    }
  }
}
