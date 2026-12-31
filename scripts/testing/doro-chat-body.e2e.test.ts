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
import { UI_SLOT_KINDS, type UiExtensionCatalog } from "../../shared/plugin-api/ui.ts";
import { parseUiCatalog } from "../../src/shell/catalog.ts";
import { buildUiExtension } from "../build-doro-extension.mjs";
import { activateExtension, disableExtension, stageExtension } from "../doro-web-release.mjs";
import { request } from "../mcp-server.ts";
import {
  DEFAULT_APP_STORAGE,
  launchDoroBrowser,
  type DoroBrowser,
  type DoroPage,
} from "./doro-browser.ts";
import { sourceHost } from "./doro-web-fixture.ts";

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
  const link = join(versionDir, "extensions");
  if (!existsSync(link)) symlinkSync(join("..", "..", "extensions"), link, "dir");

  const indexHtml = readFileSync(join(site, "current", "index.html"), "utf8");
  const match = indexHtml.match(/<script[^>]+type="module"[^>]+src="(\/assets\/[^"]+\.js)"/);
  if (!match?.[1]) throw new Error("Could not find shell entry script in dist/index.html");
  const entryPath = match[1];
  const shellDigest = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
  const indexDigest = sha256(indexHtml);
  return { site, entryPath, shellDigest, indexDigest };
}

function readSiteCatalog(site: string): UiExtensionCatalog {
  return JSON.parse(readFileSync(join(site, "extensions", "catalog.json"), "utf8")) as UiExtensionCatalog;
}

