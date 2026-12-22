// Coexistence & brand-isolation helpers for the custom DoroBot Mac desktop build.
// Default OpenMausBot builds remain untouched unless a Doro build marker, Info.plist
// bundle ID, or explicit DORO_* environment override is active.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DORO_APP_ID = "org.dorobot.desktop";
export const DEFAULT_APP_ID = "com.openmausbot.app";

export const DEFAULT_BRAND = Object.freeze({
  isDoro: false,
  productName: "DoroBot",
  appId: DEFAULT_APP_ID,
  urlScheme: "openmausbot",
  bonjourServiceType: "_openmausbot._tcp",
  dataDirName: ".openmausbot",
  speechHelperAppName: "OpenMausBot Speech.app",
  speechHelperBundleId: "com.openmausbot.app.speech-helper",
  defaultServerOrigin: null,
  defaultServerName: null,
  disableAutoUpdate: false,
});

export const DORO_BRAND = Object.freeze({
  isDoro: true,
  productName: "DoroBot",
  appId: DORO_APP_ID,
  urlScheme: "dorobot",
  bonjourServiceType: "_dorobot._tcp",
  dataDirName: ".dorobot",
  speechHelperAppName: "DoroBot Speech.app",
  speechHelperBundleId: "org.dorobot.desktop.speech-helper",
  defaultServerOrigin: null,
  defaultServerName: "DoroBot",
  disableAutoUpdate: true,
});

