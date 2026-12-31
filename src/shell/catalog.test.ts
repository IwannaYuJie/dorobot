// @vitest-environment happy-dom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UI_HOST_API,
  UI_SLOT_KINDS,
  matchesUiCondition,
  validateUiExtensionManifest,
  type UiExtensionManifest,
} from "../../shared/plugin-api/ui";
import {
  createUiCatalogStore,
  extensionStyleRefCount,
  fetchUiCatalog,
  loadUiExtensionModule,
  parseUiCatalog,
  selectUiExtensions,
} from "./catalog";
import { UiCatalogProvider, UiSlot } from "./slots";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: ReturnType<typeof createElement>) {
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  flushSync(() => root!.render(node));
}

async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  document.querySelectorAll("link[data-doro-ext-style]").forEach((el) => el.remove());
  vi.restoreAllMocks();
});

const validEntry = (over: Partial<UiExtensionManifest> = {}): UiExtensionManifest => ({
  id: "chat-head",
  version: "1.0.0",
  hostApi: { min: 1, max: 1 },
  kind: "ui",
  slot: "chat-head",
  entry: "/assets/extensions/chat-head/1.0.0/index.js",
  styles: ["/assets/extensions/chat-head/1.0.0/view.css"],
  ...over,
});

describe("UI extension manifest and catalog", () => {
  it("supports exactly the six shell slots and rejects extra manifest fields", () => {
    expect([...UI_SLOT_KINDS]).toEqual(["page", "chat-head", "message", "composer", "sidebar", "settings"]);
    expect(validateUiExtensionManifest(validEntry()).ok).toBe(true);
    expect(validateUiExtensionManifest({ ...validEntry(), slot: "unknown" }).ok).toBe(false);
    expect(validateUiExtensionManifest({ ...validEntry(), extraField: true }).ok).toBe(false);
    expect(validateUiExtensionManifest({ ...validEntry(), entry: "https://cdn.example/x.js" }).ok).toBe(false);
    expect(validateUiExtensionManifest({ ...validEntry(), entry: "/assets/extensions/../x.js" }).ok).toBe(false);
  });

  it("treats missing catalog (404) or wrong catalog MIME as empty without throwing", async () => {
    const missing = await fetchUiCatalog({
      fetchImpl: (async () => new Response("", { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    expect(missing).toEqual({ entries: [], issues: [] });

    const htmlFallback = await fetchUiCatalog({
      fetchImpl: (async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch,
    });
    expect(htmlFallback.entries).toEqual([]);
    expect(htmlFallback.issues[0]?.reason).toMatch(/content-type/i);
  });

  it("isolates invalid entries while keeping valid siblings in the same catalog", () => {
    const parsed = parseUiCatalog({
      hostApi: UI_HOST_API,
      extensions: [
        validEntry(),
        validEntry({ id: "future", slot: "sidebar", hostApi: { min: 2, max: 3 } }),
        validEntry({ id: "bad-kind", slot: "settings", kind: "executor" as "ui" }),
      ],
    });
    expect(parsed.entries.map((e) => e.id)).toEqual(["chat-head"]);
    expect(parsed.issues).toHaveLength(2);
  });

  it("filters entries by when conditions (mode, surface, role)", () => {
    const entry = validEntry({
      slot: "settings",
      when: { modes: ["advanced"], surfaces: ["desktop"], roles: ["admin"] },
    });
    expect(matchesUiCondition(entry.when, { mode: "advanced", surface: "desktop", role: "admin" })).toBe(true);
    expect(matchesUiCondition(entry.when, { mode: "simple", surface: "desktop", role: "admin" })).toBe(false);
    expect(selectUiExtensions([entry], "settings", { mode: "advanced", surface: "web", role: "admin" })).toEqual([]);
    expect(selectUiExtensions([entry], "settings", { mode: "advanced", surface: "desktop", role: "member" })).toEqual([]);
  });

  it("rejects entry modules with wrong MIME or missing mount() export", async () => {
    await expect(
      loadUiExtensionModule(validEntry(), {
        fetchImpl: (async () => new Response("plain", { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch,
        importModule: async () => ({ mount: () => {} }),
      }),
    ).rejects.toThrow(/MIME mismatch/);

    await expect(
      loadUiExtensionModule(validEntry(), {
        fetchImpl: (async () => new Response("export {}", { status: 200, headers: { "content-type": "text/javascript" } })) as typeof fetch,
        importModule: async () => ({}),
      }),
    ).rejects.toThrow(/must export mount/);
  });

  it("mounts healthy slot, falls back only for broken slot, and cleans up styles and dispose on unmount", async () => {
    const good = validEntry({
      id: "good-head",
      slot: "chat-head",
      entry: "/assets/extensions/good-head/1.0.0/index.js",
      styles: ["/assets/extensions/good-head/1.0.0/view.css"],
    });
    const bad = validEntry({ id: "bad-side", slot: "sidebar", entry: "/assets/extensions/bad-side/1.0.0/index.js", styles: [] });
    const store = createUiCatalogStore([good, bad]);
    const disposed = vi.fn();

    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith(".css")) return new Response(".ext{}", { status: 200, headers: { "content-type": "text/css" } });
      if (target.includes("bad-side")) return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response("export function mount(){}", { status: 200, headers: { "content-type": "text/javascript" } });
    }) as typeof fetch;

    const importModule = async (url: string) => {
      if (url.includes("good-head")) {
        return {
          mount(el: HTMLElement) {
            el.textContent = "Ext Head";
            return disposed;
          },
        };
      }
      throw new Error("should not import bad MIME");
    };

    render(
      createElement(
        UiCatalogProvider,
        { store, autoLoad: false, loader: { fetchImpl, importModule } },
        createElement(UiSlot, { slot: "chat-head", api: {}, fallback: createElement("span", null, "Built-in Head") }),
        createElement(UiSlot, { slot: "sidebar", api: {}, fallback: createElement("span", null, "Built-in Sidebar") }),
      ),
    );
    await flush();

    expect(container!.textContent).toContain("Ext Head");
    expect(container!.textContent).not.toContain("Built-in Head");
    expect(container!.textContent).toContain("Built-in Sidebar");
    expect(document.querySelectorAll('link[data-doro-ext-style="good-head@1.0.0"]')).toHaveLength(1);

    flushSync(() => root!.unmount());
    root = null;
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("link[data-doro-ext-style]")).toHaveLength(0);
  });

  it("releases acquired stylesheets and resets refcount to zero when JS module loading fails", async () => {
    const cssUrl = "/assets/extensions/broken-js/1.0.0/view.css";
    const broken = validEntry({
      id: "broken-js",
      slot: "chat-head",
      entry: "/assets/extensions/broken-js/1.0.0/index.js",
      styles: [cssUrl],
    });
    const store = createUiCatalogStore([broken]);
    let cssFetched = false;
    const statuses: Array<{ status: string; detail?: string }> = [];

    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target === cssUrl) {
        cssFetched = true;
        return new Response(".broken-js{}", { status: 200, headers: { "content-type": "text/css" } });
      }
      return new Response("export function mount(){}", { status: 200, headers: { "content-type": "text/javascript" } });
    }) as typeof fetch;

    const importModule = async () => {
      throw new Error("module import failed");
    };

    render(
      createElement(
        UiCatalogProvider,
        { store, autoLoad: false, loader: { fetchImpl, importModule } },
        createElement(UiSlot, {
          slot: "chat-head",
          api: {},
          fallback: createElement("span", null, "Built-in Head"),
          onStatusChange: (status, detail) => statuses.push({ status, detail }),
        }),
      ),
    );
    await flush();

    expect(cssFetched).toBe(true);
    expect(container!.textContent).toContain("Built-in Head");
    expect(statuses.some((item) => item.status === "error" && item.detail?.includes("module import failed"))).toBe(true);
    expect(document.querySelectorAll("link[data-doro-ext-style]")).toHaveLength(0);
    expect(extensionStyleRefCount(cssUrl)).toBe(0);
  });

  it("deduplicates concurrent loads of the same stylesheet URL and leaves zero links or refcounts when both JS loads fail", async () => {
    const sharedCss = "/assets/extensions/shared-fail/1.0.0/view.css";
    const first = validEntry({
      id: "shared-fail-a",
      slot: "chat-head",
      entry: "/assets/extensions/shared-fail-a/1.0.0/index.js",
      styles: [sharedCss],
    });
    const second = validEntry({
      id: "shared-fail-b",
      slot: "sidebar",
      entry: "/assets/extensions/shared-fail-b/1.0.0/index.js",
      styles: [sharedCss],
    });
    const store = createUiCatalogStore([first, second]);
    let cssFetchCount = 0;
    let resolveCss!: (response: Response) => void;
    const cssDeferred = new Promise<Response>((resolve) => {
      resolveCss = resolve;
    });

    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target === sharedCss) {
        cssFetchCount += 1;
        return cssDeferred;
      }
      return new Response("export function mount(){}", { status: 200, headers: { "content-type": "text/javascript" } });
    }) as typeof fetch;

    const importModule = async (url: string) => {
      throw new Error(`import failed: ${url}`);
    };

    render(
      createElement(
        UiCatalogProvider,
        { store, autoLoad: false, loader: { fetchImpl, importModule } },
        createElement(UiSlot, { slot: "chat-head", api: {}, fallback: createElement("span", null, "Fallback A") }),
        createElement(UiSlot, { slot: "sidebar", api: {}, fallback: createElement("span", null, "Fallback B") }),
      ),
    );
    await flush();
    expect(cssFetchCount).toBe(1);

    resolveCss(new Response(".shared{}", { status: 200, headers: { "content-type": "text/css" } }));
    await flush();

    expect(container!.textContent).toContain("Fallback A");
    expect(container!.textContent).toContain("Fallback B");
    expect(document.querySelectorAll(`link[href="${sharedCss}"]`)).toHaveLength(0);
    expect(document.querySelectorAll("link[data-doro-ext-style]")).toHaveLength(0);
    expect(extensionStyleRefCount(sharedCss)).toBe(0);
  });

  it("keeps one shared stylesheet alive when one concurrent load succeeds and another fails, then removes it on unmount", async () => {
    const sharedCss = "/assets/extensions/shared-mixed/1.0.0/view.css";
    const okEntry = validEntry({
      id: "shared-ok",
      slot: "chat-head",
      entry: "/assets/extensions/shared-ok/1.0.0/index.js",
      styles: [sharedCss],
    });
    const badEntry = validEntry({
      id: "shared-bad",
      slot: "sidebar",
      entry: "/assets/extensions/shared-bad/1.0.0/index.js",
      styles: [sharedCss],
    });
    const store = createUiCatalogStore([okEntry, badEntry]);
    const disposed = vi.fn();
    let cssFetchCount = 0;
    let resolveCss!: (response: Response) => void;
    const cssDeferred = new Promise<Response>((resolve) => {
      resolveCss = resolve;
    });

    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target === sharedCss) {
        cssFetchCount += 1;
        return cssDeferred;
      }
      return new Response("export function mount(){}", { status: 200, headers: { "content-type": "text/javascript" } });
    }) as typeof fetch;

    const importModule = async (url: string) => {
      if (url.includes("shared-ok")) {
        return {
          mount(el: HTMLElement) {
            el.textContent = "Shared Mounted";
            return disposed;
          },
        };
      }
      throw new Error("sibling JS failed");
    };

    render(
      createElement(
        UiCatalogProvider,
        { store, autoLoad: false, loader: { fetchImpl, importModule } },
        createElement(UiSlot, { slot: "chat-head", api: {}, fallback: createElement("span", null, "Fallback OK") }),
        createElement(UiSlot, { slot: "sidebar", api: {}, fallback: createElement("span", null, "Fallback Bad") }),
      ),
    );
    await flush();
    expect(cssFetchCount).toBe(1);

    resolveCss(new Response(".shared-mixed{}", { status: 200, headers: { "content-type": "text/css" } }));
    await flush();

    expect(container!.textContent).toContain("Shared Mounted");
    expect(container!.textContent).toContain("Fallback Bad");
    expect(document.querySelectorAll(`link[href="${sharedCss}"]`)).toHaveLength(1);
    expect(extensionStyleRefCount(sharedCss)).toBe(1);

    flushSync(() => root!.unmount());
    root = null;
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll(`link[href="${sharedCss}"]`)).toHaveLength(0);
    expect(document.querySelectorAll("link[data-doro-ext-style]")).toHaveLength(0);
    expect(extensionStyleRefCount(sharedCss)).toBe(0);
  });

  it("never statically imports extensions/ from src/", () => {
    const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const importRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/g;
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return /\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.") ? [full] : [];
      });
    const offenders: string[] = [];
    for (const file of walk(srcRoot)) {
      if (!existsSync(file)) continue;
      const source = readFileSync(file, "utf8");
      for (const [, specifier] of source.matchAll(importRe)) {
        if (specifier && /(?:^|\/)extensions\//.test(specifier)) {
          offenders.push(`${file} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
