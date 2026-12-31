import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { WEB_HOST_API } from "../shared/plugin-api/web.ts";

export const releaseFile = "web-release.json";
export const extensionReleaseFile = "release.json";
export const extensionCatalogFile = "extensions/catalog.json";
const UI_EXTENSIONS_ASSET_PREFIX = "/assets/extensions";
const UI_SLOTS = new Set(["page", "chat-head", "message", "composer", "sidebar", "settings"]);
const EXT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALLOWED_EXT_KEYS = new Set(["id", "version", "hostApi", "kind", "slot", "slots", "entry", "styles", "when"]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const asset = (path) => path.startsWith("assets/");

export function checkVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error("Expected --version major.minor.patch");
  }
}

export function hashes(dir) {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  return Object.fromEntries(paths.filter((path) => path !== releaseFile && path !== "extensions" && !path.startsWith("extensions/"))
    .map((path) => [path, sha256(readFileSync(join(dir, path)))]));
}

/** @returns {import("../shared/plugin-api/web.ts").WebReleaseManifest} */
export function webManifest(dir, version, gitHead) {
  const hostApi = { min: WEB_HOST_API, max: WEB_HOST_API };
  const metadata = { version, gitHead, hostApi, files: hashes(dir) };
  return { ...metadata, webBuild: version + "-" + sha256(JSON.stringify(metadata)) };
}

function checkGraph(dir, files) {
  const requireFile = (path) => {
    if (!Object.hasOwn(files, path)) throw new Error("Missing Web file: " + path);
  };
  requireFile("sw.js");
  requireFile(".vite/manifest.json");
  const graph = JSON.parse(readFileSync(join(dir, ".vite/manifest.json"), "utf8"));
  for (const html of ["index.html", "rail.html"]) {
    requireFile(html);
    const entry = graph[html];
    if (!entry?.isEntry || !readFileSync(join(dir, html), "utf8").includes('src="/' + entry.file + '"')) {
      throw new Error("Missing Vite entry: " + html);
    }
  }
  for (const chunk of Object.values(graph)) {
    for (const path of [chunk.file, ...chunk.css ?? [], ...chunk.assets ?? []]) requireFile(path);
    for (const key of [...chunk.imports ?? [], ...chunk.dynamicImports ?? []]) {
      if (!Object.hasOwn(graph, key)) throw new Error("Missing Vite dependency: " + key);
    }
  }
  return Object.values(graph).filter((chunk) => chunk.isDynamicEntry).length;
}

export function verifyWeb(dir, version, api = WEB_HOST_API) {
  const manifest = JSON.parse(readFileSync(join(dir, releaseFile), "utf8"));
  const { gitHead, hostApi, webBuild, files } = manifest;
  if (manifest.version !== version || !/^[0-9a-f]{40}$/.test(gitHead)) throw new Error("Invalid Web release metadata");
  const { min, max } = hostApi;
  if (![min, max, api].every(Number.isSafeInteger) || api < min || api > max) {
    throw new Error("Incompatible hostApi: " + api);
  }
  const actual = hashes(dir);
  const dynamicEntries = checkGraph(dir, actual);
  for (const path of new Set([...Object.keys(files), ...Object.keys(actual)])) {
    if (actual[path] !== files[path]) throw new Error("SHA-256 conflict: " + path);
  }
  const digest = sha256(JSON.stringify({ version, gitHead, hostApi, files: actual }));
  if (webBuild !== version + "-" + digest) throw new Error("Web build digest mismatch");
  return { manifest, dynamicEntries };
}

/** @returns {import("../shared/plugin-api/web.ts").WebReleaseStatus} */
export function report(command, { manifest, dynamicEntries }) {
  const { files, ...metadata } = manifest;
  const paths = Object.keys(files);
  return { command, ...metadata, files: paths.length, assets: paths.filter(asset).length, dynamicEntries };
}

function installedBuild(versions, version) {
  if (!existsSync(versions)) return;
  return readdirSync(versions).find((name) => name.startsWith(version + "-"));
}

function verifyInstalled(site, version, webBuild, api) {
  const checked = verifyWeb(join(site, "versions", webBuild), version, api);
  if (checked.manifest.webBuild !== webBuild) throw new Error("Web build directory mismatch");
  for (const [path, digest] of Object.entries(checked.manifest.files)) {
    if (asset(path) && sha256(readFileSync(join(site, path))) !== digest) {
      throw new Error("Shared asset SHA-256 conflict: " + path);
    }
  }
  return checked;
}