function truthyFlag(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function falsyFlag(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "no";
}

/** Reads CFBundleIdentifier from macOS Contents/Info.plist relative to Contents/Resources. */
export function readMacBundleId(
  resourcesPath,
  { platform = process.platform, existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {},
) {
  if (platform !== "darwin" || typeof resourcesPath !== "string" || !resourcesPath) return null;
  const plistPath = path.resolve(resourcesPath, "..", "Info.plist");
  try {
    if (!existsSync(plistPath)) return null;
    const raw = readFileSync(plistPath, "utf8");
    const match = raw.match(/<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

export function detectDoroDesktopBuild({
  env = process.env,
  isPackaged = false,
  resourcesPath = process.resourcesPath,
  appName = "",
  platform = process.platform,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  if (truthyFlag(env?.DORO_DESKTOP_BUILD)) return true;
  if (falsyFlag(env?.DORO_DESKTOP_BUILD)) return false;

  if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
    try {
      if (existsSync(path.join(resourcesPath, "doro-desktop.json"))) return true;
    } catch {}
    if (readMacBundleId(resourcesPath, { platform, existsSync, readFileSync }) === DORO_APP_ID) {
      return true;
    }
  }

  if (isPackaged && appName === DORO_BRAND.productName) return true;
  return false;
}

export function resolveDesktopBrand(options = {}) {
  return detectDoroDesktopBuild(options) ? DORO_BRAND : DEFAULT_BRAND;
}

/** Dynamic macOS/embedded CUA host bundle identifier. */
export function resolveHostBundleId(options = {}) {
  const {
    env = process.env,
    isPackaged = false,
    resourcesPath = process.resourcesPath,
    platform = process.platform,
    existsSync = fs.existsSync,
    readFileSync = fs.readFileSync,
  } = options;

  const explicit = typeof env?.CUA_DRIVER_HOST_BUNDLE_ID === "string"
    ? env.CUA_DRIVER_HOST_BUNDLE_ID.trim()
    : "";
  if (explicit) return explicit;

  if (isPackaged) {
    const plistBundleId = readMacBundleId(resourcesPath, { platform, existsSync, readFileSync });
    if (plistBundleId) return plistBundleId;
  }

  return detectDoroDesktopBuild(options) ? DORO_APP_ID : DEFAULT_APP_ID;
}

/** Isolated desktop data directory: ~/.dorobot for DoroBot builds, ~/.openmausbot by default. */
export function resolveDesktopDataDir({
  env = process.env,
  homeDir = os.homedir(),
  brand = DEFAULT_BRAND,
} = {}) {
  const override = typeof env?.OMB_DATA_DIR === "string" ? env.OMB_DATA_DIR : "";
  if (override) return override;
  return path.join(homeDir, brand?.dataDirName || DEFAULT_BRAND.dataDirName);
}

/** Shared computer display name, allowing DORO_COMPUTER_NAME to avoid hostname collisions. */
export function resolveSharedComputerName({
  env = process.env,
  hostname = os.hostname(),
  fallback = "",
} = {}) {
  const override = typeof env?.DORO_COMPUTER_NAME === "string" ? env.DORO_COMPUTER_NAME.trim() : "";
  if (override) return override.slice(0, 120);
  const host = typeof hostname === "string" ? hostname.trim() : "";
  return host.slice(0, 120) || fallback;
}

/** Hard gate for disabling electron-updater in DoroBot builds or packages without app-update.yml. */
export function isAutoUpdateDisabled(options = {}) {
  const {
    env = process.env,
    isPackaged = false,
    resourcesPath = process.resourcesPath,
    existsSync = fs.existsSync,
  } = options;

  if (truthyFlag(env?.DORO_DISABLE_AUTO_UPDATE)) return true;
  if (detectDoroDesktopBuild(options)) return true;
  if (isPackaged && typeof resourcesPath === "string" && resourcesPath.length > 0) {
    try {
      const hasPackagedBundle = existsSync(path.join(resourcesPath, "app.asar")) || existsSync(path.join(resourcesPath, "app"));
      if (hasPackagedBundle && !existsSync(path.join(resourcesPath, "app-update.yml"))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Seeds the default remote Saved Server (https://workspace.example.org) ONLY on first launch
 * when no environments.json exists yet and the saved list is empty. Never overwrites user config.
 */
export function applyDefaultSavedServer(
  state,
  { brand = DEFAULT_BRAND, fileExists = true, withEnvironment, withActive, makeId } = {},
) {
  if (!brand?.defaultServerOrigin) return { state, seeded: false };
  if (fileExists) return { state, seeded: false };
  if (Array.isArray(state?.environments) && state.environments.length > 0) {
    return { state, seeded: false };
  }
  const withServer = withEnvironment(
    state,
    { origin: brand.defaultServerOrigin, name: brand.defaultServerName || brand.productName },
    makeId,
  );
  const entry = withServer.environments.find((candidate) => candidate.origin === brand.defaultServerOrigin);
  if (!entry) return { state, seeded: false };
  return { state: withActive(withServer, entry.id), seeded: true };
}

/** Maps a custom brand scheme (e.g. dorobot://...) onto internal deep-link handlers. */
export function normalizeDeepLinkForBrand(rawUrl, brand = DEFAULT_BRAND) {
  if (typeof rawUrl !== "string" || !brand?.urlScheme || brand.urlScheme === "openmausbot") {
    return rawUrl;
  }
  const prefix = `${brand.urlScheme}://`;
  if (rawUrl.toLowerCase().startsWith(prefix.toLowerCase())) {
    return `openmausbot://${rawUrl.slice(prefix.length)}`;
  }
  return rawUrl;
}

/**
 * Scheme A: DoroBot hides the left server-switcher rail completely so top-bar and
 * settings toggles disappear automatically, while chrome-rail's `held` sheet path
 * remains untouched and Server menu / Settings computer-switch paths stay active.
 */
export function isChromeRailWanted({
  brand = DEFAULT_BRAND,
  desktopRemoteAccess = false,
  serverReady = false,
  hasPendingSwitch = false,
  placeCount = 0,
} = {}) {
  if (brand?.isDoro) return false;
  return !desktopRemoteAccess && (serverReady || hasPendingSwitch) && placeCount > 0;
}

/** Replaces exact "OpenMausBot" brand tokens in native desktop copy without touching CLI commands. */
export function brandNativeMessage(message, brand = DEFAULT_BRAND) {
  if (!brand?.isDoro || typeof message !== "string" || !brand.productName) return message;
  return message.replaceAll("OpenMausBot", brand.productName);
}

/** Wraps a native translator function so DoroBot native dialogs/menus/titles show "DoroBot". */
export function wrapBrandTranslator(t, brand = DEFAULT_BRAND) {
  if (typeof t !== "function" || !brand?.isDoro) return t;
  return (key, params) => brandNativeMessage(t(key, params), brand);
}

/** Wraps a createDesktopText() object so both nativeT(...) and nativeText.t(...) carry brand copy. */
export function brandDesktopText(desktopText, brand = DEFAULT_BRAND) {
  if (!desktopText || typeof desktopText.t !== "function" || !brand?.isDoro) return desktopText;
  return { ...desktopText, t: wrapBrandTranslator(desktopText.t, brand) };
}

/**
 * Computes the main window title. When DoroBot is viewing its default self-hosted
 * server (https://workspace.example.org), returns clean "DoroBot" rather than a redundant
 * "DoroBot — Hosted: DoroBot (workspace.example.org)".
 */
export function resolveBrandWindowTitle({
  state,
  companion = null,
  homeOrigin = null,
  t,
  brand = DEFAULT_BRAND,
  workspaceWindowTitle,
  activeEnvironment,
}) {
  if (brand?.isDoro && !companion && brand.defaultServerOrigin && typeof activeEnvironment === "function") {
    const active = activeEnvironment(state);
    if (active && active.kind !== "local" && active.origin === brand.defaultServerOrigin) {
      return brand.productName;
    }
  }
  return workspaceWindowTitle(state, companion, homeOrigin, t, brand?.productName || DEFAULT_BRAND.productName);
}
