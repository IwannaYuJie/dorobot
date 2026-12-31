import { build as esbuild } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { activateExtension, disableExtension, stageExtension } from "../doro-web-release.mjs";
import {
  DEFAULT_APP_STORAGE,
  launchDoroBrowser,
  launchH1FixtureHost,
  startLoopbackHttp,
  type DoroBrowser,
  type H1HostHandle,
  type LocalHttpFixture,
} from "./doro-browser.ts";

const testHome = process.env.OMB_TEST_HOME!;
const repoRoot = resolve(import.meta.dirname, "../..");

it("loads built extensions via native ESM, isolates bad MIME/hostApi/throw, and leaves zero leaks across 10 mount/unmount cycles", async () => {
  const work = mkdtempSync(join(testHome, "slots-e2e-"));
  const extSources = join(work, "ext-src");
  const builtOut = join(work, "built");
  const site = join(work, "site");
  mkdirSync(join(extSources, "sample-head"), { recursive: true });
  mkdirSync(join(extSources, "faulty-side"), { recursive: true });
  mkdirSync(join(site, "assets"), { recursive: true });

  // 1. Healthy extension that subscribes, runs an interval, injects DOM, and cleans up in dispose().
  writeFileSync(
    join(extSources, "sample-head", "manifest.json"),
    JSON.stringify({
      id: "sample-head",
      version: "1.0.0",
      hostApi: { min: 1, max: 1 },
      kind: "ui",
      slot: "chat-head",
      entry: "index.ts",
      styles: ["view.css"],
    }, null, 2),
  );
  writeFileSync(join(extSources, "sample-head", "view.css"), ".sample-head-badge { border: 1px solid rgb(12, 34, 56); }\n");
  writeFileSync(
    join(extSources, "sample-head", "index.ts"),
    `export function mount(el: HTMLElement, api: { getLabel: () => string; subscribe: (fn: () => void) => () => void }) {
      const box = document.createElement("button");
      box.type = "button";
      box.className = "sample-head-badge";
      box.setAttribute("data-ext-head", "mounted");
      const render = () => { box.textContent = "EXT:" + api.getLabel(); };
      render();
      el.append(box);
      const unsub = api.subscribe(render);
      const timer = window.setInterval(() => {}, 60_000);
      return () => {
        window.clearInterval(timer);
        unsub();
        box.remove();
      };
    }\n`,
  );

  // 2. Extension that throws during mount to test runtime fault isolation.
  writeFileSync(
    join(extSources, "faulty-side", "manifest.json"),
    JSON.stringify({
      id: "faulty-side",
      version: "1.0.0",
      hostApi: { min: 1, max: 1 },
      kind: "ui",
      slot: "sidebar",
      entry: "index.ts",
    }, null, 2),
  );
  writeFileSync(
    join(extSources, "faulty-side", "index.ts"),
    `export function mount() { throw new Error("synthetic slot failure"); }\n`,
  );

  const builtHead = await buildUiExtension({
    id: "sample-head",
    sourceDir: join(extSources, "sample-head"),
    outDir: builtOut,
    repoRoot,
  });
  const builtFaulty = await buildUiExtension({
    id: "faulty-side",
    sourceDir: join(extSources, "faulty-side"),
    outDir: builtOut,
    repoRoot,
  });
  expect(builtHead.version).toBe("1.0.0");
  expect(builtFaulty.version).toBe("1.0.0");

  stageExtension(builtHead.outDir, site, "sample-head", "1.0.0");
  activateExtension(site, "sample-head", "1.0.0");
  stageExtension(builtFaulty.outDir, site, "faulty-side", "1.0.0");
  activateExtension(site, "faulty-side", "1.0.0");

  // Add a wrong-MIME entry and an incompatible hostApi entry directly to a test catalog to verify isolation.
  const catalogPath = join(site, "extensions", "catalog.json");
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  catalog.extensions.push(
    {
      id: "bad-mime-msg",
      version: "1.0.0",
      hostApi: { min: 1, max: 1 },
      kind: "ui",
      slot: "message",
      entry: "/assets/extensions/bad-mime-msg/1.0.0/index.js",
    },
    {
      id: "future-composer",
      version: "1.0.0",
      hostApi: { min: 99, max: 99 },
      kind: "ui",
      slot: "composer",
      entry: "/assets/extensions/future-composer/1.0.0/index.js",
    },
  );
  writeFileSync(catalogPath, JSON.stringify(catalog, null, 2));

  // Build a tiny browser harness using our real src/shell/slots.tsx and src/shell/catalog.ts.
  const harnessEntry = join(work, "harness.tsx");
  writeFileSync(
    harnessEntry,
    `import { createElement, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { UiCatalogProvider, UiSlot } from ${JSON.stringify(join(repoRoot, "src/shell/slots.tsx"))};

    const subs = new Set<() => void>();
    let label = "Alpha";
    const headApi = {
      getLabel: () => label,
      subscribe: (fn: () => void) => { subs.add(fn); return () => subs.delete(fn); },
    };
    (window as unknown as Record<string, unknown>).__slotHarness = {
      subCount: () => subs.size,
      setLabel: (next: string) => { label = next; for (const fn of subs) fn(); },
    };

    function Harness() {
      const [show, setShow] = useState(true);
      return createElement(
        UiCatalogProvider,
        null,
        createElement("button", { type: "button", id: "toggle-head", onClick: () => setShow((v) => !v) }, "Toggle"),
        show ? createElement(UiSlot, { slot: "chat-head", api: headApi, fallback: createElement("div", { id: "fb-head" }, "Built-in Head") }) : null,
        createElement(UiSlot, { slot: "sidebar", api: {}, fallback: createElement("div", { id: "fb-side" }, "Built-in Sidebar") }),
        createElement(UiSlot, { slot: "message", api: {}, fallback: createElement("div", { id: "fb-msg" }, "Built-in Message") }),
        createElement(UiSlot, { slot: "composer", api: {}, fallback: createElement("div", { id: "fb-comp" }, "Built-in Composer") }),
      );
    }

    createRoot(document.getElementById("root")!).render(createElement(Harness));
    `,
  );
  await esbuild({
    entryPoints: [harnessEntry],
    outfile: join(site, "harness.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    nodePaths: [join(repoRoot, "node_modules")],
  });
  writeFileSync(
    join(site, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
  );

  let server: LocalHttpFixture | undefined;
  let browser: DoroBrowser | undefined;
  let h1Host: H1HostHandle | undefined;

  try {
    server = await startLoopbackHttp((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/assets/extensions/bad-mime-msg/1.0.0/index.js") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("export function mount() {}");
        return;
      }
      const target = pathname === "/" ? join(site, "index.html") : join(site, pathname.replace(/^\/+/, ""));
      if (!existsSync(target)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const ext = target.split(".").pop();
      const mime = ext === "html" ? "text/html" : ext === "js" ? "text/javascript" : ext === "css" ? "text/css" : "application/json";
      res.writeHead(200, { "content-type": mime, "cache-control": "no-cache" });
      res.end(readFileSync(target));
    });

    browser = await launchDoroBrowser();
    const page = await browser.newPage();
    await page.navigate(server.url);
    expect(await page.waitFor("document.querySelector('[data-ext-head=\"mounted\"]')", 15_000)).toBe(true);

    // Healthy slot mounted + styled; faulty, bad-MIME and incompatible-hostApi slots fell back cleanly.
    const initial = await page.evaluate<{
      headText: string;
      borderColor: string;
      fbSide: boolean;
      fbMsg: boolean;
      fbComp: boolean;
      styles: number;
      subs: number;
    }>(`(() => {
      const btn = document.querySelector('[data-ext-head="mounted"]');
      return {
        headText: btn?.textContent ?? "",
        borderColor: btn ? getComputedStyle(btn).borderTopColor : "",
        fbSide: Boolean(document.getElementById("fb-side")),
        fbMsg: Boolean(document.getElementById("fb-msg")),
        fbComp: Boolean(document.getElementById("fb-comp")),
        styles: window.__doroProbe.extStyleLinkCount(),
        subs: window.__slotHarness.subCount(),
      };
    })()`);
    expect(initial.headText).toBe("EXT:Alpha");
    expect(initial.borderColor).toBe("rgb(12, 34, 56)");
    expect(initial.fbSide).toBe(true);
    expect(initial.fbMsg).toBe(true);
    expect(initial.fbComp).toBe(true);
    expect(initial.styles).toBe(1);
    expect(initial.subs).toBe(1);

    // Repeated 10x unmount/remount leak check: DOM nodes, styles, subscriptions and intervals return to baseline.
    await page.evaluate("document.getElementById('toggle-head').click()");
    expect(await page.waitFor("!document.querySelector('[data-ext-head=\"mounted\"]')", 5_000)).toBe(true);
    const baseline = await page.evaluate<{ nodes: number; styles: number; subs: number; intervals: number }>(`({
      nodes: window.__doroProbe.domNodeCount(),
      styles: window.__doroProbe.extStyleLinkCount(),
      subs: window.__slotHarness.subCount(),
      intervals: window.__doroProbe.liveIntervalCount(),
    })`);
    expect(baseline.styles).toBe(0);
    expect(baseline.subs).toBe(0);
    expect(baseline.intervals).toBe(0);

    for (let i = 0; i < 10; i++) {
      await page.evaluate("document.getElementById('toggle-head').click()");
      expect(await page.waitFor("document.querySelector('[data-ext-head=\"mounted\"]')", 5_000)).toBe(true);
      await page.evaluate("document.getElementById('toggle-head').click()");
      expect(await page.waitFor("!document.querySelector('[data-ext-head=\"mounted\"]')", 5_000)).toBe(true);
    }

    const after = await page.evaluate<{ nodes: number; styles: number; subs: number; intervals: number }>(`({
      nodes: window.__doroProbe.domNodeCount(),
      styles: window.__doroProbe.extStyleLinkCount(),
      subs: window.__slotHarness.subCount(),
      intervals: window.__doroProbe.liveIntervalCount(),
    })`);
    expect(after).toEqual(baseline);

    // Disabling sample-head reverts cleanly to built-in head on reload.
    disableExtension(site, "sample-head");
    await page.reload();
    expect(await page.waitFor("document.getElementById('fb-head')", 10_000)).toBe(true);
    expect(await page.evaluate("window.__doroProbe.extStyleLinkCount()")).toBe(0);
    await page.close();

    // Verify full real built Web app works completely when no extension catalog is installed (404).
    const distDir = join(repoRoot, "dist");
    if (existsSync(join(distDir, "index.html"))) {
      h1Host = await launchH1FixtureHost({ site: distDir });
      const appPage = await browser.newPage({ storage: DEFAULT_APP_STORAGE });
      await appPage.navigate(h1Host.url);
      expect(await appPage.waitFor("document.querySelector('[data-sidebar-bot-row], [data-chathead-pill]')", 30_000)).toBe(true);
      const catalogRes = await fetch(`${h1Host.url}/extensions/catalog.json`);
      expect(catalogRes.status).toBe(404);
      expect(await appPage.evaluate("window.__doroProbe.pageErrors()")).toEqual([]);
      await appPage.close();
    }
  } finally {
    await h1Host?.close();
    await browser?.close();
    await server?.close();
  }
}, 180_000);