function stage(source, site, version, api) {
  const { manifest } = verifyWeb(source, version, api);
  const { webBuild, files } = manifest;
  const versions = join(site, "versions");
  mkdirSync(versions, { recursive: true });
  const installed = installedBuild(versions, version);
  if (installed) {
    if (installed !== webBuild) throw new Error("Web version already exists with different content: " + version);
    return verifyInstalled(site, version, installed, api);
  }
  const temp = mkdtempSync(join(versions, ".stage-"));
  try {
    const additions = [];
    for (const path of [...Object.keys(files), releaseFile]) {
      const dest = join(temp, path);
      mkdirSync(dirname(dest), { recursive: true });
      if (asset(path) && existsSync(join(site, path))) {
        linkSync(join(site, path), dest);
      } else {
        copyFileSync(join(source, path), dest);
        if (asset(path)) additions.push(path);
      }
    }
    const checked = verifyWeb(temp, version, api);
    if (checked.manifest.webBuild !== webBuild) throw new Error("Web build changed during stage");
    for (const path of additions) {
      mkdirSync(dirname(join(site, path)), { recursive: true });
      linkSync(join(temp, path), join(site, path));
    }
    const extensionsLink = join(temp, "extensions");
    if (!existsSync(extensionsLink)) {
      symlinkSync(join("..", "..", "extensions"), extensionsLink, "dir");
    }
    renameSync(temp, join(versions, webBuild));
    return checked;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function switchWeb(site, version, api) {
  const webBuild = installedBuild(join(site, "versions"), version);
  if (!webBuild) throw new Error("Web version has not been staged: " + version);
  const checked = verifyInstalled(site, version, webBuild, api);
  const temp = mkdtempSync(join(site, ".switch-"));
  try {
    const pointer = join(temp, "current");
    symlinkSync(join("versions", webBuild), pointer, "dir");
    renameSync(pointer, join(site, "current"));
    return checked;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function extensionHashes(dir) {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => path !== extensionReleaseFile)
    .sort();
  return Object.fromEntries(paths.map((path) => [path, sha256(readFileSync(join(dir, path)))]));
}

function checkExtensionManifest(manifest, id, version, api) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Invalid UI extension manifest: expected object");
  }
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_EXT_KEYS.has(key)) throw new Error("Invalid UI extension manifest: unsupported field " + key);
  }
  if (!EXT_ID_RE.test(manifest.id) || manifest.id !== id || manifest.version !== version) {
    throw new Error(`UI extension metadata mismatch: expected ${id}@${version}`);
  }
  checkVersion(manifest.version);
  if (manifest.kind !== "ui" || !UI_SLOTS.has(manifest.slot)) {
    throw new Error("Invalid UI extension kind or slot");
  }
  if (manifest.slots !== undefined) {
    if (
      !Array.isArray(manifest.slots) ||
      manifest.slots.length === 0 ||
      !manifest.slots.every((s) => typeof s === "string" && UI_SLOTS.has(s)) ||
      new Set(manifest.slots).size !== manifest.slots.length ||
      !manifest.slots.includes(manifest.slot)
    ) {
      throw new Error("Invalid UI extension slots");
    }
  }
  const { min, max } = manifest.hostApi ?? {};
  if (![min, max, api].every(Number.isSafeInteger) || min < 1 || min > max || api < min || api > max) {
    throw new Error("Incompatible UI extension hostApi: " + api);
  }
  const expectedPrefix = `${UI_EXTENSIONS_ASSET_PREFIX}/${id}/${version}/`;
  if (typeof manifest.entry !== "string" || !manifest.entry.startsWith(expectedPrefix) || !/\.(?:m?js)$/.test(manifest.entry) || manifest.entry.includes("..")) {
    throw new Error("UI extension entry must stay within its versioned asset directory");
  }
  if (manifest.styles !== undefined) {
    if (!Array.isArray(manifest.styles) || !manifest.styles.every((s) => typeof s === "string" && s.startsWith(expectedPrefix) && s.endsWith(".css") && !s.includes(".."))) {
      throw new Error("UI extension style must stay within its versioned asset directory");
    }
  }
  return manifest;
}

export function verifyExtension(dir, id, version, api = WEB_HOST_API) {
  const manifest = checkExtensionManifest(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), id, version, api);
  const release = JSON.parse(readFileSync(join(dir, extensionReleaseFile), "utf8"));
  const actual = extensionHashes(dir);
  for (const path of new Set([...Object.keys(release.files ?? {}), ...Object.keys(actual)])) {
    if (actual[path] !== release.files?.[path]) throw new Error("UI extension SHA-256 conflict: " + path);
  }
  const meta = {
    id: release.id,
    version: release.version,
    hostApi: release.hostApi,
    slot: release.slot,
    gitHead: release.gitHead,
    files: actual,
  };
  const digest = `${version}-${sha256(JSON.stringify(meta))}`;
  if (release.id !== id || release.version !== version || release.buildDigest !== digest) {
    throw new Error("UI extension build digest mismatch");
  }
  return { manifest, release };
}

function ensureSiteExtensionLink(site) {
  const current = join(site, "current");
  if (!existsSync(current)) return;
  const target = realpathSync(current);
  const link = join(target, "extensions");
  try {
    lstatSync(link);
  } catch {
    symlinkSync(join("..", "..", "extensions"), link, "dir");
  }
}

