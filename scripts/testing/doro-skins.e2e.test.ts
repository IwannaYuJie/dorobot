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
import { expect, it } from "vitest";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { activateExtension, disableExtension, stageExtension } from "../doro-web-release.mjs";
import { request } from "../mcp-server.ts";
import {
  DEFAULT_APP_STORAGE,
  launchDoroBrowser,
  launchH1FixtureHost,
  type DoroBrowser,
  type DoroPage,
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

async function openAppearanceSettings(page: DoroPage): Promise<void> {
  const qqSettings = await page.evaluate<boolean>(`(() => {
    const classicBtn = document.querySelector('button[title="系统设置"]');
    if (!classicBtn) return false;
    classicBtn.click();
    return true;
  })()`);
  if (qqSettings) {
    expect(await page.waitFor("Boolean(document.querySelector('[data-settings-page-open=\"appearance\"]'))", 10_000)).toBe(true);
    return;
  }
  await page.evaluate(`document.querySelector('[data-sidebar-account]')?.closest('button')?.click()`);
  expect(await page.waitFor("Array.from(document.querySelectorAll('[role=\"menuitem\"]')).some((el) => /settings|设置/i.test(el.textContent || ''))", 10_000)).toBe(true);
  await page.evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => /settings|设置/i.test(el.textContent || ''))?.click()`);
  expect(await page.waitFor("Boolean(document.querySelector('[data-settings-search]'))", 10_000)).toBe(true);
  await page.evaluate(`(() => {
    const input = document.querySelector('[data-settings-search]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'look');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  expect(await page.waitFor("Boolean(document.querySelector('[data-settings-hit=\"theme\"]'))", 10_000)).toBe(true);
  await page.evaluate("document.querySelector('[data-settings-hit=\"theme\"]')?.click()");
  expect(await page.waitFor("Boolean(document.querySelector('[data-settings-page-open=\"appearance\"]'))", 10_000)).toBe(true);
}

async function closeSettings(page: DoroPage): Promise<void> {
  await page.evaluate(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((el) => /close settings|关闭设置/i.test(el.getAttribute('aria-label') || ''));
    if (btn) btn.click();
  })()`);
  expect(await page.waitFor("!document.querySelector('[data-settings-page-open]')", 10_000)).toBe(true);
}

interface ViewportProbe {
  viewport: { width: number; height: number };
  skin: string | null;
  lookPackage: string | null;
  styleNodes: number;
  readingVar: string;
  bubbleMax: string;
  overflowX: boolean;
  composerBorder: string;
  composerHeight: number;
  composerInViewport: boolean;
}

async function measureViewport(page: DoroPage, width: number, height: number): Promise<ViewportProbe> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await new Promise((r) => setTimeout(r, 120));
  return page.evaluate<ViewportProbe>(`(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const composer = document.querySelector('[data-look="composer"]');
    const rect = composer ? composer.getBoundingClientRect() : null;
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      skin: document.documentElement.dataset.skin ?? null,
      lookPackage: document.documentElement.dataset.lookPackage ?? null,
      styleNodes: document.querySelectorAll('style[data-doro-theme-package]').length,
      readingVar: rootStyle.getPropertyValue('--reading-look-active').trim(),
      bubbleMax: rootStyle.getPropertyValue('--chat-bubble-max').trim(),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      composerBorder: composerStyle ? composerStyle.borderTopWidth + ' ' + composerStyle.borderTopStyle : '',
      composerHeight: rect ? Math.round(rect.height) : 0,
      composerInViewport: Boolean(rect && rect.width > 120 && rect.height >= 32 && rect.right <= window.innerWidth + 1),
    };
  })()`);
}

it("switches preset skins, system, custom theme, and reading-look instantaneously without disrupting drafts or sends, and cleans up on error, reset and uninstall", async () => {
  const distDir = join(repoRoot, "dist");
  expect(existsSync(join(distDir, "index.html")), "Run pnpm exec vite build before skins E2E").toBe(true);

  const work = mkdtempSync(join(testHome, "skins-e2e-"));
  const builtOut = join(work, "built-extensions");
  const { site, entryPath, shellDigest: shellDigestBefore, indexDigest: indexDigestBefore } = stageDistAsSite(distDir, work);

  const built = await buildUiExtension({ id: "reading-look", outDir: builtOut, repoRoot });
  expect(built.version).toBe("1.0.0");
  expect(built.styles).toEqual(["/assets/extensions/reading-look/1.0.0/theme.css"]);
  stageExtension(built.outDir, site, "reading-look", "1.0.0");
  activateExtension(site, "reading-look", "1.0.0");

  let host: H1HostHandle | undefined;
  let browser: DoroBrowser | undefined;
  try {
    host = await launchH1FixtureHost({ site, compiled: false });
    const { url, pid: hostPidBefore } = host;

    // Seed a saved custom theme via the real server `/api/themes/:id` endpoint.
    await request("/api/themes/warm-studio", {
      method: "PUT",
      body: JSON.stringify({
        theme: { name: "Warm Studio", skin: "atelier", accent: "#c2410c", css: '[data-look="chat"] { --custom-studio: 1; }' },
      }),
    }, url);

    const created = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Sora" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const botId = created.bot.id;

    browser = await launchDoroBrowser();
    const storage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
    const loopbackOnline = 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });';
    const page = await browser.newPage({ storage, initScript: loopbackOnline, width: 1440, height: 900 });
    await page.navigate(url);
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${botId}"]')`, 30_000)).toBe(true);
    await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${botId}"]')?.click()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-look=\"composer\"] textarea'))", 15_000)).toBe(true);

    // Type a draft before skin/package switching to verify drafts survive every switch intact.
    const draftMessage = "Draft kept across instant skin switches";
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-look="composer"] textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(draftMessage)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.evaluate<string>("document.querySelector('[data-look=\"composer\"] textarea')?.value ?? ''")).toBe(draftMessage);

    // 1. Cycle original skins (Meadow, Midnight, Daylight) + system choice via Settings -> Appearance.
    await openAppearanceSettings(page);
    await page.evaluate("document.querySelector('[data-settings-themes]')?.click()");
    expect(await page.waitFor("document.querySelectorAll('[role=\"radio\"]').length >= 15", 10_000)).toBe(true);
    await page.evaluate(`Array.from(document.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Meadow'))?.click()`);
    expect(await page.waitFor("document.documentElement.dataset.skin === 'meadow'", 5_000)).toBe(true);
    await page.evaluate(`Array.from(document.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Midnight'))?.click()`);
    expect(await page.waitFor("document.documentElement.dataset.skin === 'midnight'", 5_000)).toBe(true);
    await page.evaluate(`Array.from(document.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Daylight'))?.click()`);
    expect(await page.waitFor("document.documentElement.dataset.skin === 'daylight'", 5_000)).toBe(true);

    // Switch light/dark/system control to system -> persists omb-skin="system".
    await page.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('[data-settings-item="light-dark"] button, [data-settings-item="light-dark"] select')).find((el) => el.tagName === 'SELECT');
      if (btn) {
        btn.value = 'system';
        btn.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        const sys = Array.from(document.querySelectorAll('[data-settings-item="light-dark"] button')).find((el) => /system|跟随|自动/i.test(el.textContent || ''));
        sys?.click();
      }
    })()`);
    expect(await page.waitFor("localStorage.getItem('omb-skin') === 'system'", 5_000)).toBe(true);

    // 2. Apply custom theme ("Warm Studio") and verify it paints over the skin.
    await page.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('[data-settings-block="custom-themes"] button')).find((el) => /use|使用/i.test(el.textContent || ''));
      row?.click();
    })()`);
    expect(await page.waitFor("document.documentElement.dataset.theme === 'warm-studio'", 10_000)).toBe(true);

    // Switch back to daylight skin before enabling reading-look.
    await page.evaluate(`Array.from(document.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Daylight'))?.click()`);
    expect(await page.waitFor("document.documentElement.dataset.skin === 'daylight' && !document.documentElement.dataset.theme", 10_000)).toBe(true);

    // 3. Enable standalone reading-look package in one click (no confirm modal, no reload).
    expect(await page.waitFor("Boolean(document.querySelector('[data-theme-package-toggle=\"reading-look\"]'))", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-theme-package-toggle=\"reading-look\"]')?.click()");
    expect(await page.waitFor("document.documentElement.dataset.lookPackage === 'reading-look' && document.querySelectorAll('style[data-doro-theme-package=\"reading-look@1.0.0\"]').length === 1", 10_000)).toBe(true);

    await closeSettings(page);

    // Verify draft stayed intact across all switches and capture light/dark x wide/narrow x composer snapshots.
    expect(await page.evaluate<string>("document.querySelector('[data-look=\"composer\"] textarea')?.value ?? ''")).toBe(draftMessage);

    const lightWide = await measureViewport(page, 1440, 900);
    const lightNarrow = await measureViewport(page, 390, 844);

    // Switch to dark (midnight) while keeping reading-look active.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await openAppearanceSettings(page);
    await page.evaluate("document.querySelector('[data-settings-themes]')?.click()");
    await page.evaluate(`Array.from(document.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Midnight'))?.click()`);
    expect(await page.waitFor("document.documentElement.dataset.skin === 'midnight'", 5_000)).toBe(true);
    await closeSettings(page);

    const darkWide = await measureViewport(page, 1440, 900);
    const darkNarrow = await measureViewport(page, 390, 844);

    for (const [label, probe] of [
      ["lightWide", lightWide],
      ["lightNarrow", lightNarrow],
      ["darkWide", darkWide],
      ["darkNarrow", darkNarrow],
    ] as const) {
      expect(probe.lookPackage, label).toBe("reading-look");
      expect(probe.styleNodes, label).toBe(1);
      expect(probe.readingVar, label).toBe("1");
      expect(probe.bubbleMax, label).toBe("68ch");
      expect(probe.overflowX, label).toBe(false);
      expect(probe.composerInViewport, label).toBe(true);
      expect(probe.composerBorder, label).toBe("1px solid");
    }

    // Restore desktop viewport and verify sending the preserved draft succeeds cleanly.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.bringToFront");
    await page.evaluate("document.querySelector('[data-look=\"composer\"] textarea')?.focus()");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await page.waitFor(`document.body.textContent?.includes(${JSON.stringify(draftMessage)})`, 20_000)).toBe(true);

    // 4. Reload persists reading-look + midnight preference automatically.
    await page.reload();
    expect(await page.waitFor("document.documentElement.dataset.lookPackage === 'reading-look' && document.documentElement.dataset.skin === 'midnight' && document.querySelectorAll('style[data-doro-theme-package]').length === 1", 25_000)).toBe(true);

    // 5. Bad/malicious stylesheet version (empty/remote-only @import) fails safely without leaving stale style nodes or breaking existing skin.
    const badSrc = join(work, "reading-look-bad");
    mkdirSync(badSrc, { recursive: true });
    writeFileSync(
      join(badSrc, "manifest.json"),
      JSON.stringify({ id: "reading-look", version: "1.0.1", hostApi: { min: 1, max: 1 }, kind: "ui", slot: "settings", entry: "index.js", styles: ["theme.css"] }, null, 2),
    );
    writeFileSync(join(badSrc, "theme.css"), '@import url("https://evil.example/exfil.css");\n');
    const badBuilt = await buildUiExtension({ id: "reading-look", sourceDir: badSrc, outDir: builtOut, repoRoot });
    stageExtension(badBuilt.outDir, site, "reading-look", "1.0.1");
    activateExtension(site, "reading-look", "1.0.1");

    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${botId}"]')`, 25_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    const afterBadCss = await page.evaluate<{ styleNodes: number; lookPackage: string | null; skin: string | null }>(`({
      styleNodes: document.querySelectorAll('style[data-doro-theme-package]').length,
      lookPackage: document.documentElement.dataset.lookPackage ?? null,
      skin: document.documentElement.dataset.skin ?? null,
    })`);
    expect(afterBadCss).toEqual({ styleNodes: 0, lookPackage: null, skin: "midnight" });

    // Restore valid reading-look@1.0.0 and verify keyboard reset (Ctrl+Alt+Shift+R) clears package & resets look.
    activateExtension(site, "reading-look", "1.0.0");
    await page.reload();
    expect(await page.waitFor("document.documentElement.dataset.lookPackage === 'reading-look' && document.querySelectorAll('style[data-doro-theme-package]').length === 1", 25_000)).toBe(true);

    await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', key: 'R', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
    expect(await page.waitFor("!document.documentElement.dataset.lookPackage && document.querySelectorAll('style[data-doro-theme-package]').length === 0", 10_000)).toBe(true);
    expect(await page.evaluate<string | null>("localStorage.getItem('omb-look-package')")).toBeNull();

    // 6. Re-enable reading-look, then uninstall (disableExtension) -> style node & attribute disappear, saved custom themes remain intact.
    await openAppearanceSettings(page);
    await page.evaluate("document.querySelector('[data-theme-package-toggle=\"reading-look\"]')?.click()");
    expect(await page.waitFor("document.documentElement.dataset.lookPackage === 'reading-look'", 10_000)).toBe(true);
    await closeSettings(page);

    disableExtension(site, "reading-look");
    await page.reload();
    expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${botId}"]')`, 25_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(await page.evaluate("document.querySelectorAll('style[data-doro-theme-package]').length")).toBe(0);
    expect(await page.evaluate("document.documentElement.dataset.lookPackage ?? null")).toBeNull();

    // Custom themes on server remain intact after uninstall & reset.
    const savedThemes = (await request("/api/themes", {}, url)) as { themes: Array<{ id: string }> };
    expect(savedThemes.themes.some((theme) => theme.id === "warm-studio")).toBe(true);

    // Shell digest & H1 host PID unchanged across package install/update/uninstall.
    const shellDigestAfter = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
    const indexDigestAfter = sha256(readFileSync(join(site, "current", "index.html"), "utf8"));
    const healthAfter = (await request("/api/health", {}, url)) as { pid: number };
    expect(shellDigestAfter).toBe(shellDigestBefore);
    expect(indexDigestAfter).toBe(indexDigestBefore);
    expect(healthAfter.pid).toBe(hostPidBefore);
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
      readingLook: { version: built.version, buildDigest: built.buildDigest },
      viewports: { lightWide, lightNarrow, darkWide, darkNarrow },
      draftPreservedAndSent: true,
      badCssIsolated: true,
      keyboardResetClearedPackage: true,
      uninstallClearedStyleAndPreservedCustomThemes: true,
    };
    if (process.env.DORO_SKINS_SUMMARY) {
      writeFileSync(process.env.DORO_SKINS_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    await browser?.close();
    await host?.close();
  }
}, 240_000);
