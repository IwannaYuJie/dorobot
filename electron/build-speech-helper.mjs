// A real app bundle: macOS TCC reads the executable's bundle Info.plist and kills a loose binary that lacks one.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.dirname(electronDir);
const resourcesDir = path.join(electronDir, "resources");

export const speechHelperBundle = path.join(resourcesDir, "OpenMausBot Speech.app");
export const speechHelperBinary = path.join(speechHelperBundle, "Contents", "MacOS", "speech-helper");
export const doroSpeechHelperBundle = path.join(resourcesDir, "DoroBot Speech.app");
export const doroSpeechHelperBinary = path.join(doroSpeechHelperBundle, "Contents", "MacOS", "speech-helper");

const SWIFT_ARCH = { arm64: "arm64", x64: "x86_64", x86_64: "x86_64" };

function resolveTargetArches(arches) {
  if (Array.isArray(arches) && arches.length > 0) {
    return arches.map((arch) => {
      const mapped = SWIFT_ARCH[arch];
      if (!mapped) throw new Error(`Unsupported speech-helper architecture: ${arch}`);
      return mapped;
    });
  }
  return ["arm64", "x86_64"];
}

export function buildSpeechHelper({ doro = false, arches = null } = {}) {
  const bundle = doro ? doroSpeechHelperBundle : speechHelperBundle;
  const binary = doro ? doroSpeechHelperBinary : speechHelperBinary;
  const plistName = doro ? "doro-speech-helper-Info.plist" : "speech-helper-Info.plist";
  const targets = resolveTargetArches(arches);

  const contents = path.join(bundle, "Contents");
  mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  copyFileSync(path.join(resourcesDir, plistName), path.join(contents, "Info.plist"));

  if (targets.length === 1) {
    const arch = targets[0];
    execFileSync(
      "swiftc",
      ["-O", "-target", `${arch}-apple-macos12`, path.join(resourcesDir, "speech-helper.swift"), "-o", binary],
      { stdio: "inherit", timeout: 120_000 },
    );
    const builtArchs = execFileSync("lipo", ["-archs", binary], { timeout: 60_000 }).toString();
    if (!builtArchs.includes(arch)) {
      throw new Error(`speech helper missing target arch ${arch}: ${builtArchs.trim()}`);
    }
  } else {
    // Universal, since the helper rides in both arm64 and x64 apps and bare `swiftc` builds host-arch only. macos12 = LSMinimumSystemVersion.
    const slices = targets.map((arch) => {
      const slice = `${binary}-${arch}`;
      execFileSync(
        "swiftc",
        ["-O", "-target", `${arch}-apple-macos12`, path.join(resourcesDir, "speech-helper.swift"), "-o", slice],
        { stdio: "inherit", timeout: 120_000 },
      );
      return slice;
    });
    execFileSync("lipo", ["-create", ...slices, "-output", binary], {
      stdio: "inherit",
      timeout: 60_000,
    });
    for (const slice of slices) rmSync(slice, { force: true });
    const archs = execFileSync("lipo", ["-archs", binary], { timeout: 60_000 }).toString();
    if (!archs.includes("arm64") || !archs.includes("x86_64")) {
      throw new Error(`speech helper is not universal: ${archs.trim()}`);
    }
  }

  // Ad-hoc signed for dev with the release's audio entitlement; electron-builder replaces it when signing.
  execFileSync(
    "codesign",
    [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      path.join(projectDir, "build", "entitlements.mac.plist"),
      bundle,
    ],
    { stdio: "inherit", timeout: 30_000 },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const doro = args.includes("--doro") || process.env.DORO_DESKTOP_BUILD === "1";
  const archIndex = args.indexOf("--arch");
  const archArg = archIndex >= 0 ? args[archIndex + 1] : null;
  const arches = archArg ? archArg.split(",").map((v) => v.trim()).filter(Boolean) : null;
  buildSpeechHelper({ doro, arches });
}
