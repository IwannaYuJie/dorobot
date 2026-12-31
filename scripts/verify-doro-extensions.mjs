import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { verifyExtension, verifyWeb } from "./doro-web-release.mjs";
import { EXTENSION_HOST_API } from "../shared/plugin-api/manifest.ts";
import { createExtensionCatalog, probeEntry } from "../server/host/extensions/catalog.ts";

export const providerExecutors = ["compat", "acp", "claude", "pi", "muse-code"];
export const providerSets = { full: providerExecutors, priority: ["compat"], none: [] };
export const nativeExecutors = ["codex"];
export const initialExecutors = [
  "quick-phrases", "qq", "mail", "webhook", ...nativeExecutors, "sticker-search", "browser-session", "view-transport", "recall", ...providerExecutors,
];
export const initialUi = ["chat-head", "navigation", "activity", "reading-look", "chat-body"];
const json = file => JSON.parse(readFileSync(file, "utf8"));
export const fileHash = file => createHash("sha256").update(readFileSync(file)).digest("hex");

function checkFile(path, expected) {
  if (fileHash(path) !== expected) throw new Error("SHA-256 mismatch: " + path);
}

function verifyExecutors(root, release, ids) {
  if (release.hostApi !== EXTENSION_HOST_API || !/^\d+\.\d+\.\d+$/.test(release.host)) throw new Error("Unexpected host");
  for (const id of ids) {
    const item = release.executors[id];
    if (!item || !/^\d+\.\d+\.\d+$/.test(item.version)) throw new Error("Missing release version for " + id);
    const dir = join(root, id, item.version);
    const path = join(dir, "manifest.json");
    checkFile(path, item.files["manifest.json"]);
    const manifest = json(path);
    if (manifest.kind !== "executor" || manifest.id !== id || manifest.version !== item.version
      || manifest.entry !== "index.mjs" || !(manifest.hostApi.min <= release.hostApi && release.hostApi <= manifest.hostApi.max)) {
      throw new Error("Incompatible executor: " + id);
    }
    checkFile(join(dir, manifest.entry), item.files[manifest.entry]);
  }
}

function verifyFiles(root, executors, ids) {
  for (const id of ids) {
    const item = executors[id];
    const dir = join(root, id, item.version);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(file => file.isFile());
    if (files.length !== Object.keys(item.files).length) throw new Error("File inventory mismatch: " + id);
    for (const file of files) {
      const path = join(file.parentPath, file.name);
      const name = relative(dir, path).split(sep).join("/");
      if (name !== "manifest.json" && name !== "index.mjs") checkFile(path, item.files[name]);
    }
  }
}

export function verifyNative(root, release) {
  const read = id => readFileSync(join(root, id, release.executors[id].version, "index.mjs"), "utf8").replace(/\\\r?\n/g, "");
  const codex = read("codex");
  if (!codex.includes("runCodexHttpText")) throw new Error("Missing runCodexHttpText in Codex");
}

export function verifyInitial(root, hostRoot) {
  const release = json(join(root, "initial.json"));
  verifyExecutors(root, release, initialExecutors);
  verifyNative(root, release);
  if (hostRoot) {
    const server = join(hostRoot, "dist-server");
    const web = resolve(root, "..", "dist");
    const { version, gitHead } = json(join(hostRoot, "package.json"));
    if (gitHead && gitHead !== release.gitHead) throw new Error("Package revision mismatch");
    if (version !== release.host || json(join(server, "package.json")).version !== version) throw new Error("Host version mismatch");
    checkFile(join(server, "index.js"), release.server);
    checkFile(join(root, "prepare.mjs"), release.prepare);
    const { manifest } = verifyWeb(web, version);
    if (manifest.webBuild !== release.webBuild || manifest.gitHead !== release.gitHead) throw new Error("Web build mismatch");
    const catalog = join(web, "extensions/catalog.json");
    checkFile(catalog, release.catalog);
    const entries = json(catalog).extensions;
    for (const id of initialUi) {
      const slots = entries.filter(row => row.id === id && row.version === release.ui[id]).map(row => row.slot);
      if (!slots.length || (id === "chat-body" && !(slots.includes("message") && slots.includes("composer")))) {
        throw new Error("Missing Web extension: " + id);
      }
    }
  }
  return release;
}