async function selectBot(page: DoroPage, botId: string): Promise<void> {
  expect(await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${botId}"]')`, 30_000)).toBe(true);
  await page.evaluate(`document.querySelector('[data-sidebar-bot-row="${botId}"]')?.click()`);
}

it("assembles both message and composer slots from real chat-body release build, activation, and per-slot disable", async () => {
  const work = mkdtempSync(join(testHome, "chat-body-release-"));
  const builtOut = join(work, "built");
  const site = join(work, "site");
  mkdirSync(site, { recursive: true });

  const built = await buildUiExtension({ id: "chat-body", outDir: builtOut, repoRoot });
  expect(built.version).toBe("1.0.3");
  expect(built.slots).toEqual(["message", "composer"]);

  stageExtension(built.outDir, site, "chat-body", built.version);
  const activated = activateExtension(site, "chat-body", built.version);
  expect(activated.slots).toEqual(["message", "composer"]);

  const rawCatalog = readSiteCatalog(site);
  const parsed = parseUiCatalog(rawCatalog);
  expect(parsed.issues).toEqual([]);
  expect(parsed.entries.map((entry) => ({ id: entry.id, slot: entry.slot, version: entry.version, entry: entry.entry }))).toEqual([
    { id: "chat-body", slot: "message", version: "1.0.3", entry: "/assets/extensions/chat-body/1.0.3/index.js" },
    { id: "chat-body", slot: "composer", version: "1.0.3", entry: "/assets/extensions/chat-body/1.0.3/index.js" },
  ]);

  disableExtension(site, "chat-body", undefined, { slot: "message" });
  expect(parseUiCatalog(readSiteCatalog(site)).entries.map((entry) => entry.slot)).toEqual(["composer"]);

  activateExtension(site, "chat-body", built.version);
  expect(parseUiCatalog(readSiteCatalog(site)).entries.map((entry) => entry.slot)).toEqual(["message", "composer"]);

  disableExtension(site, "chat-body");
  expect(parseUiCatalog(readSiteCatalog(site)).entries).toEqual([]);
});

it("mounts real activated chat-body across message & composer slots, covers sendKey/followUp, mixed/long paste, focus, strict anchor restore, post-mount throw fallback, plain/rich swap, hot-swap and 6-slot fallback", async () => {
  const distDir = join(repoRoot, "dist");
  expect(existsSync(join(distDir, "index.html")), "Run pnpm exec vite build before chat-body E2E").toBe(true);

  const work = mkdtempSync(join(testHome, "chat-body-e2e-"));
  const builtOut = join(work, "built-extensions");
  const { site, entryPath, shellDigest: shellDigestBefore, indexDigest: indexDigestBefore } = stageDistAsSite(distDir, work);

  // Build and stage all 5 standalone extension packages covering all 6 UI slots via real release commands.
  const builtHead = await buildUiExtension({ id: "chat-head", outDir: builtOut, repoRoot });
  const builtNav = await buildUiExtension({ id: "navigation", outDir: builtOut, repoRoot });
  const builtLook = await buildUiExtension({ id: "reading-look", outDir: builtOut, repoRoot });
  const builtActivity = await buildUiExtension({ id: "activity", outDir: builtOut, repoRoot });
  const builtBodyV1 = await buildUiExtension({ id: "chat-body", outDir: builtOut, repoRoot });

  stageExtension(builtHead.outDir, site, "chat-head", builtHead.version);
  stageExtension(builtNav.outDir, site, "navigation", builtNav.version);
  stageExtension(builtLook.outDir, site, "reading-look", builtLook.version);
  stageExtension(builtActivity.outDir, site, "activity", builtActivity.version);
  stageExtension(builtBodyV1.outDir, site, "chat-body", builtBodyV1.version);

  // Activate ONLY the real built chat-body package -> populates BOTH message and composer slots automatically.
  activateExtension(site, "chat-body", builtBodyV1.version);
  const initialCatalog = readSiteCatalog(site);
  expect(initialCatalog.extensions.map((entry) => `${entry.id}:${entry.slot}`)).toEqual([
    "chat-body:message",
    "chat-body:composer",
  ]);

  let host: Awaited<ReturnType<typeof sourceHost>> | undefined;
  let browser: DoroBrowser | undefined;
  try {
    host = await sourceHost(site, true);
    const { url, pid: hostPidBefore, dataDir } = host.info;

    const mainCreated = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Milo" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const otherCreated = (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Nora" }) }, url)) as {
      bot: { id: string; threadId: string };
    };
    const botId = mainCreated.bot.id;
    const threadId = mainCreated.bot.threadId;
    const otherBotId = otherCreated.bot.id;
    await request(`/api/bots/${botId}`, {
      method: "PATCH",
      body: JSON.stringify({ approvalMode: "ask", applyToAllThreads: true, chiefOfStaff: true }),
    }, url);

    const streamGate = join(dataDir, "stream-gate");
    const stopGate = join(dataDir, "stop-gate");
    const followUpGate = join(dataDir, "followup-gate");
    writeFileSync(
      join(dataDir, "room-plan.json"),
      JSON.stringify({
        [botId]: {
          script: [
            {
              key: "card",
              match: ["Run card approval"],
              timeoutMs: 60_000,
              steps: [
                {
                  server: "ogb",
                  tool: "ask_user",
                  arguments: { question: "Which release channel?", choices: ["Canary", "Stable"] },
                  capture: { answer: "([\\s\\S]+)" },
                },
              ],
              reply: "Card reply confirmed: {{answer}}.",
            },
            {
              key: "stream",
              match: ["Start long stream"],
              progress: "Streaming chunk alpha...",
              gateFile: streamGate,
              reply: "Streaming chunk omega complete.",
            },
            {
              key: "hold-followup",
              match: ["Hold for follow-up"],
              repeat: true,
              progress: "Running turn for follow-up test...",
              gateFile: followUpGate,
              reply: "Follow-up base done.",
            },
            {
              key: "hold",
              match: ["Hold for stop"],
              repeat: true,
              progress: "Holding until cancelled...",
              gateFile: stopGate,
              reply: "Never finished.",
            },
            {
              key: "branch-v2",
              match: ["Branch second prompt"],
              repeat: true,
              reply: "Branch second answer.",
            },
            {
              key: "default-echo",
              match: [""],
              repeat: true,
              reply: "Received cleanly.",
            },
          ],
        },
      }),
    );

    browser = await launchDoroBrowser();
    const storage = { ...DEFAULT_APP_STORAGE, "omb-advanced-mode": "0", "doro-layout": "modern" };
    const probeScript = `
      Object.defineProperty(Navigator.prototype, "onLine", { get: () => true, configurable: true });
      (() => {
        const NativeES = window.EventSource;
        const probe = { opened: 0, live: 0, active: null };
        window.__sseProbe = probe;
        window.EventSource = function(url, init) {
          probe.opened += 1;
          probe.live += 1;
          const es = new NativeES(url, init);
          probe.active = es;
          const origClose = es.close.bind(es);
          let closed = false;
          es.close = () => {
            if (!closed) { closed = true; probe.live -= 1; }
            if (probe.active === es) probe.active = null;
            return origClose();
          };
          return es;
        };
        window.EventSource.prototype = NativeES.prototype;

        const nativeFetch = window.fetch.bind(window);
        window.__sentPayloads = [];
        window.fetch = (input, init) => {
          const target = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url);
          if (init?.method === "POST" && /\\/api\\/bots\\/[^/]+\\/messages(?:\\?|$)/.test(target) && typeof init.body === "string") {
            try {
              window.__sentPayloads.push(JSON.parse(init.body));
            } catch {}
          }
          return nativeFetch(input, init);
        };
      })();
    `;

    const page = await browser.newPage({ storage, initScript: probeScript, width: 1440, height: 900 });
    await page.navigate(url);
    await selectBot(page, botId);

    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"][data-chat-body-version=\"1.0.3\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"][data-chat-body-version=\"1.0.3\"]')", 30_000)).toBe(true);
    expect((await page.evaluate<{ live: number }>("window.__sseProbe")).live).toBe(1);

    // 0. O2: Extension composer input takes focus on open.
    expect(await page.waitFor("document.activeElement === document.querySelector('[data-chat-body-input]')", 5_000)).toBe(true);

    // 1. Chinese IME composition: Enter while composing must NOT send; ordinary Enter after compositionend DOES send.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.focus();
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '你好' }));
      ta.value = '你好世界';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.evaluate<string>("document.querySelector('[data-chat-body-input]')?.value ?? ''")).toBe("你好世界");
    expect(await page.evaluate<boolean>("document.querySelector('[data-chat-body-list]')?.textContent?.includes('你好世界') ?? false")).toBe(false);

    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好世界' }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('你好世界') && document.querySelector('[data-chat-body-list]')?.textContent?.includes('Received cleanly.')", 25_000)).toBe(true);

    // 2. B3: Strictly distinguish `enter` vs `shift-enter` sendKey and preserve running-turn primary vs alternate followUp.
    // 2a. Switch sendKey to `shift-enter`: plain Enter does NOT send (not prevented); Shift+Enter DOES send.
    const shiftEnterCheck = await page.evaluate<{ enterPrevented: boolean; draftAfterEnter: string }>(`(() => {
      localStorage.setItem('omb-send-key', 'shift-enter');
      window.dispatchEvent(new StorageEvent('storage', { key: 'omb-send-key', newValue: 'shift-enter', storageArea: localStorage }));
      const ta = document.querySelector('[data-chat-body-input]');
      ta.focus();
      ta.value = 'Shift-enter message';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: false, bubbles: true, cancelable: true });
        ta.dispatchEvent(ev);
        resolve({ enterPrevented: ev.defaultPrevented, draftAfterEnter: ta.value });
      }));
    })()`, true);
    expect(shiftEnterCheck.enterPrevented).toBe(false);
    expect(shiftEnterCheck.draftAfterEnter).toBe("Shift-enter message");
    expect(await page.evaluate<boolean>("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Shift-enter message') ?? false")).toBe(false);

    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    })()`);
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Shift-enter message')", 20_000)).toBe(true);

    // 2b. Switch back to `enter`: Shift+Enter does NOT send; plain Enter DOES send.
    const enterModeCheck = await page.evaluate<{ shiftEnterPrevented: boolean }>(`(() => {
      localStorage.setItem('omb-send-key', 'enter');
      window.dispatchEvent(new StorageEvent('storage', { key: 'omb-send-key', newValue: 'enter', storageArea: localStorage }));
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Plain-enter message';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
        ta.dispatchEvent(ev);
        resolve({ shiftEnterPrevented: ev.defaultPrevented });
      }));
    })()`, true);
    expect(enterModeCheck.shiftEnterPrevented).toBe(false);
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: false, bubbles: true, cancelable: true }));
    })()`);
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Plain-enter message')", 20_000)).toBe(true);
    expect(await page.waitFor("!document.querySelector('[data-chat-body-stop]')?.offsetParent", 15_000)).toBe(true);

    // 2c. Running-turn followUp: primary send key uses preferred (`steer`), alternate send key (Ctrl+Enter) uses alternate (`queue`) in both `enter` and `shift-enter` modes.
    await page.evaluate(`(() => {
      localStorage.setItem('omb-follow-up', 'steer');
      window.dispatchEvent(new StorageEvent('storage', { key: 'omb-follow-up', newValue: 'steer', storageArea: localStorage }));
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Hold for follow-up';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-send]:not([disabled])'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-send]')?.click()");
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-stop]')?.offsetParent)", 20_000)).toBe(true);

    await page.evaluate(`(() => {
      const input = document.querySelector('[data-chat-body-input]');
      input.value = 'Draft';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("document.querySelector('[data-composer-actions] [data-chat-body-send]')")).toBe(true);
    const desktopAction = await page.evaluate<string>("document.querySelector('[data-chat-body-send]').getAttribute('aria-label')");
    for (const [width, height] of [[390, 844], [375, 667]]) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
      expect(await page.waitFor("document.querySelector('[data-chat-body-send]')?.textContent === 'Steer now'")).toBe(true);
      if (width === 375) {
        await page.evaluate(`(() => {
          const input = document.querySelector('[data-chat-body-input]');
          input.value = 'Follow up\\ndraft';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        expect(await page.waitFor("document.querySelector('[data-chat-body-input]')?.clientHeight > 40")).toBe(true);
      }
      const layout = await page.evaluate<{ width: number; font: number; centers: number[]; action: string; overflow: boolean }>(`(() => {
        const input = document.querySelector('[data-chat-body-input]');
        const send = document.querySelector('[data-chat-body-send]');
        const centers = ['[data-testid="quick-phrases-trigger"]', '[data-chat-body-attach]', '[data-chat-body-stop]', '[data-chat-body-send]'].map(selector => {
          const box = document.querySelector(selector).getBoundingClientRect();
          return box.top + box.height / 2;
        });
        return { width: input.clientWidth, font: parseFloat(getComputedStyle(input).fontSize), centers,
          action: send.getAttribute("aria-label"), overflow: document.documentElement.scrollWidth > innerWidth };
      })()`);
      expect(layout.width).toBeGreaterThan(100);
      expect(layout.font).toBeGreaterThanOrEqual(16);
      expect(Math.max(...layout.centers) - Math.min(...layout.centers)).toBeLessThan(1);
      expect(layout.action).toBe(desktopAction);
      expect(layout.overflow).toBe(false);
    }
    await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 400, deviceScaleFactor: 1, mobile: true });
    expect(await page.waitFor(`(() => {
      const scroll = document.querySelector("main .glass-scroller");
      return scroll.clientHeight <= 400 && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 1;
    })()`)).toBe(true);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    expect(await page.waitFor(`document.querySelector('[data-composer-actions] [data-chat-body-send]')?.getAttribute('aria-label') === ${JSON.stringify(desktopAction)} && document.querySelector('[data-chat-body-input]')?.value === 'Follow up\\ndraft'`)).toBe(true);

    await page.evaluate("window.__sentPayloads.length = 0");
    // Enter mode: Enter -> steer, Ctrl+Enter -> queue
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Followup enter primary';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        resolve(true);
      }));
    })()`, true);
    expect(await page.waitFor("window.__sentPayloads.some((p) => p.text === 'Followup enter primary')", 10_000)).toBe(true);

    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Followup enter alternate';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
        resolve(true);
      }));
    })()`, true);
    expect(await page.waitFor("window.__sentPayloads.some((p) => p.text === 'Followup enter alternate')", 10_000)).toBe(true);

    // Shift+Enter mode: Shift+Enter -> steer, Ctrl+Enter -> queue
    await page.evaluate(`(() => {
      localStorage.setItem('omb-send-key', 'shift-enter');
      window.dispatchEvent(new StorageEvent('storage', { key: 'omb-send-key', newValue: 'shift-enter', storageArea: localStorage }));
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Followup shift primary';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
        resolve(true);
      }));
    })()`, true);
    expect(await page.waitFor("window.__sentPayloads.some((p) => p.text === 'Followup shift primary')", 10_000)).toBe(true);

    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Followup shift alternate';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
        resolve(true);
      }));
    })()`, true);
    expect(await page.waitFor("window.__sentPayloads.some((p) => p.text === 'Followup shift alternate')", 10_000)).toBe(true);

    const followUpPayloads = await page.evaluate<Array<{ text?: string; followUp?: string }>>("window.__sentPayloads");
    expect(followUpPayloads.find((p) => p.text === "Followup enter primary")?.followUp).toBe("steer");
    expect(followUpPayloads.find((p) => p.text === "Followup enter alternate")?.followUp).toBe("queue");
    expect(followUpPayloads.find((p) => p.text === "Followup shift primary")?.followUp).toBe("steer");
    expect(followUpPayloads.find((p) => p.text === "Followup shift alternate")?.followUp).toBe("queue");

    // Restore enter mode and stop the gated turn cleanly.
    await page.evaluate(`(() => {
      localStorage.setItem('omb-send-key', 'enter');
      window.dispatchEvent(new StorageEvent('storage', { key: 'omb-send-key', newValue: 'enter', storageArea: localStorage }));
      document.querySelector('[data-chat-body-stop]')?.click();
    })()`);
    expect(await page.waitFor("!document.querySelector('[data-chat-body-stop]')?.offsetParent", 20_000)).toBe(true);

    // 3. O2 (reply & attach refocus) + B4 (mixed file+image paste, 900-char / 12-line thresholds & selection replacement).
    // 3a. O2: Reply focuses extension input.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.blur();
      const actions = document.querySelector('[data-chat-body-list] [data-role="user"] [data-testid="message-actions"]');
      actions.querySelector('button[aria-haspopup="menu"]').click();
    })()`);
    expect(await page.waitFor("document.querySelector('[role=menu] [data-chat-body-reply]')")).toBe(true);
    await page.evaluate("document.querySelector('[role=menu] [data-chat-body-reply]').click()");
    expect(await page.waitFor("document.activeElement === document.querySelector('[data-chat-body-input]')", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-composer] [data-composer-reply] button')?.click()");

    // 3b. O2: Attaching a file refocuses extension input.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.blur();
      const input = document.querySelector('[data-chat-body-composer] input[type="file"]');
      const dt = new DataTransfer();
      dt.items.add(new File(['attached-content'], 'refocus.txt', { type: 'text/plain' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-attachment=\"file\"]'))", 10_000)).toBe(true);
    expect(await page.waitFor("document.activeElement === document.querySelector('[data-chat-body-input]')", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-remove-attachment]')?.click()");
    expect(await page.waitFor("!document.querySelector('[data-chat-body-attachment]')", 5_000)).toBe(true);

    // 3c. B4: Mixed paste with BOTH ordinary file and PNG image keeps BOTH (no early return dropping image).
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.focus();
      const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6p8AAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File(['plain-notes'], 'notes.txt', { type: 'text/plain' }));
      dt.items.add(new File([pngBytes], 'pixel.png', { type: 'image/png' }));
      ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-attachment=\"file\"]')) && Boolean(document.querySelector('[data-chat-body-attachment=\"image\"]'))", 15_000)).toBe(true);
    await page.evaluate(`(() => {
      for (const btn of Array.from(document.querySelectorAll('[data-remove-attachment]'))) btn.click();
    })()`);
    expect(await page.waitFor("!document.querySelector('[data-chat-body-attachment]')", 5_000)).toBe(true);

    // 3d. B4: Long paste thresholds (899 chars / 11 lines stay inline; 900 chars & 12 lines convert to paste chip with selection replacement).
    const thresholdChecks = await page.evaluate<{
      chars899Prevented: boolean;
      lines11Prevented: boolean;
      chars900Prevented: boolean;
    }>(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.focus();
      const fire = (text) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        ta.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      const chars899Prevented = fire('a'.repeat(899));
      const lines11Prevented = fire('x\\n'.repeat(10) + 'x');
      const chars900Prevented = fire('b'.repeat(900));
      return { chars899Prevented, lines11Prevented, chars900Prevented };
    })()`);
    expect(thresholdChecks).toEqual({
      chars899Prevented: false,
      lines11Prevented: false,
      chars900Prevented: true,
    });
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-attachment=\"paste\"]'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-remove-attachment]')?.click()");
    expect(await page.waitFor("!document.querySelector('[data-chat-body-attachment]')", 5_000)).toBe(true);

    // 12 short lines with an active text selection -> removes selected range, keeps caret at start, attaches paste chip.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.focus();
      ta.value = 'Before REMOVE after';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => {
        ta.setSelectionRange(7, 13);
        const dt = new DataTransfer();
        dt.setData('text/plain', 'L\\n'.repeat(11) + 'L');
        ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        resolve(true);
      }));
    })()`, true);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-attachment=\"paste\"]')) && document.querySelector('[data-chat-body-input]')?.value === 'Before  after'", 5_000)).toBe(true);
    const caretAfterReplace = await page.evaluate<number>("document.querySelector('[data-chat-body-input]')?.selectionStart ?? -1");
    expect(caretAfterReplace).toBe(7);
    await page.evaluate(`(() => {
      document.querySelector('[data-remove-attachment]')?.click();
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("!document.querySelector('[data-chat-body-attachment]')", 5_000)).toBe(true);

    // 4. Interactive card reply (real ask_user QuestionCard portaled via chat-body mountRichRow).
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Run card approval';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-send]:not([disabled])'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-send]')?.click()");
    expect(await page.waitFor("Array.from(document.querySelectorAll('[data-chat-body-rich-slot] button')).some((b) => (b.textContent || '').trim() === 'Stable')", 25_000)).toBe(true);
    await page.evaluate(`Array.from(document.querySelectorAll('[data-chat-body-rich-slot] button')).find((b) => (b.textContent || '').trim() === 'Stable')?.click()`);
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Card reply confirmed: Stable.')", 25_000)).toBe(true);

    // 5. History branching: edit the first user message to fork a branch, then switch 2/2 -> 1/2 -> 2/2 inside chat-body!
    const threadBeforeEdit = (await request(`/api/threads/${threadId}/messages`, {}, url)) as {
      messages: Array<{ id: string; role: string; text?: string }>;
    };
    const firstUserMsg = threadBeforeEdit.messages.find((m) => m.role === "user" && m.text?.includes("你好世界"));
    expect(firstUserMsg?.id).toBeTruthy();
    await request(`/api/bots/${botId}/messages/${firstUserMsg!.id}/edit`, {
      method: "POST",
      body: JSON.stringify({ threadId, text: "Branch second prompt" }),
    }, url);
    expect(await page.waitFor("document.querySelector('[data-branch-counter]')?.textContent === '2/2' && document.querySelector('[data-chat-body-list]')?.textContent?.includes('Branch second answer.') && Boolean(document.querySelector('[data-branch-prev]:not([disabled])'))", 25_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-branch-prev]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-branch-counter]')?.textContent === '1/2' && document.querySelector('[data-chat-body-list]')?.textContent?.includes('你好世界') && Boolean(document.querySelector('[data-branch-next]:not([disabled])'))", 15_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-branch-next]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-branch-counter]')?.textContent === '2/2' && document.querySelector('[data-chat-body-list]')?.textContent?.includes('Branch second answer.')", 15_000)).toBe(true);

    // 6. B5: Strict scroll anchor restore across bot switch with same-version slot reuse (exact messageId + offsetWithinRow + scrollTop).
    for (let i = 1; i <= 7; i++) {
      await request(`/api/bots/${botId}/messages`, {
        method: "POST",
        body: JSON.stringify({ threadId, text: `Scroll filler ${i}\n${"line ".repeat(48)}\nend-${i}` }),
      }, url);
      expect(await page.waitFor(`document.querySelector('[data-chat-body-list]')?.textContent?.includes('Scroll filler ${i}') && !document.querySelector('[data-chat-body-progress]')?.offsetParent`, 20_000)).toBe(true);
    }
    const anchorTarget = await page.evaluate<{
      targetMid: string;
      expectedOffset: number;
      expectedScrollTop: number;
      maxScroll: number;
    }>(`(() => {
      const scroller = document.querySelector('.glass-scroller');
      const rows = Array.from(document.querySelectorAll('[data-chat-body-list] [data-mid]'));
      const middleRow = rows.find((row) => row.textContent?.includes('Scroll filler 3'));
      if (!scroller || !middleRow) throw new Error('missing scroller or middle row');
      const targetMid = middleRow.getAttribute('data-mid');
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
      const rowTopInContent = scroller.scrollTop + middleRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const desiredOffset = 28;
      scroller.scrollTop = Math.round(rowTopInContent + desiredOffset);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const scrollerTop = scroller.getBoundingClientRect().top;
        const actualOffset = scrollerTop - middleRow.getBoundingClientRect().top;
        resolve({
          targetMid,
          expectedOffset: actualOffset,
          expectedScrollTop: scroller.scrollTop,
          maxScroll: scroller.scrollHeight - scroller.clientHeight,
        });
      })));
    })()`, true);
    expect(anchorTarget.targetMid).toBeTruthy();
    expect(anchorTarget.expectedScrollTop).toBeGreaterThan(100);
    expect(anchorTarget.expectedScrollTop).toBeLessThan(anchorTarget.maxScroll - 100);

    await selectBot(page, otherBotId);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]')?.textContent?.includes('Nora') && !document.querySelector('[data-chat-body-list]')?.textContent?.includes('Scroll filler 3')", 15_000)).toBe(true);

    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Scroll filler 7')", 15_000)).toBe(true);
    const restoredAnchor = await page.evaluate<{
      topMid: string | null;
      offsetWithinRow: number;
      scrollTop: number;
    }>(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      const scroller = document.querySelector('.glass-scroller');
      const scrollerTop = scroller.getBoundingClientRect().top;
      let topMid = null;
      let offsetWithinRow = 0;
      for (const row of Array.from(document.querySelectorAll('[data-chat-body-list] [data-mid]'))) {
        const box = row.getBoundingClientRect();
        if (box.bottom > scrollerTop) {
          topMid = row.getAttribute('data-mid');
          offsetWithinRow = scrollerTop - box.top;
          break;
        }
      }
      resolve({ topMid, offsetWithinRow, scrollTop: scroller.scrollTop });
    }))))`, true);
    expect(restoredAnchor.topMid).toBe(anchorTarget.targetMid);
    expect(Math.abs(restoredAnchor.offsetWithinRow - anchorTarget.expectedOffset)).toBeLessThanOrEqual(2);
    expect(Math.abs(restoredAnchor.scrollTop - anchorTarget.expectedScrollTop)).toBeLessThanOrEqual(2);

    // 7. Draft persistence across reload inside chat-body composer.
    const persistentDraft = "Draft preserved across reload in chat-body";
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = ${JSON.stringify(persistentDraft)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor(`document.querySelector('[data-chat-body-input]')?.value === ${JSON.stringify(persistentDraft)}`, 25_000)).toBe(true);

    // Clear draft before long stream test.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    // 8. Long stream + temporary SSE disconnect + automatic reconnect (still single SSE!) + completion.
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Start long stream';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-send]:not([disabled])'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-send]')?.click()");
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Streaming chunk alpha...') && document.querySelector('[data-chat-body-stop]')", 25_000)).toBe(true);

    const openedBeforeDrop = await page.evaluate<number>("window.__sseProbe.opened");
    await page.evaluate(`window.__sseProbe.active?.onerror?.(new Event('error'))`);
    expect(await page.waitFor(`window.__sseProbe.opened > ${openedBeforeDrop} && window.__sseProbe.live === 1`, 15_000)).toBe(true);
    writeFileSync(streamGate, "go");
    expect(await page.waitFor("document.querySelector('[data-chat-body-list]')?.textContent?.includes('Streaming chunk omega complete.')", 25_000)).toBe(true);
    expect((await page.evaluate<{ live: number }>("window.__sseProbe")).live).toBe(1);

    // 9. B6-②: Same-ID plain <-> rich row conversion on real built chat-body module (no detached insertBefore crash, exact DOM order).
    const swapResult = await page.evaluate<{
      afterMidRich: string[];
      midRichSlot: boolean;
      afterMidPlain: string[];
      midPlainText: string;
      afterEdgesRich: string[];
      afterEdgesPlain: string[];
      disposedIds: string[];
    }>(`(async () => {
      const mod = await import('/assets/extensions/chat-body/1.0.3/index.js');
      const host = document.createElement('div');
      document.body.append(host);
      const listeners = new Set();
      const disposedIds = [];
      const baseLabels = {
        empty: 'Empty',
        offline: 'Offline',
        working: 'Working',
        reply: 'Reply',
        regenerate: 'Retry',
        prevVersion: 'Prev',
        nextVersion: 'Next',
      };
      const mkItem = (id, richHost, text) => ({
        id,
        role: 'bot',
        kind: richHost ? 'card' : 'text',
        text,
        at: 1000,
        timeLabel: '12:00',
        streaming: false,
        richHost,
        canRegenerate: false,
      });
      let snap = {
        slot: 'message',
        botId: 'b1',
        botName: 'B',
        threadId: 't1',
        connected: true,
        busy: false,
        progressText: null,
        hasMore: false,
        messages: [mkItem('m1', false, 'one'), mkItem('m2', false, 'two'), mkItem('m3', false, 'three')],
        labels: baseLabels,
      };
      const emit = (messages) => {
        snap = { ...snap, messages };
        for (const fn of [...listeners]) fn(snap);
      };
      const dispose = mod.mount(host, {
        slot: 'message',
        snapshot: () => snap,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        switchBranch: () => {},
        replyTo: () => {},
        regenerate: () => {},
        loadOlder: () => {},
        focusMessage: () => {},
        mountRichRow: (id, container) => {
          container.textContent = 'RICH:' + id;
          return () => { disposedIds.push(id); };
        },
      });
      const order = () => Array.from(host.querySelectorAll('[data-chat-body-list] > [data-mid]')).map((el) => el.getAttribute('data-mid'));

      emit([mkItem('m1', false, 'one'), mkItem('m2', true, 'two-rich'), mkItem('m3', false, 'three')]);
      const afterMidRich = order();
      const midRichSlot = Boolean(host.querySelector('[data-chat-body-rich-slot="m2"]'));

      emit([mkItem('m1', false, 'one'), mkItem('m2', false, 'two-plain'), mkItem('m3', false, 'three')]);
      const afterMidPlain = order();
      const midPlainText = host.querySelector('[data-chat-body-text="m2"]')?.textContent ?? '';

      emit([mkItem('m1', true, 'one-rich'), mkItem('m2', false, 'two-plain'), mkItem('m3', true, 'three-rich')]);
      const afterEdgesRich = order();

      emit([mkItem('m1', false, 'one-plain'), mkItem('m2', false, 'two-plain'), mkItem('m3', false, 'three-plain')]);
      const afterEdgesPlain = order();

      dispose();
      host.remove();
      return { afterMidRich, midRichSlot, afterMidPlain, midPlainText, afterEdgesRich, afterEdgesPlain, disposedIds };
    })()`, true);
    expect(swapResult).toEqual({
      afterMidRich: ["m1", "m2", "m3"],
      midRichSlot: true,
      afterMidPlain: ["m1", "m2", "m3"],
      midPlainText: "two-plain",
      afterEdgesRich: ["m1", "m2", "m3"],
      afterEdgesPlain: ["m1", "m2", "m3"],
      disposedIds: ["m2", "m1", "m3"],
    });

    const v2Src = join(work, "chat-body-v2");
    cpSync(join(repoRoot, "extensions/chat-body"), v2Src, { recursive: true });
    const v2Manifest = JSON.parse(readFileSync(join(v2Src, "manifest.json"), "utf8"));
    v2Manifest.version = "1.0.4";
    writeFileSync(join(v2Src, "manifest.json"), JSON.stringify(v2Manifest, null, 2) + "\n");
    const v2Code = readFileSync(join(v2Src, "index.ts"), "utf8")
      .replace('const EXTENSION_VERSION = "1.0.3";', 'const EXTENSION_VERSION = "1.0.4";');
    writeFileSync(join(v2Src, "index.ts"), v2Code);
    const builtBodyV2 = await buildUiExtension({ id: "chat-body", sourceDir: v2Src, outDir: builtOut, repoRoot });
    stageExtension(builtBodyV2.outDir, site, "chat-body", "1.0.4");
    activateExtension(site, "chat-body", "1.0.4");

    const shellDigestAfter = sha256(readFileSync(join(site, entryPath.replace(/^\//, ""))));
    const indexDigestAfter = sha256(readFileSync(join(site, "current", "index.html"), "utf8"));
    const healthAfter = (await request("/api/health", {}, url)) as { pid: number };
    expect(shellDigestAfter).toBe(shellDigestBefore);
    expect(indexDigestAfter).toBe(indexDigestBefore);
    expect(healthAfter.pid).toBe(hostPidBefore);

    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"][data-chat-body-version=\"1.0.4\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"][data-chat-body-version=\"1.0.4\"]')", 25_000)).toBe(true);
    expect((await page.evaluate<{ live: number }>("window.__sseProbe")).live).toBe(1);

    const uniqueMsg = "Unique-rollout-token-37";
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = ${JSON.stringify(uniqueMsg)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-send]:not([disabled])'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-send]')?.click()");
    expect(await page.waitFor(`document.querySelector('[data-chat-body-list]')?.textContent?.includes(${JSON.stringify(uniqueMsg)})`, 20_000)).toBe(true);

    activateExtension(site, "chat-body", "1.0.3");
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"][data-chat-body-version=\"1.0.3\"]')", 25_000)).toBe(true);
    const afterRollbackMsgs = (await request(`/api/threads/${threadId}/messages`, {}, url)) as {
      messages: Array<{ text?: string }>;
    };
    expect(afterRollbackMsgs.messages.filter((m) => m.text === uniqueMsg)).toHaveLength(1);

    // 11. B6-①: Post-mount subscription render throws -> immediate fallback to built-in `basic-chat` (readable, sendable, stoppable).
    const postMountCrashSrc = join(work, "chat-body-post-mount-crash");
    mkdirSync(postMountCrashSrc, { recursive: true });
    writeFileSync(
      join(postMountCrashSrc, "manifest.json"),
      JSON.stringify({
        id: "chat-body",
        version: "1.0.6",
        hostApi: { min: 1, max: 1 },
        kind: "ui",
        slot: "message",
        slots: ["message", "composer"],
        entry: "index.ts",
      }, null, 2),
    );
    writeFileSync(
      join(postMountCrashSrc, "index.ts"),
      `export function mount(element: HTMLElement, api: { slot: string; subscribe: (fn: (snap: Record<string, unknown>) => void) => () => void; setDraft?: (t: string) => void }) {
        const root = document.createElement("div");
        if (api.slot === "composer") {
          root.setAttribute("data-chat-body-composer", "chat-body");
          root.setAttribute("data-chat-body-version", "1.0.6");
          const ta = document.createElement("textarea");
          ta.setAttribute("data-chat-body-input", "");
          ta.addEventListener("input", () => api.setDraft?.(ta.value));
          root.append(ta);
          element.append(root);
          const unsub = api.subscribe((snap) => {
            if (typeof snap.draft === "string" && snap.draft.includes("Trigger composer crash")) {
              throw new Error("synthetic post-mount composer render crash");
            }
          });
          return () => { unsub(); root.remove(); };
        }
        root.setAttribute("data-chat-body-extension", "chat-body");
        root.setAttribute("data-chat-body-version", "1.0.6");
        element.append(root);
        const unsub = api.subscribe((snap) => {
          const msgs = Array.isArray(snap.messages) ? snap.messages : [];
          if (msgs.some((m) => typeof m?.text === "string" && m.text.includes("Trigger message crash"))) {
            throw new Error("synthetic post-mount message render crash");
          }
        });
        return () => { unsub(); root.remove(); };
      }\n`,
    );
    const builtPostCrash = await buildUiExtension({ id: "chat-body", sourceDir: postMountCrashSrc, outDir: builtOut, repoRoot });
    stageExtension(builtPostCrash.outDir, site, "chat-body", "1.0.6");

    // 11a. Post-mount throw on `message` slot -> mounts first, then throws on incoming message update -> falls back to BasicChatMessages!
    activateExtension(site, "chat-body", "1.0.3");
    activateExtension(site, "chat-body", "1.0.6", undefined, { slot: "message" });
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"][data-chat-body-version=\"1.0.6\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"][data-chat-body-version=\"1.0.3\"]')", 25_000)).toBe(true);
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Trigger message crash';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-chat-body-send]:not([disabled])'))", 5_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chat-body-send]')?.click()");
    expect(await page.waitFor("Boolean(document.querySelector('[data-basic-chat=\"messages\"]')) && !document.querySelector('[data-chat-body-extension]')", 15_000)).toBe(true);
    expect(await page.waitFor("document.querySelector('[data-basic-chat=\"messages\"]')?.textContent?.includes('Trigger message crash') && document.querySelector('[data-basic-chat=\"messages\"]')?.textContent?.includes('Received cleanly.')", 20_000)).toBe(true);

    // 11b. Post-mount throw on `composer` slot -> mounts first, then throws on draft update -> falls back to BasicChatComposer (can send + stop)!
    activateExtension(site, "chat-body", "1.0.3");
    activateExtension(site, "chat-body", "1.0.6", undefined, { slot: "composer" });
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"][data-chat-body-version=\"1.0.3\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"][data-chat-body-version=\"1.0.6\"]')", 25_000)).toBe(true);
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-chat-body-input]');
      ta.value = 'Trigger composer crash';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await page.waitFor("Boolean(document.querySelector('[data-basic-chat=\"composer\"]')) && !document.querySelector('[data-chat-body-composer]')", 15_000)).toBe(true);
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-basic-chat-input]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'Hold for stop');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await page.evaluate("document.querySelector('[data-basic-chat-send]')?.click()");
    expect(await page.waitFor("Boolean(document.querySelector('[data-basic-chat-stop]')) && Boolean(document.querySelector('[data-basic-chat-status]'))", 20_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-basic-chat-stop]')?.click()");
    expect(await page.waitFor("!document.querySelector('[data-basic-chat-stop]')", 20_000)).toBe(true);

    // 11c. Mount-time throw isolation (`chat-body@1.0.5`) using real per-slot activateExtension.
    const faultySrc = join(work, "chat-body-faulty");
    mkdirSync(faultySrc, { recursive: true });
    writeFileSync(
      join(faultySrc, "manifest.json"),
      JSON.stringify({
        id: "chat-body",
        version: "1.0.5",
        hostApi: { min: 1, max: 1 },
        kind: "ui",
        slot: "message",
        slots: ["message", "composer"],
        entry: "index.ts",
      }, null, 2),
    );
    writeFileSync(join(faultySrc, "index.ts"), 'export function mount() { throw new Error("synthetic chat-body crash"); }\n');
    const builtFaulty = await buildUiExtension({ id: "chat-body", sourceDir: faultySrc, outDir: builtOut, repoRoot });
    stageExtension(builtFaulty.outDir, site, "chat-body", "1.0.5");

    activateExtension(site, "chat-body", "1.0.3");
    activateExtension(site, "chat-body", "1.0.5", undefined, { slot: "message" });
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-basic-chat=\"messages\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"]')", 25_000)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector('[data-basic-chat="messages"]')?.textContent?.includes(${JSON.stringify(uniqueMsg)}) ?? false`)).toBe(true);

    // 12. Two-stage independent disable via real disableExtension(..., { slot }).
    activateExtension(site, "chat-body", "1.0.3");
    disableExtension(site, "chat-body", undefined, { slot: "message" });
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("!document.querySelector('[data-chat-body-extension]') && document.querySelector('[data-chat-body-composer=\"chat-body\"]')", 25_000)).toBe(true);

    activateExtension(site, "chat-body", "1.0.3");
    disableExtension(site, "chat-body", undefined, { slot: "composer" });
    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chat-body-extension=\"chat-body\"]') && !document.querySelector('[data-chat-body-composer]') && document.querySelector('[data-look=\"composer\"] textarea')", 25_000)).toBe(true);

    // 13. Six-slot combined activation via real activateExtension for all 5 packages -> then six-slot combined disable fallback!
    activateExtension(site, "chat-head", builtHead.version);
    activateExtension(site, "navigation", builtNav.version);
    activateExtension(site, "reading-look", builtLook.version);
    activateExtension(site, "activity", builtActivity.version);
    activateExtension(site, "chat-body", builtBodyV1.version);
    const sixSlotCatalog = readSiteCatalog(site);
    expect(new Set(sixSlotCatalog.extensions.map((m) => m.slot))).toEqual(new Set(UI_SLOT_KINDS));

    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chathead-extension=\"chat-head\"]') && document.querySelector('[data-navigation-extension=\"navigation\"]') && document.querySelector('[data-chat-body-extension=\"chat-body\"]') && document.querySelector('[data-chat-body-composer=\"chat-body\"]')", 25_000)).toBe(true);

    disableExtension(site, "chat-head");
    disableExtension(site, "navigation");
    disableExtension(site, "reading-look");
    disableExtension(site, "activity");
    disableExtension(site, "chat-body");
    expect(readSiteCatalog(site).extensions).toEqual([]);

    await page.reload();
    await selectBot(page, botId);
    expect(await page.waitFor("document.querySelector('[data-chathead-pill]') && !document.querySelector('[data-chathead-extension]') && document.querySelector('[data-bookmarks-nav=\"bookmarks\"]') && !document.querySelector('[data-navigation-extension]') && !document.querySelector('[data-chat-body-extension]') && !document.querySelector('[data-chat-body-composer]') && document.querySelector('[data-look=\"composer\"] textarea')", 25_000)).toBe(true);

    expect(await page.evaluate("document.querySelectorAll('style[data-doro-theme-package]').length")).toBe(0);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");
    expect(await page.waitFor("Boolean(document.querySelector('[data-panel-item=\"activity\"][disabled]')) && Boolean(document.querySelector('[data-panel-item=\"inspector\"]:not([disabled])'))", 10_000)).toBe(true);
    await page.evaluate("document.querySelector('[data-chathead-pill]')?.click()");

    const fallbackText = "Sent after all 6 slots disabled";
    await page.evaluate(`(() => {
      const ta = document.querySelector('[data-look="composer"] textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(fallbackText)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
    })()`);
    await page.send("Page.bringToFront");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await page.waitFor(`document.body.textContent?.includes(${JSON.stringify(fallbackText)})`, 20_000)).toBe(true);
    expect((await page.evaluate<{ live: number }>("window.__sseProbe")).live).toBe(1);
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
      v1: { version: builtBodyV1.version, buildDigest: builtBodyV1.buildDigest, slots: builtBodyV1.slots },
      v2: { version: builtBodyV2.version, buildDigest: builtBodyV2.buildDigest, slots: builtBodyV2.slots },
      sseLiveCount: 1,
      realReleaseActivationOk: true,
      sendKeyAndFollowUpOk: true,
      mixedAndThresholdPasteOk: true,
      openReplyAttachFocusOk: true,
      imeGuardOk: true,
      cardReplyOk: true,
      branchSwitchOk: true,
      strictScrollAnchorRestored: true,
      draftReloadPreserved: true,
      longStreamAndReconnectOk: true,
      plainRichRowSwapOk: true,
      noDuplicateSubmitOnRollback: true,
      postMountAndMountFaultFallbackOk: true,
      twoStageIndependentDisableOk: true,
      sixSlotCombinedFallbackOk: true,
    };
    if (process.env.DORO_CHAT_BODY_SUMMARY) {
      writeFileSync(process.env.DORO_CHAT_BODY_SUMMARY, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    await browser?.close();
    await host?.close();
  }
}, 300_000);
