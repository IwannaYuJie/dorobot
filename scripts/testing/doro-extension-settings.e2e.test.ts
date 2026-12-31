import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createExtensionCatalog, probeEntry } from "../../server/host/extensions/catalog.ts";
import { buildExecutor } from "../build-doro-executor.mjs";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { activateExtension, stageExtension } from "../doro-web-release.mjs";
import { request } from "../mcp-server.ts";
import { DEFAULT_APP_STORAGE, launchDoroBrowser, type DoroPage } from "./doro-browser.ts";
import { sourceHost, testHome } from "./doro-web-fixture.ts";

const online = 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });';
const storage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
const selector = (version: string, action: string) =>
  `[data-extension="quick-phrases"][data-version="${version}"] [data-extension-action="${action}"]`;

async function click(page: DoroPage, selector: string) {
  const element = `document.querySelector('${selector}')`;
  expect(await page.waitFor(element, 15_000), selector).toBe(true);
  await page.evaluate(element + ".click()");
}

async function settings(page: DoroPage) {
  expect(await page.waitFor("document.querySelector('[data-sidebar-account]')", 30_000)).toBe(true);
  await page.evaluate("document.querySelector('[data-sidebar-account]').closest('button').click()");
  const item = `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /settings|设置/i.test(el.textContent))`;
  expect(await page.waitFor(item)).toBe(true);
  await page.evaluate(item + ".click()");
  await click(page, '[data-settings-page="app"]');
  expect(await page.waitFor(`document.querySelector('[data-settings-page-open="app"]')`)).toBe(true);
}

it("selects local packages, preserves disabled and restored states and sends with phrases off", async () => {
  const work = mkdtempSync(join(testHome, "settings-"));
  const site = join(work, "site");
  cpSync("dist", site, { recursive: true });
  const ui = await buildUiExtension({ id: "chat-body", outDir: work });
  stageExtension(ui.outDir, site, ui.id, ui.version);
  activateExtension(site, ui.id, ui.version);
  const host = await sourceHost(site, true);
  const { url, dataDir } = host.info;
  const first = "1.0.0", second = "1.0.1", id = "quick-phrases";
  const catalog = createExtensionCatalog(join(dataDir, "extensions"), probeEntry);
  let browser: Awaited<ReturnType<typeof launchDoroBrowser>> | undefined;
  try {
    const src = await buildExecutor(id, work);
    catalog.stage(src, { id, kind: "executor", version: first });
    const manifest = join(src, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: second }));
    catalog.stage(src, { id, kind: "executor", version: second });
    const { bot } = await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Lily" }) }, url) as { bot: { id: string } };
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [bot.id]: { unmounted: true, script: [{ key: "message", match: ["Plain text"], reply: "Message received." }] },
    }));
    browser = await launchDoroBrowser();
    const page = await browser.newPage({ storage, initScript: online });
    await page.navigate(url);
    const select = () => click(page, `[data-sidebar-bot-row="${bot.id}"]`);
    await select();
    const trigger = '[data-testid="quick-phrases-trigger"]';
    expect(await page.waitFor(`document.querySelector('${trigger}')?.disabled`)).toBe(true);
    await settings(page);
    const action = async (version: string, name: string, active?: string) => {
      await click(page, selector(version, name));
      const expected = name === "uninstall" ? "restore" : name === "disable" || name === "restore" ? "activate" : "disable";
      expect(await page.waitFor(`document.querySelector('${selector(version, expected)}')`), name).toBe(true);
      expect(catalog.current("executor", id)).toBe(active);
    };
    await action(first, "activate", first);
    await request("/api/quick-phrases", { method: "POST", body: JSON.stringify({ content: "Saved phrase" }) }, url);
    await action(second, "activate", second);
    await action(first, "rollback", first);
    await action(first, "disable");
    await page.reload();
    await select();
    expect(await page.waitFor(`document.querySelector('${trigger}')?.disabled`)).toBe(true);
    expect(await page.waitFor("document.querySelector('[data-chat-body-input]')")).toBe(true);
    await page.evaluate(`{
      const input = document.querySelector('[data-chat-body-input]');
      input.value = 'Plain text';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }`);
    await click(page, "[data-chat-body-send]:not([disabled])");
    const received = await page.waitFor(`document.querySelector('[data-chat-body-list]')?.textContent.includes('Message received.')`, 25000);
    expect(received, await page.evaluate<string>("document.body.innerText.slice(-600)")).toBe(true);
    await settings(page);
    await action(first, "uninstall");
    await action(first, "restore");
    await action(first, "activate", first);
    await page.reload();
    await select();
    await click(page, trigger + ":not([disabled])");
    await click(page, '[data-testid^="quick-phrase-item-"] button');
    expect(await page.waitFor(`document.querySelector('[data-chat-body-input]')?.value === 'Saved phrase'`)).toBe(true);
    await page.close();

    for (const mode of ["h1", "limited"]) {
      const other = await browser.newPage({ storage, initScript: online + `
        const real = window.fetch;
        window.extensionReads = 0;
        window.fetch = async (path, init) => {
          if (path === '/api/auth/session' && '${mode}' === 'limited') {
            return Response.json({kind: 'session', id: 'local', scopes: ['client']});
          }
          if (path === '/api/extensions') {
            window.extensionReads++;
            return new Response('', { status: 404 });
          }
          return real(path, init);
        };` });
      await other.navigate(url);
      await settings(other);
      if (mode === "h1") expect(await other.waitFor("window.extensionReads > 0")).toBe(true);
      else expect(await other.evaluate("window.extensionReads")).toBe(0);
      expect(await other.evaluate(`!!document.querySelector('[data-settings-block="extensions"]')`)).toBe(false);
      await other.close();
    }
  } finally {
    await browser?.close();
    await host.close();
  }
}, 120_000);
