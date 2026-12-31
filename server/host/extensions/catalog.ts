import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { EXTENSION_HOST_API, type ExtensionKind, type ExtensionManifest, type ExtensionVersion } from "../../../shared/plugin-api/manifest.ts";
import { extensionSelection } from "./selection.ts";

export interface InstalledExtension {
  manifest: ExtensionManifest;
  entry: string;
}

export async function probeEntry({ entry }: InstalledExtension) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module", "--eval",
    "const { check } = await import(process.argv[1]); if (await check() !== true) process.exit(1); process.stdout.write('checked');",
    pathToFileURL(entry).href,
  ], { env: {}, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  if (!stdout.endsWith("checked")) throw new Error("Extension check did not complete");
}

type Probe = (candidate: InstalledExtension) => Promise<void>;
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function identity(kind: ExtensionKind, id: string) {
  if ((kind !== "ui" && kind !== "executor") || !id || !/^[a-zA-Z0-9][\w.-]*$/.test(id)) {
    throw new Error("Invalid extension kind or id");
  }
}

function digest(dir: string) {
  const hash = createHash("sha256");
  const names = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(item => !item.isDirectory())
    .map(item => {
      if (!item.isFile()) throw new Error("Expected regular extension files");
      return relative(dir, join(item.parentPath, item.name));
    }).sort();
  for (const name of names) {
    const bytes = readFileSync(join(dir, name));
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

export function createExtensionCatalog(root: string, probe: Probe, api = EXTENSION_HOST_API) {
  const selection = extensionSelection(root);

  function path({ kind, id, version }: ExtensionVersion, archive = false) {
    identity(kind, id);
    if (!releaseVersion.test(version)) throw new Error("Expected major.minor.patch");
    return join(root, archive ? "archive" : "versions", kind, id, version);
  }

  function inspect(dir: string, key: ExtensionVersion): InstalledExtension {
    const manifest: ExtensionManifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    if (manifest.id !== key.id || manifest.kind !== key.kind || manifest.version !== key.version) {
      throw new Error("Extension manifest does not match the requested version");
    }
    const { min, max } = manifest.hostApi;
    if (![min, max, api].every(Number.isSafeInteger) || api < min || api > max) throw new Error("Incompatible hostApi");
    const name = manifest.entry;
    if (!name || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..")
      || name.split("/")[0] === (key.kind === "ui" ? "executor" : "ui")) {
      throw new Error("Expected an entry within its own extension directory");
    }
    const entry = join(dir, name);
    if (!statSync(entry).isFile()) throw new Error("Missing extension entry");
    return { manifest, entry };
  }

  function stage(source: string, key: ExtensionVersion) {
    const dest = path(key);
    const archive = path(key, true);
    if (existsSync(dest) || existsSync(archive)) {
      const existing = existsSync(dest) ? dest : archive;
      if (digest(existing) !== digest(source)) throw new Error("This version already has different content");
      return existing === dest ? inspect(dest, key) : restore(key);
    }
    mkdirSync(dirname(dest), { recursive: true });
    const temp = mkdtempSync(join(dirname(dest), ".stage-"));
    try {
      cpSync(source, temp, { recursive: true });
      const { manifest } = inspect(temp, key);
      renameSync(temp, dest);
      return { manifest, entry: join(dest, manifest.entry) };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  function versions() {
    const rows: (ExtensionVersion & { archived: boolean })[] = [];
    const directories = (dir: string) => existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name).sort()
      : [];
    for (const archived of [false, true]) {
      for (const kind of ["executor", "ui"] as const) {
        const base = join(root, archived ? "archive" : "versions", kind);
        for (const id of directories(base)) {
          for (const version of directories(join(base, id))) {
            if (releaseVersion.test(version)) rows.push({ kind, id, version, archived });
          }
        }
      }
    }
    return rows;
  }

  function inventory() {
    const active = selection.read();
    return versions().map(row => ({
      ...row, selected: !row.archived && active[row.kind][row.id] === row.version,
    }));
  }

  function installed(key: ExtensionVersion) {
    return inspect(path(key), key);
  }

  async function check(key: ExtensionVersion) {
    const candidate = installed(key);
    await probe(candidate);
    if (!existsSync(candidate.entry)) throw new Error("Extension was removed during check");
    return candidate;
  }

  async function activate(key: ExtensionVersion) {
    const candidate = await check(key);
    selection.select(key.kind, key.id, key.version);
    return candidate;
  }

  function disable(kind: ExtensionKind, id: string) {
    identity(kind, id);
    selection.select(kind, id);
  }

  function uninstall(key: ExtensionVersion) {
    const dir = path(key);
    const archive = path(key, true);
    if (!existsSync(dir)) throw new Error("Extension version is not installed");
    mkdirSync(dirname(archive), { recursive: true });
    const active = selection.current(key.kind, key.id) === key.version;
    if (active) disable(key.kind, key.id);
    try {
      renameSync(dir, archive);
    } catch (error) {
      if (active) selection.select(key.kind, key.id, key.version);
      throw error;
    }
  }

  function restore(key: ExtensionVersion) {
    const dir = path(key);
    const archive = path(key, true);
    inspect(archive, key);
    mkdirSync(dirname(dir), { recursive: true });
    renameSync(archive, dir);
    return installed(key);
  }

  return { stage, versions, inventory, installed, check, activate, rollback: activate, disable, uninstall, restore,
    current: selection.current, active: selection.read };
}
