import { createServer } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchPipeChrome, type PipeChrome } from "../../server/testing/chrome-pipe.ts";
import { FIXTURE_STARTER_BOT_NAME } from "../control-omb.ts";
import { launchLocalUi } from "./doro-local-ui.ts";

let ui: Awaited<ReturnType<typeof launchLocalUi>>;
let browser: PipeChrome;

beforeAll(async () => {
  ui = await launchLocalUi();
  browser = await launchPipeChrome(process.env.OMB_UI_CHROMIUM ?? "/usr/bin/chromium-browser",
    ["--disable-gpu", "--disable-dev-shm-usage"]);
}, 60_000);

afterAll(async () => {
  try { await browser?.close(); }
  finally { await ui?.close(); }
  if (!ui) return;
  const api = Number(new URL(ui.staticUrl).port);
  for (const port of [25199, api, api + 1]) {
    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
    });
  }
  console.info("Released Vite, API and webhook ports", [25199, api, api + 1]);
});

it.each(["devUrl", "staticUrl"] as const)("renders the fixture and reads its health at %s", async key => {
  const base = ui[key];
  if (key === "devUrl") expect(base).toBe("http://127.0.0.1:25199");
  const page = await browser.page();
  await page.navigate(base + "/");
  await page.loaded(base + "/", 60_000);
  const health = await page.evaluate(`fetch("/api/health").then(async r => {
    const { app, pid, static: served } = await r.json();
    return { origin: new URL(r.url).origin, status: r.status, app, pid, served };
  })`);
  expect(health).toStrictEqual({ origin: base, status: 200, app: "openmausbot", pid: ui.pid, served: true });
  const scripts = await page.evaluate<string[]>("Array.from(document.scripts, s => s.src)");
  expect(scripts.some(src => src.startsWith(base + (key === "devUrl" ? "/@vite/client" : "/assets/")))).toBe(true);
  const label = "Message " + FIXTURE_STARTER_BOT_NAME;
  await expect.poll(() => page.evaluate(`(() => {
    const input = document.querySelector('textarea[aria-label="${label}"]');
    return input?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
      input.offsetWidth > 0 && input.offsetHeight > 0 && document.body.innerText.includes("${FIXTURE_STARTER_BOT_NAME}");
  })()`), { timeout: 30_000 }).toBe(true);
  console.info(key, health, "visible:", label);
}, 120_000);
