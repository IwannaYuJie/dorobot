// Lightweight headless Chromium and isolated fixture helpers for Phase 3 UI E2E tests.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { launchVerificationServer, verificationServerEnvironment } from "../control-omb.ts";

type Params = Record<string, unknown>;
const CDP_TIMEOUT_MS = 60_000;

export const DEFAULT_APP_STORAGE: Record<string, string> = {
  "omb-email-gate": "skipped",
  "omb-simple-mode-prompt": "1",
  "grok-move-2026-11": "1",
  "modelgo-offer-2026-11": "1",
};

/** Resolves the configured test port block from OMB_TEST_PORTS (default 24160-24189). */
export function configuredPortRange(env: NodeJS.ProcessEnv = process.env): { start: number; span: number } {
  const raw = env.OMB_TEST_PORTS?.trim();
  const match = raw?.match(/^(\d+)-(\d+)$/);
  if (match) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start) {
      return { start, span: end - start };
    }
  }
  return { start: 24160, span: 29 };
}

export async function allocateTestPort(offsets: readonly number[] = [0]): Promise<number> {
  const { start, span } = configuredPortRange();
  return freePortBlock([...offsets], start, span);
}

class CdpClient {
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: Params) => void; reject: (error: Error) => void; method: string }>();
  private socket: WebSocket;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("close", () => {
      for (const item of this.pending.values()) item.reject(new Error(`${item.method}: Chromium closed`));
      this.pending.clear();
    });
    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as { id?: number; result?: Params; error?: { message: string } };
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!waiter) return;
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`));
      else waiter.resolve(msg.result ?? {});
    });
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: timed out after ${CDP_TIMEOUT_MS}ms`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolvePromise(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
        method,
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

export interface DoroPageOptions {
  storage?: Record<string, string>;
  width?: number;
  height?: number;
  initScript?: string;
}

export interface DoroPage {
  send(method: string, params?: Params): Promise<Params>;
  navigate(url: string): Promise<void>;
  reload(): Promise<void>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
  waitFor(expression: string, timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface DoroBrowser {
  pid: number;
  newPage(options?: DoroPageOptions): Promise<DoroPage>;
  close(): Promise<void>;
}

function buildInitScript(options: DoroPageOptions): string {
  const storage = JSON.stringify(options.storage ?? {});
  const extra = options.initScript ?? "";
  return `(() => {
    const storage = ${storage};
    for (const [k, v] of Object.entries(storage)) {
      try { localStorage.setItem(k, v); } catch {}
    }
    const tracker = {
      liveIntervals: new Set(),
      liveTimeouts: new Set(),
      pageErrors: [],
    };
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    window.setInterval = (...args) => {
      const id = origSetInterval(...args);
      tracker.liveIntervals.add(id);
      return id;
    };
    window.clearInterval = (id) => {
      tracker.liveIntervals.delete(id);
      return origClearInterval(id);
    };
    window.setTimeout = (fn, ms, ...rest) => {
      let id;
      const wrapped = typeof fn === "function" ? (...a) => { tracker.liveTimeouts.delete(id); return fn(...a); } : fn;
      id = origSetTimeout(wrapped, ms, ...rest);
      tracker.liveTimeouts.add(id);
      return id;
    };
    window.clearTimeout = (id) => {
      tracker.liveTimeouts.delete(id);
      return origClearTimeout(id);
    };
    window.addEventListener("error", (event) => {
      tracker.pageErrors.push(String(event.message || event.error || "error"));
    });
    window.addEventListener("unhandledrejection", (event) => {
      tracker.pageErrors.push(String(event.reason || "unhandledrejection"));
    });
    window.__doroProbe = {
      liveIntervalCount: () => tracker.liveIntervals.size,
      liveTimeoutCount: () => tracker.liveTimeouts.size,
      domNodeCount: () => document.getElementsByTagName("*").length,
      extStyleLinkCount: () => document.querySelectorAll('link[data-doro-ext-style]').length,
      pageErrors: () => [...tracker.pageErrors],
    };
    ${extra}
  })();`;
}

const CHROME_FLAGS = [
  "--headless=new",
  "--no-sandbox",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-default-apps",
  "--disable-extensions",
  "--mute-audio",
  "--use-mock-keychain",
  "--password-store=basic",
];

export async function launchDoroBrowser(
  executable: string = process.env.OMB_UI_CHROMIUM || "/usr/bin/chromium-browser",
): Promise<DoroBrowser> {
  const baseTmp = process.env.TMPDIR || process.env.OMB_TEST_HOME || tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const profile = mkdtempSync(join(baseTmp, "doro-chrome-"));
  const child: ChildProcess = spawn(
    executable,
    [...CHROME_FLAGS, `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"],
    {
      env: {
        PATH: process.env.PATH,
        HOME: profile,
        USERPROFILE: profile,
        TMPDIR: baseTmp,
      },
      stdio: "ignore",
    },
  );
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 30_000;
  while (!existsSync(portFile) || readFileSync(portFile, "utf8").trim().split("\n").length < 2) {
    if (Date.now() > deadline || child.exitCode !== null) {
      child.kill("SIGKILL");
      await removeTempDir(profile);
      throw new Error("Headless Chromium did not open DevToolsActivePort");
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const [port, endpoint] = readFileSync(portFile, "utf8").trim().split("\n");
  const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise<void>((resolvePromise, reject) => {
    socket.addEventListener("open", () => resolvePromise(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Chromium CDP socket failed")), { once: true });
  });
  const cdp = new CdpClient(socket);

  return {
    pid: child.pid!,
    async newPage(options: DoroPageOptions = {}) {
      const width = options.width ?? 1440;
      const height = options.height ?? 900;
      const { targetId } = (await cdp.send("Target.createTarget", {
        url: "about:blank",
        width,
        height,
        newWindow: true,
      })) as { targetId: string };
      const { sessionId } = (await cdp.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      })) as { sessionId: string };
      const send = (method: string, params: Params = {}) => cdp.send(method, params, sessionId);
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await send("Page.addScriptToEvaluateOnNewDocument", { source: buildInitScript(options) });
      const evaluate = async <T = unknown>(expression: string, awaitPromise = true): Promise<T> => {
        const res = (await send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise,
        })) as { result?: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
        if (res.exceptionDetails) {
          throw new Error(`page: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
        }
        return res.result?.value as T;
      };
      return {
        send,
        async navigate(url: string) {
          await send("Page.navigate", { url });
        },
        async reload() {
          await evaluate("window.__doroProbe.reloading = true");
          await send("Page.reload", { ignoreCache: true });
          if (!await this.waitFor("window.__doroProbe && !window.__doroProbe.reloading && document.readyState === 'complete'")) {
            throw new Error("Chromium did not finish loading the new document");
          }
        },
        evaluate,
        async waitFor(expression: string, timeoutMs = 20_000) {
          const end = Date.now() + timeoutMs;
          while (Date.now() < end) {
            if (await evaluate<boolean>(`Boolean(${expression})`, false).catch(() => false)) return true;
            await new Promise((r) => setTimeout(r, 50));
          }
          return false;
        },
        async close() {
          await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        },
      };
    },
    async close() {
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
      await waitForExit(child, { signal: "SIGTERM", graceMs: 10_000 });
      await removeTempDir(profile);
    },
  };
}

export interface LocalHttpFixture {
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Starts a loopback HTTP server strictly within OMB_TEST_PORTS for isolated browser tests. */
export async function startLoopbackHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LocalHttpFixture> {
  const port = await allocateTestPort([0]);
  const server = createServer(handler);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolvePromise());
  });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections?.();
      server.close(() => resolvePromise());
    }),
  };
}

