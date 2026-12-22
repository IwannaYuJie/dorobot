import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BRAND,
  DORO_BRAND,
  applyDefaultSavedServer,
  brandDesktopText,
  detectDoroDesktopBuild,
  isAutoUpdateDisabled,
  isChromeRailWanted,
  normalizeDeepLinkForBrand,
  resolveBrandWindowTitle,
  resolveDesktopBrand,
  resolveDesktopDataDir,
  resolveHostBundleId,
  resolveSharedComputerName,
} from "./doro-brand.mjs";
import vm from "node:vm";
import { CHROME_RAIL_PATH, createChromeRail } from "./chrome-rail.mjs";
import { createDesktopPrefs, createDesktopText } from "./desktop-prefs.mjs";
import environments from "./environments.cjs";
import nativeTextModule from "./native-text.cjs";
import { packageUrlFromDeepLink } from "./package-link.mjs";
import { chatLinkFrom } from "./chat-link.mjs";
import { parseServerInput } from "./server-address.mjs";
import afterPack from "../scripts/after-pack.mjs";

const tempDirs = [];
function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("DoroBot desktop brand & coexistence isolation", () => {
  it("preserves default OpenMausBot brand when no Doro marker, plist, or env is present", () => {
    const resources = mkTemp("omb-default-res-");
    const brand = resolveDesktopBrand({ env: {}, isPackaged: true, resourcesPath: resources, appName: "OpenMausBot", platform: "darwin" });
    expect(brand).toEqual(DEFAULT_BRAND);
    expect(resolveDesktopDataDir({ env: {}, homeDir: "/Users/alice", brand })).toBe("/Users/alice/.openmausbot");
    expect(resolveHostBundleId({ env: {}, isPackaged: true, resourcesPath: resources, platform: "darwin" })).toBe("com.openmausbot.app");
  });

  it("detects DoroBot build from packaged marker or macOS Info.plist and isolates data dir + bundle ID", () => {
    const appDir = mkTemp("doro-app-");
    const contentsDir = path.join(appDir, "DoroBot.app", "Contents");
    const resources = path.join(contentsDir, "Resources");
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(
      path.join(contentsDir, "Info.plist"),
      `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>org.dorobot.desktop</string></dict></plist>`,
    );

    expect(detectDoroDesktopBuild({ env: {}, isPackaged: true, resourcesPath: resources, platform: "darwin" })).toBe(true);
    const brand = resolveDesktopBrand({ env: {}, isPackaged: true, resourcesPath: resources, platform: "darwin" });
    expect(brand).toEqual(DORO_BRAND);
    expect(resolveHostBundleId({ env: {}, isPackaged: true, resourcesPath: resources, platform: "darwin" })).toBe("org.dorobot.desktop");
    expect(resolveDesktopDataDir({ env: {}, homeDir: "/Users/alice", brand })).toBe("/Users/alice/.dorobot");
    expect(resolveDesktopDataDir({ env: { OMB_DATA_DIR: "/custom/doro" }, homeDir: "/Users/alice", brand })).toBe("/custom/doro");
  });

  it("supports DORO_COMPUTER_NAME override while falling back to os.hostname()", () => {
    expect(resolveSharedComputerName({ env: { DORO_COMPUTER_NAME: "  My-Doro-Mac  " }, hostname: "macbook.local" })).toBe("My-Doro-Mac");
    expect(resolveSharedComputerName({ env: {}, hostname: "macbook.local" })).toBe("macbook.local");
    expect(resolveSharedComputerName({ env: { DORO_COMPUTER_NAME: "   " }, hostname: "", fallback: "This computer" })).toBe("This computer");
  });

  it("disables auto-update on Doro build marker, DORO_DISABLE_AUTO_UPDATE, or missing app-update.yml", () => {
    const resources = mkTemp("doro-upd-res-");
    expect(isAutoUpdateDisabled({ env: { DORO_DISABLE_AUTO_UPDATE: "1" }, isPackaged: true, resourcesPath: undefined })).toBe(true);
    expect(isAutoUpdateDisabled({ env: { DORO_DESKTOP_BUILD: "1" }, isPackaged: true, resourcesPath: undefined })).toBe(true);
    // Packaged app with app.asar but missing app-update.yml must disable auto-update.
    fs.writeFileSync(path.join(resources, "app.asar"), "mock-asar");
    expect(isAutoUpdateDisabled({ env: {}, isPackaged: true, resourcesPath: resources })).toBe(true);
    // Upstream packaged OpenMausBot with app-update.yml stays enabled.
    fs.writeFileSync(path.join(resources, "app-update.yml"), "provider: github\n");
    expect(isAutoUpdateDisabled({ env: {}, isPackaged: true, resourcesPath: resources })).toBe(false);
    // Adding doro-desktop.json disables auto-update even if app-update.yml were somehow present.
    fs.writeFileSync(path.join(resources, "doro-desktop.json"), JSON.stringify({ brand: "dorobot" }));
    expect(isAutoUpdateDisabled({ env: {}, isPackaged: true, resourcesPath: resources })).toBe(true);
  });

  it("leaves a new or existing install local until a server is chosen", () => {
    const empty = { environments: [], activeId: environments.LOCAL_ID };
    const seeded = applyDefaultSavedServer(empty, {
      brand: DORO_BRAND,
      fileExists: false,
      withEnvironment: environments.withEnvironment,
      withActive: environments.withActive,
      makeId: () => "doro-seed-id",
    });
    expect(seeded.seeded).toBe(false);
    expect(seeded.state).toEqual(empty);

    // Existing environments.json (even empty after user removed servers) must NOT be overwritten.
    const existingEmpty = applyDefaultSavedServer(empty, {
      brand: DORO_BRAND,
      fileExists: true,
      withEnvironment: environments.withEnvironment,
      withActive: environments.withActive,
      makeId: () => "unused",
    });
    expect(existingEmpty.seeded).toBe(false);
    expect(existingEmpty.state).toBe(empty);

    // Default OpenMausBot never seeds.
    const upstream = applyDefaultSavedServer(empty, {
      brand: DEFAULT_BRAND,
      fileExists: false,
      withEnvironment: environments.withEnvironment,
      withActive: environments.withActive,
      makeId: () => "unused",
    });
    expect(upstream.seeded).toBe(false);
  });

  it("accepts dorobot:// URL scheme for package, chat, pair, and brand-normalized links", () => {
    const pkg = "https://raw.githubusercontent.com/acme/bots/main/helper.md";
    expect(packageUrlFromDeepLink(`dorobot://install?url=${encodeURIComponent(pkg)}`)).toBe(pkg);
    expect(chatLinkFrom("dorobot://bot/abc-123")).toBe("dorobot://bot/abc-123");
    expect(parseServerInput("dorobot://pair?address=https://workspace.example.org")).toMatchObject({
      ok: true,
      candidates: ["https://workspace.example.org"],
    });
    expect(normalizeDeepLinkForBrand("dorobot://cloud", DORO_BRAND)).toBe("openmausbot://cloud");
    expect(normalizeDeepLinkForBrand("dorobot://cloud", DEFAULT_BRAND)).toBe("dorobot://cloud");
  });

  it("supports DoroBot.app in after-pack.mjs and fails closed if app-update.yml sneaks in", async () => {
    const appOutDir = mkTemp("doro-after-pack-");
    const resources = path.join(appOutDir, "DoroBot.app", "Contents", "Resources");
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, "doro-desktop.json"), JSON.stringify({ brand: "dorobot" }));

    // Passes cleanly without app-update.yml
    await expect(afterPack({ electronPlatformName: "darwin", arch: 3, appOutDir })).resolves.toBeUndefined();

    // Fails closed if app-update.yml exists in a DoroBot bundle
    fs.writeFileSync(path.join(resources, "app-update.yml"), "provider: github\n");
    await expect(afterPack({ electronPlatformName: "darwin", arch: 3, appOutDir })).rejects.toThrow(/must not include app-update\.yml/);
  });

  it("hides the left chrome rail in DoroBot mode while preserving the held sheet channel", () => {
    expect(
      isChromeRailWanted({
        brand: DORO_BRAND,
        desktopRemoteAccess: false,
        serverReady: true,
        hasPendingSwitch: true,
        placeCount: 3,
      }),
    ).toBe(false);

    expect(
      isChromeRailWanted({
        brand: DEFAULT_BRAND,
        desktopRemoteAccess: false,
        serverReady: true,
        hasPendingSwitch: false,
        placeCount: 2,
      }),
    ).toBe(true);
    expect(
      isChromeRailWanted({
        brand: DEFAULT_BRAND,
        desktopRemoteAccess: true,
        serverReady: true,
        hasPendingSwitch: false,
        placeCount: 2,
      }),
    ).toBe(false);

    // End-to-end check with createChromeRail: rail stays hidden, but holdOpen(true) still attaches for account sheets.
    const views = [];
    const added = [];
    const fakeWin = {
      isDestroyed: () => false,
      getContentSize: () => [1200, 800],
      on: vi.fn(),
      once: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        mainFrame: {},
        on: vi.fn(),
        send: vi.fn(),
        focus: vi.fn(),
      },
      contentView: {
        addChildView: vi.fn((v) => added.push(v)),
        removeChildView: vi.fn((v) => {
          const i = added.indexOf(v);
          if (i >= 0) added.splice(i, 1);
        }),
      },
    };
    const rail = createChromeRail({
      createView: () => {
        const view = {
          setBounds: vi.fn(),
          setBackgroundColor: vi.fn(),
          webContents: {
            isDestroyed: () => false,
            mainFrame: {},
            setWindowOpenHandler: vi.fn(),
            on: vi.fn(),
            send: vi.fn(),
            loadURL: vi.fn(async () => {}),
            focus: vi.fn(),
            close: vi.fn(),
          },
        };
        views.push(view);
        return view;
      },
      preload: "/tmp/preload.cjs",
      args: () => [],
      url: () => "http://127.0.0.1:8799/__rail",
      wanted: () =>
        isChromeRailWanted({
          brand: DORO_BRAND,
          desktopRemoteAccess: false,
          serverReady: true,
          hasPendingSwitch: false,
          placeCount: 2,
        }),
      prefs: () => ({ railHidden: () => false, windowFrame: () => true }),
      changed: vi.fn(),
      log: vi.fn(),
    });
    rail.attach(fakeWin);
    expect(rail.shown()).toBe(false);
    expect(added).toHaveLength(0);

    rail.holdOpen(true);
    expect(rail.shown()).toBe(true);
    expect(added).toHaveLength(1);
    rail.holdOpen(false);
    expect(rail.shown()).toBe(false);
    expect(added).toHaveLength(0);

    // Verify electron/main.mjs's actual chromeRail wiring evaluates wanted() === false for DORO_BRAND.
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const mainSource = fs.readFileSync(path.join(root, "electron/main.mjs"), "utf8").replace(/\r\n/g, "\n");
    const start = mainSource.indexOf("const chromeRail = createChromeRail(");
    const end = mainSource.indexOf("chromeRail.install(ipcMain);", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const wiredAdded = [];
    const wiredWin = { ...fakeWin, contentView: { addChildView: vi.fn((v) => wiredAdded.push(v)), removeChildView: vi.fn() } };
    const wiredRail = vm.runInContext(
      `${mainSource.slice(start, end)} chromeRail`,
      vm.createContext({
        createChromeRail,
        CHROME_RAIL_PATH,
        DESKTOP_BRAND: DORO_BRAND,
        WebContentsView: function WebContentsView() { return views[0]; },
        path: { join: (...parts) => parts.join("/") },
        __dirname: "/app",
        slog: () => {},
        desktopCompanionRendererArguments: () => [],
        app: { isPackaged: true, getVersion: () => "0.1.161-doro.64" },
        desktopRemoteAccess: null,
        rendererOrigin: () => "http://127.0.0.1:8799",
        serverReady: true,
        placeSwitch: { target: () => null },
        railList: () => [{ id: "local" }, { id: "doro" }],
        desktopPrefs: { railHidden: () => false, setRailHidden: () => {}, windowFrame: () => true },
        rail: { changed: () => {} },
      }),
    );
    wiredRail.attach(wiredWin);
    expect(wiredRail.shown()).toBe(false);
    expect(wiredAdded).toHaveLength(0);
  });

  it("brands nativeT copy to DoroBot without altering CLI commands or upstream OpenMausBot", () => {
    const rawEn = nativeTextModule.createNativeText({ saved: "en" });
    const doroEn = brandDesktopText(rawEn, DORO_BRAND);
    expect(doroEn.t("native.boot.failed.title")).toBe("DoroBot could not start");
    expect(doroEn.t("native.connect.localNetwork", { host: "workspace.example.org" })).toContain("turn on DoroBot");
    expect(doroEn.t("native.title.hosted", { name: "Staging", host: "staging.example.com" })).toBe(
      "DoroBot — Hosted: Staging (staging.example.com)",
    );
    // Lowercase CLI commands must stay untouched.
    expect(doroEn.t("native.connect.oldCode")).toContain("openmausbot pair");

    // Language switching on the wrapped desktop text keeps state synchronized.
    expect(doroEn.set("zh-tw")).toBe(true);
    expect(doroEn.t("native.title.hosted", { name: "Staging", host: "staging.example.com" })).toBe(
      "DoroBot — 託管：Staging（staging.example.com）",
    );

    // createDesktopText(app) automatically applies DoroBot branding when DORO_DESKTOP_BUILD=1.
    vi.stubEnv("DORO_DESKTOP_BUILD", "1");
    const fakePrefs = createDesktopPrefs({ read: () => ({ language: "zh-tw" }), write: () => {} });
    const desktopDoroText = createDesktopText({ isPackaged: true, isReady: () => true, getLocale: () => "zh-TW", getName: () => "DoroBot" }, fakePrefs);
    expect(desktopDoroText.t("native.title.hosted", { name: "Staging", host: "staging.example.com" })).toBe(
      "DoroBot — 託管：Staging（staging.example.com）",
    );
    vi.unstubAllEnvs();

    // Default upstream brand returns the original text object untouched.
    const upstreamEn = nativeTextModule.createNativeText({ saved: "en" });
    expect(brandDesktopText(upstreamEn, DEFAULT_BRAND)).toBe(upstreamEn);
    expect(upstreamEn.t("native.boot.failed.title")).toBe("OpenMausBot could not start");
  });

  it("simplifies DoroBot window title on default workspace.example.org without repeating DoroBot", () => {
    const doroZh = brandDesktopText(nativeTextModule.createNativeText({ saved: "zh-tw" }), DORO_BRAND);
    const defaultServerState = {
      activeId: "doro-1",
      environments: [{ id: "doro-1", kind: "remote", name: "DoroBot", origin: "https://workspace.example.org" }],
    };
    const otherServerState = {
      activeId: "other-1",
      environments: [{ id: "other-1", kind: "remote", name: "Staging", origin: "https://staging.example.com" }],
    };

    expect(
      resolveBrandWindowTitle({
        state: defaultServerState,
        t: doroZh.t,
        brand: { ...DORO_BRAND, defaultServerOrigin: "https://workspace.example.org" },
        workspaceWindowTitle: environments.workspaceWindowTitle,
        activeEnvironment: environments.activeEnvironment,
      }),
    ).toBe("DoroBot");

    expect(
      resolveBrandWindowTitle({
        state: otherServerState,
        t: doroZh.t,
        brand: DORO_BRAND,
        workspaceWindowTitle: environments.workspaceWindowTitle,
        activeEnvironment: environments.activeEnvironment,
      }),
    ).toBe("DoroBot — 託管：Staging（staging.example.com）");

    expect(
      resolveBrandWindowTitle({
        state: environments.withActive(defaultServerState, "local"),
        t: doroZh.t,
        brand: DORO_BRAND,
        workspaceWindowTitle: environments.workspaceWindowTitle,
        activeEnvironment: environments.activeEnvironment,
      }),
    ).toBe("DoroBot");

    // Upstream OpenMausBot keeps standard hosted title format.
    const rawEn = nativeTextModule.createNativeText({ saved: "en" });
    expect(
      resolveBrandWindowTitle({
        state: otherServerState,
        t: rawEn.t,
        brand: DEFAULT_BRAND,
        workspaceWindowTitle: environments.workspaceWindowTitle,
        activeEnvironment: environments.activeEnvironment,
      }),
    ).toBe("OpenMausBot — Hosted: Staging (staging.example.com)");
  });

  it("ships valid build/doro-icon.icns, doro-desktop.json, speech plist, and isolated publish-free electron-builder.doro.yml", () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const builderCfg = fs.readFileSync(path.join(root, "electron-builder.doro.yml"), "utf8");
    expect(builderCfg).toContain("appId: org.dorobot.desktop");
    expect(builderCfg).toContain("productName: DoroBot");
    expect(builderCfg).toMatch(/^extraMetadata:\r?\n\s+productName:\s+DoroBot$/m);
    expect(builderCfg).toContain("forceCodeSigning: true");
    expect(builderCfg).toContain("schemes: [dorobot]");
    expect(builderCfg).toContain("_dorobot._tcp");
    expect(builderCfg).not.toMatch(/^\s*publish\s*:/m);

    const speechPlist = fs.readFileSync(path.join(root, "electron/resources/doro-speech-helper-Info.plist"), "utf8");
    expect(speechPlist).toContain("<string>org.dorobot.desktop.speech-helper</string>");

    const icns = fs.readFileSync(path.join(root, "build/doro-icon.icns"));
    expect(icns.subarray(0, 4).toString("ascii")).toBe("icns");
    expect(icns.readUInt32BE(4)).toBe(icns.length);
  });
});