function writeCatalogAtomic(site, catalog) {
  const dir = join(site, "extensions");
  mkdirSync(dir, { recursive: true });
  const temp = mkdtempSync(join(dir, ".catalog-"));
  try {
    const file = join(temp, "catalog.json");
    writeFileSync(file, JSON.stringify(catalog, null, 2) + "\n");
    renameSync(file, join(dir, "catalog.json"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  ensureSiteExtensionLink(site);
}

function readCatalog(site, api = WEB_HOST_API) {
  const file = join(site, extensionCatalogFile);
  if (!existsSync(file)) return { hostApi: api, extensions: [] };
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return {
    hostApi: typeof parsed.hostApi === "number" ? parsed.hostApi : api,
    extensions: Array.isArray(parsed.extensions) ? parsed.extensions : [],
  };
}

export function stageExtension(source, site, id, version, api = WEB_HOST_API) {
  const verified = verifyExtension(source, id, version, api);
  const dest = join(site, "assets", "extensions", id, version);
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) {
    const installed = verifyExtension(dest, id, version, api);
    if (installed.release.buildDigest !== verified.release.buildDigest) {
      throw new Error(`UI extension ${id}@${version} already exists with different content`);
    }
    return installed;
  }
  const temp = mkdtempSync(join(dirname(dest), `.ext-stage-${id}-`));
  try {
    for (const path of [...Object.keys(verified.release.files), extensionReleaseFile]) {
      const to = join(temp, path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(source, path), to);
    }
    const checked = verifyExtension(temp, id, version, api);
    renameSync(temp, dest);
    return checked;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function catalogEntriesFromManifest(manifest, requestedSlot) {
  const declaredSlots = Array.isArray(manifest.slots) && manifest.slots.length > 0
    ? manifest.slots
    : [manifest.slot];
  const targetSlots = requestedSlot ? [requestedSlot] : declaredSlots;
  for (const slot of targetSlots) {
    if (!declaredSlots.includes(slot)) {
      throw new Error(`UI extension ${manifest.id}@${manifest.version} does not provide slot ${slot}`);
    }
  }
  const { slots: _ignored, ...base } = manifest;
  return targetSlots.map((slot) => ({ ...base, slot }));
}

export function activateExtension(site, id, version, api = WEB_HOST_API, options = {}) {
  const installedDir = join(site, "assets", "extensions", id, version);
  if (!existsSync(installedDir)) {
    throw new Error(`UI extension has not been staged: ${id}@${version}`);
  }
  const checked = verifyExtension(installedDir, id, version, api);
  const slot = options.slot;
  const entries = catalogEntriesFromManifest(checked.manifest, slot);
  const current = readCatalog(site, api);
  const next = current.extensions.filter((entry) =>
    entry?.id !== id || (slot !== undefined && entry?.slot !== slot),
  );
  next.push(...entries);
  writeCatalogAtomic(site, { hostApi: api, extensions: next });
  return { ...checked, slots: entries.map((entry) => entry.slot) };
}

export function disableExtension(site, id, api = WEB_HOST_API, options = {}) {
  const slot = options.slot;
  const current = readCatalog(site, api);
  const next = current.extensions.filter((entry) =>
    entry?.id !== id || (slot !== undefined && entry?.slot !== slot),
  );
  writeCatalogAtomic(site, { hostApi: api, extensions: next });
  return { id, ...(slot ? { slot } : {}), activeCount: next.length };
}

if (import.meta.main) {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: "string" },
      source: { type: "string" },
      id: { type: "string" },
      version: { type: "string" },
      slot: { type: "string" },
      target: { type: "string" },
      "host-api": { type: "string" },
    },
  });
  const { root, source, id, version, slot, target } = values;
  const api = Number(values["host-api"] ?? WEB_HOST_API);
  if (command?.startsWith("extension-")) {
    let result;
    switch (command) {
      case "extension-verify":
        checkVersion(version);
        result = verifyExtension(resolve(source ?? join(root, id, version)), id, version, api);
        console.log(JSON.stringify({ command, id, version, buildDigest: result.release.buildDigest, entry: result.manifest.entry }));
        break;
      case "extension-stage":
        checkVersion(version);
        result = stageExtension(resolve(source ?? join(root, id, version)), resolve(target), id, version, api);
        console.log(JSON.stringify({ command, id, version, buildDigest: result.release.buildDigest, entry: result.manifest.entry }));
        break;
      case "extension-activate":
      case "extension-rollback":
        checkVersion(version);
        result = activateExtension(resolve(root), id, version, api, slot ? { slot } : {});
        console.log(JSON.stringify({ command, id, version, slots: result.slots, buildDigest: result.release.buildDigest, entry: result.manifest.entry }));
        break;
      case "extension-disable":
        result = disableExtension(resolve(root), id, api, slot ? { slot } : {});
        console.log(JSON.stringify({ command, ...result }));
        break;
      default:
        throw new Error("Expected extension-verify, extension-stage, extension-activate, extension-rollback or extension-disable");
    }
  } else {
    checkVersion(version);
    let checked;
    switch (command) {
      case "verify": checked = verifyWeb(resolve(root, version), version, api); break;
      case "stage": checked = stage(resolve(root, version), resolve(target), version, api); break;
      case "activate":
      case "rollback": checked = switchWeb(resolve(root), version, api); break;
      default: throw new Error("Expected verify, stage, activate or rollback");
    }
    console.log(JSON.stringify(report(command, checked)));
  }
}