export interface H1HostHandle {
  url: string;
  pid: number;
  dataDir: string;
  close(): Promise<void>;
}

/** Launches an isolated H1 host (compiled dist-server when available, or source fallback) strictly in OMB_TEST_PORTS. */
export async function launchH1FixtureHost(options: {
  site: string;
  compiled?: boolean;
  dataDir?: string;
}): Promise<H1HostHandle> {
  if (!options.compiled) {
    const fixture = await launchVerificationServer(
      process.env,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      options.site,
    );
    return {
      url: fixture.info.url,
      pid: fixture.info.pid,
      dataDir: fixture.info.dataDir,
      close: () => fixture.close(),
    };
  }

  const baseTmp = process.env.TMPDIR || process.env.OMB_TEST_HOME || tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const dataDir = options.dataDir ?? mkdtempSync(join(baseTmp, "h1-host-"));
  const port = await allocateTestPort([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const config = join(dataDir, "config.json");
  if (!existsSync(config)) {
    writeFileSync(
      config,
      JSON.stringify({
        language: "en",
        features: { smartSetupChoices: false },
        instances: {
          claude: { driver: "claudeAgent", config: { cli: resolve("server/testing/fake-claude-cli.ts") } },
        },
      }),
    );
  }
  const env = verificationServerEnvironment({ OMB_DEV_TRUST_LOCAL_BROWSER: "0" }, dataDir, port);
  env.OMB_STATIC_DIR = options.site;
  const child = spawn(
    process.execPath,
    [resolve("dist-server/openmausbot.js"), "serve", "--local", "--port", String(port), "--data-dir", dataDir],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-1500);
  });
  const close = () => waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
  try {
    const deadline = Date.now() + 45_000;
    let pid = 0;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`H1 host exited early: ${stderr}`);
      const res = await fetch(`${url}/api/health`).catch(() => null);
      if (res?.ok) {
        const body = (await res.json()) as { pid: number; static?: boolean };
        if (body.pid && body.static) {
          pid = body.pid;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!pid) throw new Error(`H1 host did not become healthy at ${url}: ${stderr}`);
    return { url, pid, dataDir, close };
  } catch (error) {
    await close();
    throw error;
  }
}
