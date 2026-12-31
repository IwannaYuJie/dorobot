import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import { projectChatHeadSnapshot } from "../../src/shell/chat-head.ts";
import type { Bot } from "../../src/state/store.tsx";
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

it("projects chat-head privacy/activity narrowly and hot-updates chat-head alone on an H1 host with identical shell digest and PID", async () => {
  // 1. Verify shared-scope/privacy/activity projection never leaks raw Bot or dispatch.
  const sampleBot = {
    id: "b1",
    threadId: "t-main",
    mainThreadId: "t-main",
    name: "Maus",
    color: "green",
    avatarUrl: null,
    tasks: [
      { threadId: "t-main", title: "Shared chat", createdAt: 1 },
      { threadId: "t-sub", title: "Budget notes", createdAt: 2, unread: true },
    ],
  } as unknown as Bot;
  const sharedSnap = projectChatHeadSnapshot({
    bot: sampleBot,
    avatarState: "idle",
    privacy: { kind: "shared", team: "Studio" },
    open: false,
    pendingQueued: {},
  });
  expect(sharedSnap.conversation).toBe("Shared chat");
  expect(sharedSnap.privacy?.kind).toBe("shared");
  expect(sharedSnap.activityCount).toBe(1);
  expect("tasks" in sharedSnap).toBe(false);
  expect("messages" in sharedSnap).toBe(false);

  const distDir = join(repoRoot, "dist");
  expect(existsSync(join(distDir, "index.html")), "Run pnpm exec vite build before chat-head E2E").toBe(true);
  const compiledAvailable = existsSync(join(repoRoot, "dist-server/openmausbot.js"));

  const work = mkdtempSync(join(testHome, "chat-head-e2e-"));
  const builtOut = join(work, "built-extensions");
  const { site, entryPath, shellDigest: shellDigestBefore, indexDigest: indexDigestBefore } = stageDistAsSite(distDir, work);

  // Build and activate chat-head v1.0.0 on the H1 site.
  const v1 = await buildUiExtension({ id: "chat-head", outDir: builtOut, repoRoot });
  expect(v1.version).toBe("1.0.0");
  stageExtension(v1.outDir, site, "chat-head", "1.0.0");
  activateExtension(site, "chat-head", "1.0.0");

  let host: H1HostHandle | undefined;
  let compiledHost: H1HostHandle | undefined;
  let browser: DoroBrowser | undefined;
  try {
    host = await launchH1FixtureHost({ site, compiled: false });
    const { url, pid: hostPidBefore } = host;

    // Also verify the compiled H1 binary (dist-server/openmausbot.js) serves v1.0.0 catalog + assets with zero restart.
    let compiledPidBefore: number | null = null;
    if (compiledAvailable) {
      compiledHost = await launchH1FixtureHost({ site, compiled: true });
      compiledPidBefore = compiledHost.pid;
      const cat1 = await fetch(`${compiledHost.url}/extensions/catalog.json`);
      expect(cat1.status).toBe(200);
      expect(cat1.headers.get("content-type")).toMatch(/^application\/json/);
      expect(((await cat1.json()) as { extensions: Array<{ version: string }> }).extensions[0]?.version).toBe("1.0.0");
      const js1 = await fetch(`${compiledHost.url}/assets/extensions/chat-head/1.0.0/index.js`);
      expect(js1.status).toBe(200);
      expect(js1.headers.get("content-type")).toMatch(/^text\/javascript/);
    }

    // Create Atlas bot for main-chat and sub-thread header verification, pinning its initial thread as main.
    const created = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Atlas" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const botId = created.bot.id;
    await request(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify({ mainThreadChoice: created.bot.threadId }) }, url);

    browser = await launchDoroBrowser();
    const simpleStorage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
    // Linux --unshare-net has only loopback, so Chromium reports navigator.onLine=false and pauses loopback SSE.
    const loopbackOnline = 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });';
    const page1 = await browser.newPage({ storage: simpleStorage, initScript: loopbackOnline });
    await page1.navigate(url);
    expect(await page1.waitFor("document.querySelector('[data-chathead-extension=\"chat-head\"][data-chathead-version=\"1.0.0\"]')", 30_000)).toBe(true);

    // Select Atlas on its main chat first.
    await page1.evaluate(`document.querySelector('[data-sidebar-bot-row="${botId}"]')?.click()`);
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Atlas')", 15_000)).toBe(true);
    const mainState = await page1.evaluate<{ version: string | null; conversationVisible: boolean; expanded: string | null }>(`(() => {
      const btn = document.querySelector('[data-chathead-pill]');
      const conv = btn?.querySelector('[data-chathead-conversation]');
      return {
        version: btn?.getAttribute('data-chathead-version') ?? null,
        conversationVisible: Boolean(conv && getComputedStyle(conv).display !== 'none' && conv.textContent),
        expanded: btn?.getAttribute('aria-expanded') ?? null,
      };
    })()`);
    expect(mainState.version).toBe("1.0.0");
    expect(mainState.conversationVisible).toBe(false);
    expect(mainState.expanded).toBe("false");

    // Open a sub-thread via the sidebar bot context menu ("New thread" / "新建对话"), rename it, and confirm live SSE header projection.
    await page1.evaluate(`(() => {
      const row = document.querySelector('[data-sidebar-bot-row="${botId}"]');
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
    })()`);
    expect(await page1.waitFor("Array.from(document.querySelectorAll('[data-bot-menu] [role=\"menuitem\"]')).some((el) => /new thread|新建对话/i.test(el.textContent || ''))", 10_000)).toBe(true);
    await page1.evaluate(`Array.from(document.querySelectorAll('[data-bot-menu] [role="menuitem"]')).find((el) => /new thread|新建对话/i.test(el.textContent || ''))?.click()`);
    expect(await page1.waitFor("(() => { const c = document.querySelector('[data-chathead-conversation]'); return Boolean(c && getComputedStyle(c).display !== 'none' && c.textContent); })()", 15_000)).toBe(true);
    const botAfterNewTask = (await request(`/api/bots/${botId}`, {}, url)) as { bot: { threadId: string } };
    expect(botAfterNewTask.bot.threadId).not.toBe(created.bot.threadId);
    await request(`/api/bots/${botId}/tasks/${botAfterNewTask.bot.threadId}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "Release checklist" }),
    }, url);
    expect(await page1.waitFor("document.querySelector('[data-chathead-conversation]')?.textContent === 'Release checklist'", 15_000)).toBe(true);

    // Keyboard toggle: focus pill and press Enter -> opens bot panel; press Enter again -> closes it.
    await page1.send("Page.bringToFront");
    await page1.evaluate("document.querySelector('[data-chathead-pill]').focus()");
    await page1.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
    await page1.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.getAttribute('aria-expanded') === 'true'", 10_000)).toBe(true);
    await page1.evaluate("document.querySelector('[data-chathead-pill]').focus()");
    await page1.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
    await page1.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.getAttribute('aria-expanded') === 'false'", 10_000)).toBe(true);

    // Second release: modify ONLY chat-head extension -> v1.0.1, build and activate independently.
    const v2Src = join(work, "chat-head-v2");
    cpSync(join(repoRoot, "extensions/chat-head"), v2Src, { recursive: true });
    const v2Manifest = JSON.parse(readFileSync(join(v2Src, "manifest.json"), "utf8"));
    v2Manifest.version = "1.0.1";
    writeFileSync(join(v2Src, "manifest.json"), JSON.stringify(v2Manifest, null, 2) + "\n");
    const v2Source = readFileSync(join(v2Src, "index.ts"), "utf8")
      .replace('const EXTENSION_VERSION = "1.0.0";', 'const EXTENSION_VERSION = "1.0.1";')
      .replace("titleEl.textContent = snap.title;", 'titleEl.textContent = `${snap.title} · v2`;');
    writeFileSync(join(v2Src, "index.ts"), v2Source);

    const v2 = await buildUiExtension({ id: "chat-head", sourceDir: v2Src, outDir: builtOut, repoRoot });
    expect(v2.version).toBe("1.0.1");
    stageExtension(v2.outDir, site, "chat-head", "1.0.1");
    activateExtension(site, "chat-head", "1.0.1");

    // Verify shell JS digest, index.html digest, and H1 host PID are ALL unchanged!
    const shellDigestAfter = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
    const indexDigestAfter = sha256(readFileSync(join(site, "current", "index.html"), "utf8"));
    const healthAfter = (await request("/api/health", {}, url)) as { pid: number };
    expect(shellDigestAfter).toBe(shellDigestBefore);
    expect(indexDigestAfter).toBe(indexDigestBefore);
    expect(healthAfter.pid).toBe(hostPidBefore);

    let compiledPidAfter: number | null = null;
    if (compiledHost) {
      const cat2 = await fetch(`${compiledHost.url}/extensions/catalog.json`);
      expect(cat2.status).toBe(200);
      expect(((await cat2.json()) as { extensions: Array<{ version: string }> }).extensions[0]?.version).toBe("1.0.1");
      // Both v1.0.0 (for already-open pages) and v1.0.1 remain 200 text/javascript on the same compiled H1 PID.
      expect((await fetch(`${compiledHost.url}/assets/extensions/chat-head/1.0.0/index.js`)).status).toBe(200);
      expect((await fetch(`${compiledHost.url}/assets/extensions/chat-head/1.0.1/index.js`)).status).toBe(200);
      compiledPidAfter = ((await (await fetch(`${compiledHost.url}/api/health`)).json()) as { pid: number }).pid;
      expect(compiledPidAfter).toBe(compiledPidBefore);
    }

    // Old page (Page 1) BEFORE refresh still operates normally on v1.0.0!
    expect(await page1.evaluate("document.querySelector('[data-chathead-pill]')?.getAttribute('data-chathead-version')")).toBe("1.0.0");
    await page1.evaluate("document.querySelector('[data-chathead-pill]').click()");
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.getAttribute('aria-expanded') === 'true'", 10_000)).toBe(true);
    await page1.evaluate("document.querySelector('[data-chathead-pill]').click()");
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.getAttribute('aria-expanded') === 'false'", 10_000)).toBe(true);

    // New page (Page 2) picks up chat-head v1.0.1 immediately.
    const page2 = await browser.newPage({ storage: simpleStorage, initScript: loopbackOnline });
    await page2.navigate(url);
    expect(await page2.waitFor("document.querySelector('[data-chathead-extension=\"chat-head\"][data-chathead-version=\"1.0.1\"]')", 30_000)).toBe(true);
    await page2.evaluate(`document.querySelector('[data-sidebar-bot-row="${botId}"]')?.click()`);
    expect(await page2.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Atlas · v2')", 15_000)).toBe(true);
    await page2.close();

    // Reloading Page 1 switches cleanly to chat-head v1.0.1.
    await page1.reload();
    expect(await page1.waitFor("document.querySelector('[data-chathead-extension=\"chat-head\"][data-chathead-version=\"1.0.1\"]')", 30_000)).toBe(true);

    // Disabling chat-head reverts to built-in ChatHeadPill cleanly.
    disableExtension(site, "chat-head");
    await page1.reload();
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]') && !document.querySelector('[data-chathead-extension]')", 30_000)).toBe(true);
    await page1.evaluate("document.querySelector('[data-chathead-pill]').click()");
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]')?.getAttribute('aria-expanded') === 'true'", 10_000)).toBe(true);

    // Corrupt catalog falls back cleanly to built-in ChatHeadPill.
    writeFileSync(join(site, "extensions", "catalog.json"), "{ not valid json");
    await page1.reload();
    expect(await page1.waitFor("document.querySelector('[data-chathead-pill]') && !document.querySelector('[data-chathead-extension]')", 30_000)).toBe(true);
    await page1.close();

    const summary = {
      compiledHost: compiledAvailable,
      compiledHostPidBefore: compiledPidBefore,
      compiledHostPidAfter: compiledPidAfter,
      hostPidBefore,
      hostPidAfter: healthAfter.pid,
      shellEntry: entryPath,
      shellDigestBefore,
      shellDigestAfter,
      indexDigestBefore,
      indexDigestAfter,
      v1: { version: v1.version, buildDigest: v1.buildDigest },
      v2: { version: v2.version, buildDigest: v2.buildDigest },
      oldPageOperationalBeforeReload: true,
      newAndReloadedPageLoadedV2: true,
      disabledAndCorruptFallbackOk: true,
    };
    if (process.env.DORO_CHAT_HEAD_SUMMARY) {
      writeFileSync(process.env.DORO_CHAT_HEAD_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    await browser?.close();
    await compiledHost?.close();
    await host?.close();
  }
}, 240_000);
