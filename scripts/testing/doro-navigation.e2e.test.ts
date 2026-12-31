import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import { navigationDescriptor } from "../../extensions/navigation/index.ts";
import { setLocale, t } from "../../src/lib/i18n.ts";
import {
  appearanceLookEntries,
  fullContext,
  isSettingsPage,
  mergeNavigationSettingsIndex,
  searchSettings,
  SETTINGS_INDEX,
  type SettingsContext,
} from "../../src/components/settings/settings-index.ts";
import {
  BUILT_IN_NAVIGATION_DESCRIPTOR,
  navigationSlotContext,
  toSettingsIndexEntries,
  validateNavigationDescriptor,
} from "../../src/shell/navigation.ts";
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

async function openSettingsDialog(page: DoroPage): Promise<void> {
  await page.evaluate(`document.querySelector('[data-sidebar-account]')?.closest('button')?.click()`);
  expect(await page.waitFor("Array.from(document.querySelectorAll('[role=\"menuitem\"]')).some((el) => /settings|设置/i.test(el.textContent || ''))", 10_000)).toBe(true);
  await page.evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => /settings|设置/i.test(el.textContent || ''))?.click()`);
  expect(await page.waitFor("Boolean(document.querySelector('[data-settings-search]'))", 10_000)).toBe(true);
}

async function setSettingsSearch(page: DoroPage, query: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.querySelector('[data-settings-search]');
    if (!input) throw new Error('missing settings search input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(query)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

it("drives bookmarks and appearance#look from one descriptor across modes, hot-updates, rolls back, and falls back cleanly", async () => {
  setLocale("en");

  // 1. Validate single descriptor across Simple, Advanced, Desktop, and Paired scenarios.
  const validated = validateNavigationDescriptor(navigationDescriptor);
  expect(validated).not.toBeNull();
  const extEntries = toSettingsIndexEntries(validated!);
  const builtinEntries = toSettingsIndexEntries(BUILT_IN_NAVIGATION_DESCRIPTOR);

  // Reject broken deep links cleanly (both unknown pages and nonexistent anchors on valid pages).
  expect(validateNavigationDescriptor({
    ...navigationDescriptor,
    settings: [{ id: "bad", page: "not-a-real-page", labelKey: "settings.theme.title" }],
  })).toBeNull();
  expect(validateNavigationDescriptor({
    ...navigationDescriptor,
    settings: [{ id: "bad-anchor", page: "appearance", anchor: "does-not-exist", labelKey: "settings.theme.title" }],
  })).toBeNull();
  const mergedWithBroken = mergeNavigationSettingsIndex(SETTINGS_INDEX, [
    ...extEntries,
    { id: "broken-link", page: "nonexistent" as never, labelKey: "settings.theme.title" },
    { id: "broken-anchor", page: "appearance", anchor: "does-not-exist", labelKey: "settings.theme.title", synonyms: ["ghost-anchor"] },
  ]);
  expect(mergedWithBroken.some((entry) => entry.id === "broken-link")).toBe(false);
  expect(mergedWithBroken.some((entry) => entry.id === "broken-anchor")).toBe(false);
  expect(
    searchSettings(
      "ghost-anchor",
      fullContext(),
      (entry) => t(entry.labelKey),
      (page) => t(page.labelKey),
      [{ id: "broken-anchor", page: "appearance", anchor: "does-not-exist", labelKey: "settings.theme.title", synonyms: ["ghost-anchor"] }],
    ),
  ).toEqual([]);

  const scenarios: ReadonlyArray<{ name: string; ctx: SettingsContext; expectedSurface: "web" | "desktop" | "paired"; expectedMode: "simple" | "advanced" }> = [
    { name: "simple", ctx: fullContext({ advanced: false, desktop: false, client: false }), expectedSurface: "web", expectedMode: "simple" },
    { name: "advanced", ctx: fullContext({ advanced: true, desktop: false, client: false }), expectedSurface: "web", expectedMode: "advanced" },
    { name: "desktop", ctx: fullContext({ advanced: true, desktop: true, client: false }), expectedSurface: "desktop", expectedMode: "advanced" },
    { name: "paired", ctx: fullContext({ advanced: false, desktop: false, client: true }), expectedSurface: "paired", expectedMode: "simple" },
  ];

  const lookIds = appearanceLookEntries(mergeNavigationSettingsIndex(SETTINGS_INDEX, extEntries)).map((entry) => entry.id);
  expect(lookIds).toEqual(["light-dark", "theme", "bubbles"]);

  for (const scenario of scenarios) {
    expect(navigationSlotContext(scenario.ctx)).toEqual({ mode: scenario.expectedMode, surface: scenario.expectedSurface });
    for (const entries of [extEntries, builtinEntries]) {
      const hits = searchSettings("look", scenario.ctx, (entry) => t(entry.labelKey), (page) => t(page.labelKey), entries);
      const hitIds = hits.map((hit) => hit.entry.id);
      expect(new Set(hitIds).size, `${scenario.name}: no duplicate search hits`).toBe(hitIds.length);
      expect(hits.every((hit) => isSettingsPage(hit.entry.page)), `${scenario.name}: no broken deep links`).toBe(true);
      const appearanceHits = hits.filter((hit) => hit.entry.page === "appearance" && hit.entry.anchor === "look").map((hit) => hit.entry.id);
      expect(appearanceHits, `${scenario.name}: look search matches descriptor entries`).toEqual(expect.arrayContaining(lookIds));
    }
  }

  // 2. Real headless Chromium E2E on H1 site: v1.0.0 -> hot-update v1.0.1 -> rollback v1.0.0 -> disable fallback.
  const distDir = join(repoRoot, "dist");
  expect(existsSync(join(distDir, "index.html")), "Run pnpm exec vite build before navigation E2E").toBe(true);

  const work = mkdtempSync(join(testHome, "navigation-e2e-"));
  const builtOut = join(work, "built-extensions");
  const { site, entryPath, shellDigest: shellDigestBefore, indexDigest: indexDigestBefore } = stageDistAsSite(distDir, work);

  const v1 = await buildUiExtension({ id: "navigation", outDir: builtOut, repoRoot });
  expect(v1.version).toBe("1.0.0");
  stageExtension(v1.outDir, site, "navigation", "1.0.0");
  activateExtension(site, "navigation", "1.0.0");

  let host: H1HostHandle | undefined;
  let browser: DoroBrowser | undefined;
  try {
    host = await launchH1FixtureHost({ site, compiled: false });
    const { url, pid: hostPidBefore } = host;

    browser = await launchDoroBrowser();
    const simpleStorage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
    const loopbackOnline = 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });';
    const page = await browser.newPage({ storage: simpleStorage, initScript: loopbackOnline });
    await page.navigate(url);

    // Extension bookmarks button mounts cleanly in sidebar slot.
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"][data-navigation-extension=\"navigation\"][data-navigation-version=\"1.0.0\"]')", 30_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-bookmarks-nav=\"bookmarks\"]').click()");
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"]')?.getAttribute('aria-current') === 'page'", 10_000)).toBe(true);

    // Open Settings -> search "look" -> click hit -> lands on appearance with extension v1.0.0 source.
    await openSettingsDialog(page);
    await setSettingsSearch(page, "look");
    expect(await page.waitFor("document.querySelectorAll('[data-settings-hit]').length >= 3", 10_000)).toBe(true);
    const v1HitIds = await page.evaluate<string[]>("Array.from(document.querySelectorAll('[data-settings-hit]')).map((el) => el.getAttribute('data-settings-hit'))");
    expect(new Set(v1HitIds).size).toBe(v1HitIds.length);
    expect(v1HitIds).toEqual(expect.arrayContaining(["light-dark", "theme", "bubbles"]));
    await page.evaluate("document.querySelector('[data-settings-hit=\"theme\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-settings-page-open=\"appearance\"]') && document.querySelector('[data-navigation-source=\"extension\"][data-navigation-version=\"1.0.0\"]') && document.querySelector('[data-settings-block=\"look\"][data-settings-highlight]')", 10_000)).toBe(true);
    const v1Appearance = await page.evaluate<{ source: string | null; version: string | null; lookIds: string | null; renderedItems: string[]; hasLookBlock: boolean }>(`(() => {
      const wrap = document.querySelector('[data-navigation-source]');
      const items = Array.from(document.querySelectorAll('[data-settings-block="look"] [data-settings-item]')).map((el) => el.getAttribute('data-settings-item') || '');
      return {
        source: wrap?.getAttribute('data-navigation-source') ?? null,
        version: wrap?.getAttribute('data-navigation-version') ?? null,
        lookIds: wrap?.getAttribute('data-navigation-look-ids') ?? null,
        renderedItems: items,
        hasLookBlock: Boolean(document.querySelector('[data-settings-block="look"]')),
      };
    })()`);
    expect(v1Appearance).toEqual({
      source: "extension",
      version: "1.0.0",
      lookIds: "light-dark,theme,bubbles",
      renderedItems: ["light-dark", "theme", "bubbles"],
      hasLookBlock: true,
    });

    // Standalone hot-update: modify ONLY navigation -> v1.0.1 adding search term "chromatic" and reordering look items.
    const v2Src = join(work, "navigation-v2");
    cpSync(join(repoRoot, "extensions/navigation"), v2Src, { recursive: true });
    const v2Manifest = JSON.parse(readFileSync(join(v2Src, "manifest.json"), "utf8"));
    v2Manifest.version = "1.0.1";
    writeFileSync(join(v2Src, "manifest.json"), JSON.stringify(v2Manifest, null, 2) + "\n");
    const v2Code = readFileSync(join(v2Src, "index.ts"), "utf8")
      .replace('const EXTENSION_VERSION = "1.0.0";', 'const EXTENSION_VERSION = "1.0.1";')
      .replace(
        `    {
      id: "theme",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.title",
      synonyms: ["skin", "look", "looks", "themes"],
    },
    {
      id: "bubbles",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.userBubbles.simpleTitle",
      synonyms: ["message color", "my messages", "bubbles", "look"],
    },`,
        `    {
      id: "bubbles",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.userBubbles.simpleTitle",
      synonyms: ["message color", "my messages", "bubbles", "look"],
    },
    {
      id: "theme",
      page: "appearance",
      anchor: "look",
      sectionKey: "settings.appearance.look",
      labelKey: "settings.theme.title",
      synonyms: ["skin", "look", "looks", "themes", "chromatic"],
    },`,
      );
    writeFileSync(join(v2Src, "index.ts"), v2Code);

    const v2 = await buildUiExtension({ id: "navigation", sourceDir: v2Src, outDir: builtOut, repoRoot });
    expect(v2.version).toBe("1.0.1");
    stageExtension(v2.outDir, site, "navigation", "1.0.1");
    activateExtension(site, "navigation", "1.0.1");

    const shellDigestAfter = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
    const indexDigestAfter = sha256(readFileSync(join(site, "current", "index.html"), "utf8"));
    const healthAfter = (await request("/api/health", {}, url)) as { pid: number };
    expect(shellDigestAfter).toBe(shellDigestBefore);
    expect(indexDigestAfter).toBe(indexDigestBefore);
    expect(healthAfter.pid).toBe(hostPidBefore);

    // Reload -> sidebar button, Settings search, AND rendered appearance#look row order reflect v1.0.1 from one descriptor.
    await page.reload();
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"][data-navigation-extension=\"navigation\"][data-navigation-version=\"1.0.1\"]')", 30_000)).toBe(true);
    await openSettingsDialog(page);
    await setSettingsSearch(page, "chromatic");
    expect(await page.waitFor("Boolean(document.querySelector('[data-settings-hit=\"theme\"]'))", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-settings-hit=\"theme\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-settings-page-open=\"appearance\"]') && document.querySelector('[data-navigation-source=\"extension\"][data-navigation-version=\"1.0.1\"]')", 10_000)).toBe(true);
    const v2Appearance = await page.evaluate<{ terms: string; renderedItems: string[] }>(`({
      terms: document.querySelector('[data-navigation-source]')?.getAttribute('data-navigation-look-terms') ?? '',
      renderedItems: Array.from(document.querySelectorAll('[data-settings-block="look"] [data-settings-item]')).map((el) => el.getAttribute('data-settings-item') || ''),
    })`);
    expect(v2Appearance.terms).toContain("chromatic");
    expect(v2Appearance.renderedItems).toEqual(["light-dark", "bubbles", "theme"]);

    // Roll back ONLY navigation to v1.0.0 -> "chromatic" disappears and original row order returns everywhere.
    activateExtension(site, "navigation", "1.0.0");
    await page.reload();
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"][data-navigation-extension=\"navigation\"][data-navigation-version=\"1.0.0\"]')", 30_000)).toBe(true);
    await openSettingsDialog(page);
    await setSettingsSearch(page, "chromatic");
    expect(await page.waitFor("Boolean(document.querySelector('[data-settings-no-match]'))", 10_000)).toBe(true);
    await setSettingsSearch(page, "look");
    expect(await page.waitFor("Boolean(document.querySelector('[data-settings-hit=\"theme\"]'))", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-settings-hit=\"theme\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-navigation-source=\"extension\"][data-navigation-version=\"1.0.0\"]')", 10_000)).toBe(true);
    const rolledBackItems = await page.evaluate<string[]>(
      `Array.from(document.querySelectorAll('[data-settings-block="look"] [data-settings-item]')).map((el) => el.getAttribute('data-settings-item') || '')`,
    );
    expect(rolledBackItems).toEqual(["light-dark", "theme", "bubbles"]);

    // Disable navigation -> zero empty sidebar slot, native bookmarks button works, native appearance search & page intact.
    disableExtension(site, "navigation");
    await page.reload();
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"]') && !document.querySelector('[data-navigation-extension]')", 30_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-bookmarks-nav=\"bookmarks\"]').click()");
    expect(await page.waitFor("document.querySelector('[data-bookmarks-nav=\"bookmarks\"]')?.getAttribute('aria-current') === 'page'", 10_000)).toBe(true);
    await openSettingsDialog(page);
    await setSettingsSearch(page, "look");
    expect(await page.waitFor("Boolean(document.querySelector('[data-settings-hit=\"theme\"]'))", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-settings-hit=\"theme\"]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-settings-page-open=\"appearance\"]') && document.querySelector('[data-navigation-source=\"builtin\"]') && document.querySelector('[data-settings-block=\"look\"]')", 10_000)).toBe(true);
    await page.close();

    const summary = {
      hostPidBefore,
      hostPidAfter: healthAfter.pid,
      shellEntry: entryPath,
      shellDigestBefore,
      shellDigestAfter,
      indexDigestBefore,
      indexDigestAfter,
      v1: { version: v1.version, buildDigest: v1.buildDigest },
      v2: { version: v2.version, buildDigest: v2.buildDigest },
      descriptorScenariosChecked: scenarios.map((scenario) => scenario.name),
      browserInteractiveSurface: "simple-web",
      hotUpdateAndSameSourceOk: true,
      rollbackToV1Ok: true,
      disableFallbackOk: true,
    };
    if (process.env.DORO_NAVIGATION_SUMMARY) {
      writeFileSync(process.env.DORO_NAVIGATION_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    await browser?.close();
    await host?.close();
  }
}, 240_000);