async function prepareSet(root, { executors }, target, selected) {
  const catalog = createExtensionCatalog(target, probeEntry);
  const active = join(target, "active.json");
  if (existsSync(active)) return catalog.active();
  const executor = {};
  for (const id of selected) {
    if (!Object.hasOwn(executors, id)) throw new Error("Unknown release package: " + id);
    const { version } = executors[id];
    const key = { kind: "executor", id, version };
    catalog.stage(join(root, id, version), key);
    await catalog.check(key);
    executor[id] = version;
  }
  mkdirSync(target, { recursive: true });
  const temp = mkdtempSync(join(target, ".prepare-"));
  try {
    const file = join(temp, "active.json");
    writeFileSync(file, JSON.stringify({ ui: {}, executor }, null, 2) + "\n");
    renameSync(file, active);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return catalog.active();
}

export async function verifyProviders(root) {
  const release = json(join(root, "providers.json"));
  verifyExecutors(root, release, providerExecutors);
  verifyFiles(root, release.executors, providerExecutors);
  const temp = mkdtempSync(join(tmpdir(), "provider-sets-"));
  const sets = {};
  try {
    for (const [name, ids] of Object.entries(providerSets)) {
      const active = await prepareSet(root, release, join(temp, name), ids);
      if (Object.keys(active.executor).length !== ids.length ||
          ids.some(id => active.executor[id] !== release.executors[id].version)) throw new Error("Unexpected selection: " + name);
      sets[name] = active.executor;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { ...release, sets };
}

export async function verifyCombined(root, hostRoot) {
  return verifyPackages(root, hostRoot, verifyInitial(root, hostRoot));
}

export async function verifyAll(root, hostRoot) {
  const all = json(join(root, "all.json"));
  for (const set of ["initial", "providers"]) checkFile(join(root, set + ".json"), all[set]);
  const initial = verifyInitial(root);
  if (initial.host !== all.host || initial.gitHead !== all.gitHead || initial.hostApi !== all.hostApi ||
      json(join(hostRoot, "package.json")).version !== all.host) throw new Error("Host release mismatch");
  const slots = [];
  for (const id of initialUi) {
    const item = all.ui[id];
    if (!item) throw new Error("Missing UI package: " + id);
    const { manifest, release } = verifyExtension(join(root, id, item.version), id, item.version);
    if (release.buildDigest !== item.buildDigest || release.gitHead !== all.gitHead) throw new Error("UI mismatch: " + id);
    for (const slot of manifest.slots ?? [manifest.slot]) slots.push({ id, version: item.version, slot });
  }
  const verified = await verifyPackages(root, hostRoot, initial);
  return { ...verified, slots, ui: all.ui, initial: initial.executors };
}

async function verifyPackages(root, hostRoot, initial) {
  verifyFiles(root, initial.executors, initialExecutors);
  verifyNative(root, initial);
  const providers = await verifyProviders(root);
  if (providers.host !== initial.host || providers.gitHead !== initial.gitHead) throw new Error("Provider release mismatch");
  if (Object.keys(initial.executors).length !== initialExecutors.length ||
      Object.keys(providers.executors).length !== providerExecutors.length) throw new Error("Unexpected release inventory");

  const mapped = (id, count) => {
    const rows = json(join(root, id, providers.executors[id].version, "providers.json"));
    const source = json(join(hostRoot, "extensions", id, "providers.json"));
    const keys = list => list.map(({ driverKind, adapter, factory }) => [driverKind, adapter, factory]);
    if (rows.length !== count || JSON.stringify(keys(rows)) !== JSON.stringify(keys(source))) {
      throw new Error("Unexpected driver mapping: " + id);
    }
    return rows.map(row => row.driverKind);
  };
  const drivers = {
    compat: mapped("compat", 9), acp: mapped("acp", 17),
    claude: ["claudeAgent"], pi: ["piAgent"], "muse-code": ["museCode"], codex: ["codex"],
  };
  for (const id of ["claude", "pi", "muse-code"]) {
    const entry = readFileSync(join(root, id, providers.executors[id].version, "index.mjs"), "utf8");
    if (!entry.includes('serveProprietary("' + drivers[id][0] + '"')) throw new Error("Unexpected driver entry: " + id);
  }
  const { DRIVER_CATALOG } = await import(pathToFileURL(join(hostRoot, "server/drivers/catalog.ts")).href);
  const kinds = Object.values(drivers).flat();
  if (new Set(kinds).size !== 30 || kinds.sort().join(",") !== DRIVER_CATALOG.map(row => row.driverKind).sort().join(",")) {
    throw new Error("Driver ownership differs from the host catalog");
  }
  const temp = mkdtempSync(join(tmpdir(), "combined-set-"));
  try {
    const executors = { ...initial.executors, ...providers.executors };
    await prepareSet(root, { executors }, temp, initialExecutors);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { host: initial.host, gitHead: initial.gitHead, webBuild: initial.webBuild, drivers, sets: providers.sets };
}

export async function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(["set", "root", "host-root", "install", "select"].map(k => [k, { type: "string" }])),
  });
  const set = values.set ?? "providers";
  if (set === "all") {
    if (!values.root || values.install || values.select !== undefined) throw new Error("Expected --set all --root <dir>");
    console.log(JSON.stringify(await verifyAll(resolve(values.root), resolve(values["host-root"] ?? join(import.meta.dirname, "..")))));
    return;
  }
  if (set === "combined") {
    if (!values.root || !values["host-root"] || values.install || values.select !== undefined) {
      throw new Error("Expected --set combined --root <dir> --host-root <source>");
    }
    console.log(JSON.stringify(await verifyCombined(resolve(values.root), resolve(values["host-root"]))));
    return;
  }
  if (set !== "providers" && (set !== "initial" || !values.root)) throw new Error("Expected --set initial|providers|combined|all --root <dir>");
  const root = resolve(values.root ?? join(process.env.LAB ?? ".", "artifacts/extensions"));
  const release = set === "providers" ? await verifyProviders(root) : verifyInitial(root, values["host-root"]);
  const selected = values.select?.split(",").filter(Boolean) ?? (set === "providers" ? providerExecutors : initialExecutors);
  const active = values.install ? await prepareSet(root, release, resolve(values.install), selected) : undefined;
  console.log(JSON.stringify({ sets: release.sets, host: release.host, gitHead: release.gitHead, webBuild: release.webBuild, executors: release.executors, active }));
}

if (import.meta.main) await main();
