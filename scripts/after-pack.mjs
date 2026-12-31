import { chmod, lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { LICENSE_FILES } from "./cua-linux-release.mjs";
import {
  executableTarget,
  verifyCloudflaredExecutable,
} from "./prepare-cloudflared.mjs";
import { fileURLToPath } from "node:url";
import { verifyBrowserBundle } from "./prepare-browser.mjs";
import { pinnedDuckdbVersion, pinnedOnePasswordVersion, pinnedResvgVersion, verifyDuckdbTree } from "./prepare-duckdb.mjs";
import { LIPO_ARCH, isMachO, writeThinMachO } from "./mac-thin.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function requireRealDirectory(directory, mode = 0o755) {
  const details = await lstat(directory);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a real directory: ${directory}`);
  }
  if (mode !== undefined) await chmod(directory, mode);
}

async function requireRegularFile(file, mode) {
  const details = await lstat(file);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a regular file: ${file}`);
  }
  if (mode !== undefined) await chmod(file, mode);
}

async function validateCloudflared(resources, platform, required) {
  const root = path.join(resources, "cloudflared");
  try {
    await lstat(root);
  } catch (error) {
    // Unit fixtures for the older CUA-only hook do not carry every packaged
    // resource. A real electron-builder context must fail closed because its
    // copier only warns when an extraResources `from` path is missing.
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }

  const unixMode = platform === "win32" ? undefined : 0o755;
  await requireRealDirectory(root, unixMode);
  const executable = path.join(root, platform === "win32" ? "cloudflared.exe" : "cloudflared");
  if (JSON.stringify(await readdir(root)) !== JSON.stringify([path.basename(executable)])) {
    throw new Error(`Unexpected entries in packaged cloudflared resource: ${root}`);
  }
  await requireRegularFile(executable, unixMode);
  const target = executableTarget(await readFile(executable));
  const allowed = {
    darwin: new Set(["darwin-arm64", "darwin-x64"]),
    linux: new Set(["linux-x64"]),
    win32: new Set(["win32-x64"]),
  }[platform];
  if (!allowed?.has(target)) {
    throw new Error(`Packaged ${platform} app contains the wrong cloudflared target: ${target}`);
  }
  verifyCloudflaredExecutable(executable, target);

  const licenses = path.join(resources, "licenses");
  await requireRealDirectory(licenses, unixMode);
  await requireRegularFile(
    path.join(licenses, "cloudflared-LICENSE.txt"),
    platform === "win32" ? undefined : 0o644,
  );
  await requireRegularFile(
    path.join(licenses, "cloudflared-README.md"),
    platform === "win32" ? undefined : 0o644,
  );
}

// The DuckDB binding the server requires at runtime (server/data/engine.ts):
// the pinned packages, the native binding beside its library, and on macOS
// only this app's slice, so an Intel Mac never gets an arm64-only dylib.
async function validateDuckdb(resources, platform, arch, required) {
  const duckdb = path.join(resources, "duckdb");
  const present = await lstat(duckdb).then(() => true, (error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  // Unit fixtures carry only the resources they test; a real build fails
  // closed because electron-builder only warns about a missing `from`.
  if (!present && !required) return;
  if (!arch) throw new Error(`Unsupported DuckDB package architecture: ${arch}`);
  await requireRealDirectory(duckdb, platform === "win32" ? undefined : 0o755);
  await verifyDuckdbTree(duckdb, platform, arch, pinnedDuckdbVersion(root), pinnedResvgVersion(root), pinnedOnePasswordVersion(root));
}

// Google ships macOS Platform Tools universal, and the shared top-level
// extraResources entry copies that tree into both single-arch apps. Keep only
// this app's slice, before electron-builder signs the nested code.
async function thinMacPlatformTools(resources, arch) {
  const root = path.join(resources, "android-platform-tools", "darwin");
  let entries;
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!arch) throw new Error("Unsupported macOS package architecture for Android Platform Tools");
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && await isMachO(file)) await writeThinMachO(file, file, LIPO_ARCH[arch]);
  }
}

