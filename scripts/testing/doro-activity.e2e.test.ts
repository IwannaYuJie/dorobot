import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActivityPanel } from "../../src/components/ActivityPanel.tsx";
import { useTurnNow } from "../../src/components/NowCard.tsx";
import type { LiveFrameListener } from "../../src/lib/live-events.ts";
import { createActivityPanelController } from "../../src/shell/activity-api.ts";
import { createUiCatalogStore, defaultUiCatalogStore } from "../../src/shell/catalog.ts";
import { UiCatalogProvider } from "../../src/shell/slots.tsx";
import { createAppStore } from "../../src/state/app-store.ts";
import { initialState, reducer, type Action, type AppState, type Bot, type Message } from "../../src/state/store.tsx";
import { StoreSourceContext, type StoreSource } from "../../src/state/store-context.ts";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { activateExtension, disableExtension, stageExtension } from "../doro-web-release.mjs";
import { request } from "../mcp-server.ts";
import {
  DEFAULT_APP_STORAGE,
  launchDoroBrowser,
  launchH1FixtureHost,
  type DoroBrowser,
  type H1HostHandle,
} from "./doro-browser.ts";

const testHome = process.env.OMB_TEST_HOME!;
const repoRoot = resolve(import.meta.dirname, "../..");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function stageDistAsSite(distDir: string, root: string): { site: string; entryPath: string; shellDigest: string; indexDigest: string } {
  const site = join(root, "site");
  const versionDir = join(site, "versions", "web-candidate");
  mkdirSync(versionDir, { recursive: true });
  cpSync(distDir, versionDir, { recursive: true });
  for (const entry of readdirSync(join(versionDir, "assets"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const from = join(entry.parentPath, entry.name);
    const shared = join(site, relative(versionDir, from));
    mkdirSync(dirname(shared), { recursive: true });
    if (!existsSync(shared)) linkSync(from, shared);
  }
  symlinkSync(join("versions", "web-candidate"), join(site, "next"), "dir");
  renameSync(join(site, "next"), join(site, "current"));

  const indexHtml = readFileSync(join(site, "current", "index.html"), "utf8");
  const match = indexHtml.match(/<script[^>]+type="module"[^>]+src="(\/assets\/[^"]+\.js)"/);
  if (!match?.[1]) throw new Error("Could not find shell entry script in dist/index.html");
  const entryPath = match[1];
  const shellDigest = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
  const indexDigest = sha256(indexHtml);
  return { site, entryPath, shellDigest, indexDigest };
}

it("keeps shell free of activity view code, avoids extra SSE/subscriptions, and supports standalone release, disable, fault isolation and restore", async () => {
  // 1. Controller subscription & zero-polling check across 10 open/switch/close cycles.
  const liveListeners = new Set<LiveFrameListener>();
  const fetchedUrls: string[] = [];
  const jumped: string[] = [];
  let closed = 0;

  const controller = createActivityPanelController({
    target: {
      botId: "b-alpha",
      botName: "Alpha",
      threadId: "t-main",
      threadIds: ["t-main", "t-other"],
      focus: { botId: "b-alpha", threadId: "t-other", turnId: "turn-focus" },
    },
    close: () => { closed += 1; },
    jumpToThread: (threadId) => { jumped.push(threadId); },
    settleMs: 25,
    fetchImpl: (async (url: string | URL | Request) => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({
        rows: [
          {
            at: "2026-12-30T09:00:00.000Z",
            threadId: "t-other",
            turnId: "turn-focus",
            tool: "Bash",
            app: null,
            label: "Run build",
            summary: "pnpm typecheck",
            outcome: "ran",
          },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    subscribeLive: (listener) => {
      liveListeners.add(listener);
      return () => { liveListeners.delete(listener); };
    },
  });

  for (let i = 0; i < 10; i++) {
    const stop = controller.start();
    expect(liveListeners.size).toBe(1);
    stop();
    expect(liveListeners.size).toBe(0);
  }

  const stopActive = controller.start();
  await new Promise((r) => setTimeout(r, 20));
  expect(liveListeners.size).toBe(1);
  expect(controller.api.snapshot().rows?.[0]).toMatchObject({
    threadId: "t-other",
    focused: true,
    current: false,
    label: "Run build",
  });
  controller.api.jumpToThread("t-other");
  expect(jumped).toEqual(["t-other"]);
  controller.api.close();
  expect(closed).toBe(1);

  const countBefore = fetchedUrls.length;
  for (const listener of liveListeners) {
    listener.onFrame({
      kind: "runtime",
      event: { eventId: "e-other", provider: "codex", threadId: "unrelated", createdAt: "2026-12-30T09:01:00.000Z", type: "turn.completed", ok: true },
    });
  }
  await new Promise((r) => setTimeout(r, 50));
  expect(fetchedUrls.length).toBe(countBefore);

  for (const listener of liveListeners) {
    listener.onFrame({
      kind: "runtime",
      event: { eventId: "e-match", provider: "codex", threadId: "t-main", createdAt: "2026-12-30T09:02:00.000Z", type: "turn.completed", ok: true },
    });
  }
  await new Promise((r) => setTimeout(r, 60));
  expect(fetchedUrls.length).toBe(countBefore + 1);
  stopActive();
  expect(liveListeners.size).toBe(0);

  // 2. Static dependency graph & Vite shell bundle audit: shell must not contain activity view implementation.
  const activityHostSource = readFileSync(join(repoRoot, "src/components/ActivityPanel.tsx"), "utf8");
  expect(activityHostSource).not.toContain("@/lib/activity");
  expect(activityHostSource).not.toContain("groupActivityByDay");
  expect(activityHostSource).not.toContain("ActivityLine");
  expect(activityHostSource).not.toContain("extensions/activity");

  const distDir = join(repoRoot, "dist");
  expect(existsSync(join(distDir, "index.html")), "Run pnpm exec vite build before activity E2E").toBe(true);

  const assetJsFiles = readdirSync(join(distDir, "assets"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => entry.name);
  const activityChunks = assetJsFiles.filter((file) => file.startsWith("ActivityPanel-"));
  expect(activityChunks.length).toBeGreaterThanOrEqual(1);
  const activityChunkText = readFileSync(join(distDir, "assets", activityChunks[0]!), "utf8");
  expect(activityChunkText).toContain("data-activity-unavailable");

  const forbiddenShellMarkers = [
    "doro-ext-activity",
    "groupActivityByDay",
    "formatActivityTime",
    "outcomeChip",
    "data-activity-focused",
    "data-activity-filter-kind",
  ];
  const shellMatches: Record<string, string[]> = {};
  for (const file of assetJsFiles) {
    const content = readFileSync(join(distDir, "assets", file), "utf8");
    const hits = forbiddenShellMarkers.filter((marker) => content.includes(marker));
    if (hits.length > 0) shellMatches[file] = hits;
  }
  expect(shellMatches, "Vite shell bundle must not contain extracted activity view code").toEqual({});

  // 3. Real headless Chromium E2E on isolated H1 host.
  const work = mkdtempSync(join(testHome, "activity-e2e-"));
  const builtOut = join(work, "built-extensions");
  const { site, entryPath, shellDigest: shellDigestBefore, indexDigest: indexDigestBefore } = stageDistAsSite(distDir, work);

  const v1 = await buildUiExtension({ id: "activity", outDir: builtOut, repoRoot });
  expect(v1.version).toBe("1.0.0");
  stageExtension(v1.outDir, site, "activity", "1.0.0");
  activateExtension(site, "activity", "1.0.0");

  let host: H1HostHandle | undefined;
  let browser: DoroBrowser | undefined;
  try {
    host = await launchH1FixtureHost({ site, compiled: false });
    const { url, pid: hostPidBefore, dataDir } = host;

    // Create two bots: Alpha (with main + second task thread) and Beta.
    const alphaCreated = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Alpha" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const betaCreated = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Beta" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const alphaId = alphaCreated.bot.id;
    const alphaMainThread = alphaCreated.bot.threadId;
    await request(`/api/bots/${alphaId}`, { method: "PATCH", body: JSON.stringify({ mainThreadChoice: alphaMainThread }) }, url);
    const alphaOtherTask = (await request(`/api/bots/${alphaId}/tasks`, { method: "POST", body: JSON.stringify({ title: "Audit Task" }) }, url)) as {
      task?: { threadId: string };
      bot?: { threadId: string };
    };
    const alphaOtherThread = alphaOtherTask.task?.threadId ?? alphaOtherTask.bot?.threadId ?? "";
    expect(alphaOtherThread).toBeTruthy();
    await request(`/api/bots/${alphaId}/tasks/${alphaMainThread}/select`, { method: "POST", body: "{}" }, url).catch(() => {});

    // Seed real server activity logs read by `/api/bots/:id/activity` (no mocked fetch in browser).
    const eventsDir = join(dataDir, "events");
    mkdirSync(eventsDir, { recursive: true });
    writeFileSync(
      join(eventsDir, `${alphaMainThread}.ndjson`),
      [
        JSON.stringify({
          provider: "claude",
          threadId: alphaMainThread,
          eventId: "ev-a1",
          turnId: "turn-a1",
          createdAt: "2026-12-30T08:10:00.000Z",
          type: "item.started",
          itemId: "tool-a1",
          itemType: "tool",
          title: "Bash",
          step: { activity: "run", target: "ls -la" },
        }),
        JSON.stringify({
          provider: "claude",
          threadId: alphaMainThread,
          eventId: "ev-a1-end",
          turnId: "turn-a1",
          createdAt: "2026-12-30T08:10:02.000Z",
          type: "item.completed",
          itemId: "tool-a1",
          itemType: "tool",
          title: "Bash",
          ok: true,
        }),
        JSON.stringify({
          provider: "claude",
          threadId: alphaMainThread,
          eventId: "ev-a2",
          turnId: "turn-a2",
          createdAt: "2026-12-30T08:12:00.000Z",
          type: "item.started",
          itemId: "tool-a2",
          itemType: "tool",
          title: "Write",
          step: { activity: "edit", target: "deploy.yaml" },
        }),
        JSON.stringify({
          provider: "claude",
          threadId: alphaMainThread,
          eventId: "ev-a2-end",
          turnId: "turn-a2",
          createdAt: "2026-12-30T08:12:02.000Z",
          type: "item.completed",
          itemId: "tool-a2",
          itemType: "tool",
          title: "Write",
          ok: false,
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(eventsDir, `${alphaOtherThread}.ndjson`),
      [
        JSON.stringify({
          provider: "claude",
          threadId: alphaOtherThread,
          eventId: "ev-other-1",
          turnId: "turn-other-1",
          createdAt: "2026-12-30T08:15:00.000Z",
          type: "item.started",
          itemId: "tool-other-1",
          itemType: "tool",
          title: "Read",
          step: { activity: "read", target: "README.md" },
        }),
        JSON.stringify({
          provider: "claude",
          threadId: alphaOtherThread,
          eventId: "ev-other-1-end",
          turnId: "turn-other-1",
          createdAt: "2026-12-30T08:15:01.000Z",
          type: "item.completed",
          itemId: "tool-other-1",
          itemType: "tool",
          title: "Read",
          ok: true,
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(eventsDir, `${betaCreated.bot.threadId}.ndjson`),
      [
        JSON.stringify({
          provider: "claude",
          threadId: betaCreated.bot.threadId,
          eventId: "ev-b1",
          turnId: "turn-b1",
          createdAt: "2026-12-30T08:20:00.000Z",
          type: "item.started",
          itemId: "tool-b1",
          itemType: "tool",
          title: "WebSearch",
          step: { activity: "search", target: "beta-probe" },
        }),
        JSON.stringify({
          provider: "claude",
          threadId: betaCreated.bot.threadId,
          eventId: "ev-b1-end",
          turnId: "turn-b1",
          createdAt: "2026-12-30T08:20:01.000Z",
          type: "item.completed",
          itemId: "tool-b1",
          itemType: "tool",
          title: "WebSearch",
          ok: true,
        }),
      ].join("\n") + "\n",
    );

    const apiAlpha = (await request(`/api/bots/${alphaId}/activity?limit=300`, {}, url)) as { rows: Array<{ tool: string; outcome: string; threadId: string }> };
    expect(apiAlpha.rows.length).toBeGreaterThanOrEqual(3);

    browser = await launchDoroBrowser();
    const storage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
    const probeScript = `
      Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });
      (() => {
        const NativeES = window.EventSource;
        const sse = { opened: 0, live: 0 };
        window.__sseProbe = sse;
        window.EventSource = function(url, init) {
          sse.opened += 1;
          sse.live += 1;
          const es = new NativeES(url, init);
          const origClose = es.close.bind(es);
          let closedFlag = false;
          es.close = () => {
            if (!closedFlag) { closedFlag = true; sse.live -= 1; }
            return origClose();
          };
          return es;
        };
        window.EventSource.prototype = NativeES.prototype;
        const nativeFetch = window.fetch.bind(window);
        window.__activityFetchCount = 0;
        window.fetch = (input, init) => {
          const target = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url);
          if (target.includes("/activity")) window.__activityFetchCount += 1;
          return nativeFetch(input, init);
        };
      })();
    `;

    const page = await browser.newPage({ storage, initScript: probeScript });
    await page.navigate(url);
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Alpha')", 15_000)).toBe(true);

    const sseBeforeOpen = await page.evaluate<{ opened: number; live: number }>("window.__sseProbe");
    expect(sseBeforeOpen.live).toBe(1);

    // Open Bot panel -> click Activity row -> extension mounts in page slot.
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-panel-item=\"activity\"]:not([disabled])')", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-panel-item=\"activity\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-activity-extension=\"activity\"][data-activity-version=\"1.0.0\"]') && document.querySelectorAll('[data-activity-row]').length >= 3", 15_000)).toBe(true);

    // Still strictly 1 live SSE connection (no extra stream opened by ActivityPanel).
    const sseAfterOpen = await page.evaluate<{ opened: number; live: number }>("window.__sseProbe");
    expect(sseAfterOpen.live).toBe(1);
    expect(sseAfterOpen.opened).toBe(sseBeforeOpen.opened);

    // Filter by failed outcome -> only failed record visible; clear back to all.
    await page.evaluate("document.querySelector('[data-activity-filter-kind=\"failed\"]')?.click()");
    expect(await page.waitFor("document.querySelectorAll('[data-activity-row]').length === 1", 5_000)).toBe(true);
    const failedOutcome = await page.evaluate<string>("document.querySelector('[data-activity-row]')?.getAttribute('data-activity-outcome') || ''");
    expect(failedOutcome).toBe("failed");
    await page.evaluate("document.querySelector('[data-activity-filter-kind=\"all\"]')?.click()");
    expect(await page.waitFor("document.querySelectorAll('[data-activity-row]').length >= 3", 5_000)).toBe(true);

    // Text filter matches summary/tool accurately.
    await page.evaluate(`(() => {
      const input = document.querySelector('[data-activity-filter]');
      input.value = 'README.md';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("document.querySelectorAll('[data-activity-row]').length === 1", 5_000)).toBe(true);
    const filteredThread = await page.evaluate<string>("document.querySelector('[data-activity-row]')?.getAttribute('data-activity-thread') || ''");
    expect(filteredThread).toBe(alphaOtherThread);

    // Clicking the cross-thread record switches Alpha to Audit Task thread!
    await page.evaluate("document.querySelector('[data-activity-row]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-chathead-conversation]')?.textContent?.includes('Audit Task')", 15_000)).toBe(true);

    // Clear filter and click manual reload.
    await page.evaluate(`(() => {
      const input = document.querySelector('[data-activity-filter]');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-activity-reload]')?.click();
    })()`);
    expect(await page.waitFor("document.querySelectorAll('[data-activity-row]').length >= 3", 5_000)).toBe(true);

    // Switch bot to Beta while Activity is open -> Activity updates to Beta's records with zero extra SSE.
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${betaCreated.bot.id}"]')?.click()`);
    expect(await page.waitFor(`document.querySelector('[data-activity-bot="${betaCreated.bot.id}"]') && document.querySelector('[data-activity-list]')?.textContent?.includes('beta-probe')`, 15_000)).toBe(true);
    expect((await page.evaluate<{ live: number }>("window.__sseProbe")).live).toBe(1);

    // Close panel via extension close button -> aside unmounts cleanly.
    await page.evaluate("document.querySelector('[data-activity-close]')?.click()");
    expect(await page.waitFor("!document.querySelector('[data-activity-extension]')", 10_000)).toBe(true);

    // Standalone hot-update of ONLY activity -> v1.0.1 (no shell rebuild, same host PID).
    const v2Src = join(work, "activity-v2");
    cpSync(join(repoRoot, "extensions/activity"), v2Src, { recursive: true });
    const v2Manifest = JSON.parse(readFileSync(join(v2Src, "manifest.json"), "utf8"));
    v2Manifest.version = "1.0.1";
    writeFileSync(join(v2Src, "manifest.json"), JSON.stringify(v2Manifest, null, 2) + "\n");
    const v2Code = readFileSync(join(v2Src, "index.ts"), "utf8")
      .replace('const EXTENSION_VERSION = "1.0.0";', 'const EXTENSION_VERSION = "1.0.1";')
      .replace("titleText.textContent = snap.labels.title;", 'titleText.textContent = `${snap.labels.title} · v2`;');
    writeFileSync(join(v2Src, "index.ts"), v2Code);

    const v2 = await buildUiExtension({ id: "activity", sourceDir: v2Src, outDir: builtOut, repoRoot });
    expect(v2.version).toBe("1.0.1");
    stageExtension(v2.outDir, site, "activity", "1.0.1");
    activateExtension(site, "activity", "1.0.1");

    const shellDigestAfter = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
    const indexDigestAfter = sha256(readFileSync(join(site, "current", "index.html"), "utf8"));
    const healthAfter = (await request("/api/health", {}, url)) as { pid: number };
    expect(shellDigestAfter).toBe(shellDigestBefore);
    expect(indexDigestAfter).toBe(indexDigestBefore);
    expect(healthAfter.pid).toBe(hostPidBefore);

    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Alpha')", 15_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-panel-item=\"activity\"]:not([disabled])')", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-panel-item=\"activity\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-activity-extension=\"activity\"][data-activity-version=\"1.0.1\"]') && document.querySelector('[data-activity-extension]')?.textContent?.includes('v2')", 15_000)).toBe(true);

    // Disable activity -> ONLY activity menu item is disabled; Inspector and Chat keep working.
    disableExtension(site, "activity");
    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Alpha')", 15_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-panel-item=\"activity\"]')", 10_000)).toBe(true);
    const disabledState = await page.evaluate<{ activityDisabled: boolean; inspectorDisabled: boolean; composerPresent: boolean }>(`({
      activityDisabled: Boolean(document.querySelector('[data-panel-item="activity"]')?.hasAttribute('disabled')),
      inspectorDisabled: Boolean(document.querySelector('[data-panel-item="inspector"]')?.hasAttribute('disabled')),
      composerPresent: Boolean(document.querySelector('[data-look="composer"] textarea')),
    })`);
    expect(disabledState).toEqual({ activityDisabled: true, inspectorDisabled: false, composerPresent: true });

    // Open Inspector while Activity is disabled -> other panels continue working cleanly, no unavailable notice, no activity fetches.
    await page.evaluate("document.querySelector('[data-panel-item=\"inspector\"]')?.click()");
    expect(await page.waitFor("Array.from(document.querySelectorAll('[role=\"tab\"]')).some((el) => el.textContent === 'events')", 15_000)).toBe(true);
    expect(await page.evaluate("Boolean(document.querySelector('[data-activity-unavailable]'))")).toBe(false);
    expect(await page.evaluate<number>("window.__activityFetchCount")).toBe(0);

    // Faulty activity extension (throws in mount) -> isolates to unavailable fallback notice, chat still usable.
    const faultySrc = join(work, "activity-faulty");
    mkdirSync(faultySrc, { recursive: true });
    writeFileSync(
      join(faultySrc, "manifest.json"),
      JSON.stringify({ id: "activity", version: "1.0.2", hostApi: { min: 1, max: 1 }, kind: "ui", slot: "page", entry: "index.ts" }, null, 2),
    );
    writeFileSync(join(faultySrc, "index.ts"), 'export function mount() { throw new Error("activity crash"); }\n');
    const faultyBuilt = await buildUiExtension({ id: "activity", sourceDir: faultySrc, outDir: builtOut, repoRoot });
    stageExtension(faultyBuilt.outDir, site, "activity", "1.0.2");
    activateExtension(site, "activity", "1.0.2");

    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Alpha')", 15_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-panel-item=\"activity\"]:not([disabled])')", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-panel-item=\"activity\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-activity-unavailable]')", 15_000)).toBe(true);
    expect(await page.evaluate("Boolean(document.querySelector('[data-look=\"composer\"] textarea'))")).toBe(true);

    // Restore activity@1.0.0 -> recovers cleanly.
    activateExtension(site, "activity", "1.0.0");
    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${alphaId}"]')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Alpha')", 15_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-panel-item=\"activity\"]:not([disabled])')", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-panel-item=\"activity\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-activity-extension=\"activity\"][data-activity-version=\"1.0.0\"]') && document.querySelectorAll('[data-activity-row]').length >= 3", 15_000)).toBe(true);
    expect(await page.evaluate("window.__doroProbe.pageErrors()")).toEqual([]);
    await page.close();

    const summary = {
      hostPidBefore,
      hostPidAfter: healthAfter.pid,
      shellEntry: entryPath,
      shellDigestBefore,
      shellDigestAfter,
      indexDigestBefore,
      indexDigestAfter,
      shellContainsActivityViewCode: false,
      sseLiveCount: 1,
      v1: { version: v1.version, buildDigest: v1.buildDigest },
      v2: { version: v2.version, buildDigest: v2.buildDigest },
      disableIsolatesPanelOnly: true,
      faultFallbackAndRestoreOk: true,
    };
    if (process.env.DORO_ACTIVITY_SUMMARY) {
      writeFileSync(process.env.DORO_ACTIVITY_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    await browser?.close();
    await host?.close();
  }
}, 240_000);

it("hides NowCard activity entry, preserves Inspector on toggleActivity, and avoids unavailable view or subscriptions when activity is disabled", () => {
  const sampleBot = {
    id: "bot-b1",
    threadId: "t-b1",
    mainThreadId: "t-b1",
    name: "Alpha",
    title: "Helper",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    busy: true,
    modelSelection: { instanceId: "fake", model: "m1" },
    messages: [],
    tasks: [{ threadId: "t-b1", title: "Main", createdAt: 1 }],
  } as Bot;

  const runningMessages: Message[] = [
    { id: "u-1", role: "user", kind: "text", at: 1000, text: "Check build" },
    {
      id: "a-1",
      role: "bot",
      kind: "activity",
      at: 2000,
      turnId: "turn-b1",
      tool: { name: "Bash", itemId: "b1", step: { activity: "command", target: "build.sh" } },
    },
  ];
  const live = {
    status: { activity: "command" as const, target: "build.sh", tail: ["compiling..."] },
    turnId: "turn-b1",
    ended: false,
  };

  function makeStoreSource(state: AppState): StoreSource {
    const appStore = createAppStore<AppState, Action, never>(reducer, state, (flush) => {
      flush();
      return () => {};
    });
    return {
      getState: appStore.getState,
      subscribe: appStore.subscribe,
      dispatch: appStore.dispatch,
      flushBotPatches: async () => null,
      refreshInstances: async () => {},
      refreshModels: async () => {},
    };
  }

  function NowCardHarness() {
    const now = useTurnNow(sampleBot, runningMessages, runningMessages[1], live, true);
    return now.card ?? null;
  }

  const activeManifest = {
    id: "activity",
    version: "1.0.0",
    hostApi: { min: 1, max: 1 },
    kind: "ui" as const,
    slot: "page" as const,
    entry: "/assets/extensions/activity/1.0.0/index.js",
  };

  try {
    // 1. Catalog ready WITHOUT activity: toggleActivity must not close Inspector/Settings/Computer or open Activity.
    defaultUiCatalogStore.setEntries([]);
    const withInspector: AppState = {
      ...initialState,
      bots: [sampleBot],
      selectedId: sampleBot.id,
      inspectorOpen: true,
      settingsOpen: true,
      activityOpen: false,
    };
    const afterExplicitOpen = reducer(withInspector, { type: "toggleActivity", open: true });
    expect(afterExplicitOpen).toBe(withInspector);
    expect(afterExplicitOpen.inspectorOpen).toBe(true);
    expect(afterExplicitOpen.settingsOpen).toBe(true);
    expect(afterExplicitOpen.activityOpen).toBe(false);

    const afterToggle = reducer(withInspector, { type: "toggleActivity" });
    expect(afterToggle).toBe(withInspector);
    expect(afterToggle.inspectorOpen).toBe(true);
    expect(afterToggle.activityOpen).toBe(false);

    // 2. NowCard hides the open-activity button when activity is disabled, and exposes it when enabled.
    const disabledCatalog = createUiCatalogStore([]);
    const enabledCatalog = createUiCatalogStore([activeManifest]);
    const source = makeStoreSource(withInspector);

    const disabledCardHtml = renderToStaticMarkup(
      createElement(
        StoreSourceContext,
        { value: source },
        createElement(UiCatalogProvider, { store: disabledCatalog, autoLoad: false }, createElement(NowCardHarness)),
      ),
    );
    expect(disabledCardHtml).toContain("data-now-card");
    expect(disabledCardHtml).toContain("compiling...");
    expect(disabledCardHtml).not.toContain("<button");

    const enabledCardHtml = renderToStaticMarkup(
      createElement(
        StoreSourceContext,
        { value: source },
        createElement(UiCatalogProvider, { store: enabledCatalog, autoLoad: false }, createElement(NowCardHarness)),
      ),
    );
    expect(enabledCardHtml).toContain("data-now-card");
    expect(enabledCardHtml).toContain("<button");

    // 3. ActivityPanel returns empty without unavailable notice when activity is disabled.
    const disabledPanelHtml = renderToStaticMarkup(
      createElement(
        StoreSourceContext,
        { value: source },
        createElement(
          UiCatalogProvider,
          { store: disabledCatalog, autoLoad: false },
          createElement(ActivityPanel, { bot: sampleBot, slotContext: { mode: "advanced", surface: "web" } }),
        ),
      ),
    );
    expect(disabledPanelHtml).toBe("");
    expect(disabledPanelHtml).not.toContain("data-activity-unavailable");

    // 4. Re-enabling activity restores normal toggleActivity behavior.
    defaultUiCatalogStore.setEntries([activeManifest]);
    const reopened = reducer(withInspector, { type: "toggleActivity", open: true });
    expect(reopened.activityOpen).toBe(true);
    expect(reopened.inspectorOpen).toBe(false);
  } finally {
    defaultUiCatalogStore.reset();
  }
});