// electron-builder normalizes copied resource directories to 0775. That is
// unsafe for a root-owned executable path after DEB/AppImage installation, so
// repair and revalidate the exact tree after resources are copied and before
// either artifact target is assembled.
async function resolveMacAppName(context) {
  const configured = context.packager?.appInfo?.productFilename;
  if (typeof configured === "string" && configured.trim()) {
    return configured.endsWith(".app") ? configured : `${configured}.app`;
  }
  try {
    const entries = await readdir(context.appOutDir, { withFileTypes: true });
    const bundles = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app")).map((entry) => entry.name);
    if (bundles.includes("DoroBot.app")) return "DoroBot.app";
    if (bundles.includes("OpenMausBot.app")) return "OpenMausBot.app";
    if (bundles.length === 1) return bundles[0];
  } catch {
  }
  return "OpenMausBot.app";
}

async function validateDoroPackage(resources, { electronPlatformName: platform, packager }) {
  const markerPath = path.join(resources, "doro-desktop.json");
  try {
    await requireRegularFile(markerPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  // Fail closed: DoroBot builds must never ship app-update.yml.
  const appUpdateYml = path.join(resources, "app-update.yml");
  const hasAppUpdateYml = await lstat(appUpdateYml).then(() => true, (error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  if (hasAppUpdateYml) {
    throw new Error(`DoroBot package must not include app-update.yml: ${appUpdateYml}`);
  }

  if (!packager) return;
  if (platform === "win32") {
    for (const file of [
      "cua-driver.exe",
      "cua-driver-background.exe",
      "cua-sdk/cua-sdk.mjs",
      "cua-sdk/native/cua_driver_sdk.dll",
      "cua-sdk/native/cua_driver_node_runtime.node",
      "server/index.js",
      "server/desktop-entry.mjs",
      "ui/index.html",
    ]) {
      await requireRegularFile(path.join(resources, file));
    }
  }
  if (platform !== "darwin") return;

  const speechPlist = path.join(resources, "DoroBot Speech.app", "Contents", "Info.plist");
  const plistContent = await readFile(speechPlist, "utf8");
  if (!plistContent.includes("org.dorobot.desktop.speech-helper")) {
    throw new Error(`DoroBot Speech.app has unexpected CFBundleIdentifier in ${speechPlist}`);
  }
  await requireRegularFile(path.join(resources, "cua-driver"), 0o755);
  await requireRegularFile(path.join(resources, "cua-sdk", "cua-sdk.mjs"));
}

export default async function afterPack(context) {
  const resources = context.packager?.getResourcesDir?.(context.appOutDir) ?? (
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, await resolveMacAppName(context), "Contents", "Resources")
      : path.join(context.appOutDir, "resources")
  );
  await validateDoroPackage(resources, context);
  await validateCloudflared(resources, context.electronPlatformName, Boolean(context.packager));
  const browserRoot = path.join(resources, "browser-engine");
  const hasBrowser = await lstat(browserRoot).then(() => true, (error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  const arch = { 1: "x64", 3: "arm64" }[context.arch];
  // electron-builder warns and skips missing extraResources. A real package
  // must fail here, before signing, rather than silently ship without Chrome.
  if (hasBrowser || context.packager) {
    if (!arch) throw new Error(`Unsupported desktop browser package architecture: ${context.arch}`);
    await verifyBrowserBundle(browserRoot, `${context.electronPlatformName}-${arch}`);
  }
  await validateDuckdb(resources, context.electronPlatformName, arch, Boolean(context.packager));
  if (context.electronPlatformName === "darwin") await thinMacPlatformTools(resources, arch);

  if (context.electronPlatformName !== "linux") return;

  const cuaRoot = path.join(resources, "cua-linux-x64");
  const licenses = path.join(cuaRoot, "licenses");
  for (const directory of [context.appOutDir, resources, cuaRoot, licenses]) {
    await requireRealDirectory(directory);
  }
  for (const executable of ["cua-driver", "cua-cursor-theme"]) {
    await requireRegularFile(path.join(cuaRoot, executable), 0o755);
  }
  await requireRegularFile(path.join(cuaRoot, "release.json"), 0o644);
  for (const license of LICENSE_FILES) {
    await requireRegularFile(path.join(licenses, license), 0o644);
  }
}
