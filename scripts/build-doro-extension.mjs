import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build as esbuild } from "esbuild";
import { buildExecutor } from "./build-doro-executor.mjs";
import { activateExtension, stageExtension, verifyWeb, webManifest, releaseFile } from "./doro-web-release.mjs";
import { EXTENSION_HOST_API } from "../shared/plugin-api/manifest.ts";
import { fileHash, initialExecutors, initialUi, nativeExecutors, providerExecutors } from "./verify-doro-extensions.mjs";
import {
  UI_EXTENSIONS_ASSET_PREFIX,
  UI_HOST_API,
  isUiSlotKind,
  validateUiExtensionManifest,
} from "../shared/plugin-api/ui.ts";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readGitHead(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "0".repeat(40);
  }
}

function hashDirectory(dir, exclude = new Set()) {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => !exclude.has(path))
    .sort();
  return Object.fromEntries(paths.map((path) => [path, sha256(readFileSync(join(dir, path)))]));
}

const FORBIDDEN_IMPORTS = /^(?:react(?:\/.*)?|react-dom(?:\/.*)?|@\/state\/store(?:\..*)?|node:.*)$/;

/**
 * Builds a single UI extension into `<out>/<id>/<version>/` with:
 * - `index.js`: standalone browser ESM bundle (no host React or store imports)
 * - copied CSS styles declared in `manifest.json`
 * - `manifest.json`: runtime catalog manifest pointing at immutable `/assets/extensions/<id>/<version>/...` URLs
 * - `release.json`: SHA-256 inventory used by `doro-web-release.mjs` to stage and verify immutability
 */
export async function buildUiExtension({ id, outDir, sourceDir, repoRoot }) {
  const root = resolve(repoRoot ?? resolve(import.meta.dirname, ".."));
  const src = resolve(sourceDir ?? join(root, "extensions", id));
  const manifestPath = join(src, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing extension manifest: ${manifestPath}`);
  }
  const rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  let declaredSlots;
  let primaryRawManifest = rawManifest;
  if (rawManifest && typeof rawManifest === "object" && !Array.isArray(rawManifest) && Object.hasOwn(rawManifest, "slots")) {
    const candidateSlots = rawManifest.slots;
    if (
      !Array.isArray(candidateSlots) ||
      candidateSlots.length === 0 ||
      !candidateSlots.every((item) => isUiSlotKind(item)) ||
      new Set(candidateSlots).size !== candidateSlots.length
    ) {
      throw new Error(`Invalid extension manifest for ${id}: invalid slots`);
    }
    if (!candidateSlots.includes(rawManifest.slot)) {
      throw new Error(`Invalid extension manifest for ${id}: slots must include primary slot`);
    }
    declaredSlots = [...candidateSlots];
    const { slots: _ignored, ...rest } = rawManifest;
    primaryRawManifest = rest;
  }
  const checked = validateUiExtensionManifest(primaryRawManifest, {
    allowRelativePaths: true,
    hostApi: UI_HOST_API,
    checkHostApi: true,
  });
  if (!checked.ok || !checked.manifest) {
    throw new Error(`Invalid extension manifest for ${id}: ${checked.error}`);
  }
  if (checked.manifest.id !== id) {
    throw new Error(`Extension id mismatch: expected ${id}, got ${checked.manifest.id}`);
  }
  if (declaredSlots) {
    for (const extraSlot of declaredSlots) {
      const slotChecked = validateUiExtensionManifest({ ...primaryRawManifest, slot: extraSlot }, {
        allowRelativePaths: true,
        hostApi: UI_HOST_API,
        checkHostApi: true,
      });
      if (!slotChecked.ok) {
        throw new Error(`Invalid extension manifest for ${id} (${extraSlot}): ${slotChecked.error}`);
      }
    }
  }

  const { version, hostApi, slot, entry, styles = [], when } = checked.manifest;
  const entrySource = resolve(src, entry);
  const styleOnlyPackage = !existsSync(entrySource) && styles.length > 0 && entry === "index.js";
  if (!entrySource.startsWith(src + sep) || (!existsSync(entrySource) && !styleOnlyPackage)) {
    throw new Error(`Missing extension entry file: ${entry}`);
  }

  const outBase = resolve(outDir);
  const versionDir = join(outBase, id, version);
  mkdirSync(dirname(versionDir), { recursive: true });
  const temp = mkdtempSync(join(dirname(versionDir), `.ext-${id}-`));

  try {
    const builtStyles = [];
    for (const styleRel of styles) {
      const styleSource = resolve(src, styleRel);
      if (!styleSource.startsWith(src + sep) || !existsSync(styleSource)) {
        throw new Error(`Missing extension stylesheet: ${styleRel}`);
      }
      const normalized = styleRel.replace(/^\.\//, "").split(sep).join("/");
      const dest = join(temp, normalized);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(styleSource, dest);
      builtStyles.push(`${UI_EXTENSIONS_ASSET_PREFIX}/${id}/${version}/${normalized}`);
    }

    if (styleOnlyPackage) {
      writeFileSync(
        join(temp, "index.js"),
        `export const themePackage = ${JSON.stringify({ id, version, slot, styles: builtStyles })};\n` +
          `export function mount() {\n  return () => {};\n}\n`,
      );
    } else {
      await esbuild({
        entryPoints: [entrySource],
        outfile: join(temp, "index.js"),
        bundle: true,
        format: "esm",
        platform: "browser",
        target: "es2022",
        logLevel: "silent",
        plugins: [
          {
            name: "forbid-host-internals",
            setup(build) {
              build.onResolve({ filter: FORBIDDEN_IMPORTS }, (args) => ({
                errors: [{ text: `UI extension cannot import ${args.path}` }],
              }));
            },
          },
        ],
      });
    }

    const runtimeBaseManifest = {
      id,
      version,
      hostApi,
      kind: "ui",
      slot,
      entry: `${UI_EXTENSIONS_ASSET_PREFIX}/${id}/${version}/index.js`,
      ...(builtStyles.length > 0 ? { styles: builtStyles } : {}),
      ...(when ? { when } : {}),
    };
    const runtimeSlots = declaredSlots ?? [slot];
    for (const runtimeSlot of runtimeSlots) {
      const runtimeChecked = validateUiExtensionManifest({ ...runtimeBaseManifest, slot: runtimeSlot }, {
        allowRelativePaths: false,
        hostApi: UI_HOST_API,
        checkHostApi: true,
      });
      if (!runtimeChecked.ok) {
        throw new Error(`Generated runtime manifest invalid: ${runtimeChecked.error}`);
      }
    }
    const runtimeManifest = {
      ...runtimeBaseManifest,
      ...(declaredSlots ? { slots: declaredSlots } : {}),
    };
    writeFileSync(join(temp, "manifest.json"), JSON.stringify(runtimeManifest, null, 2) + "\n");

    const files = hashDirectory(temp, new Set(["release.json"]));
    const gitHead = readGitHead(root);
    const meta = { id, version, hostApi, slot, gitHead, files };
    const release = { ...meta, buildDigest: `${version}-${sha256(JSON.stringify(meta))}` };
    writeFileSync(join(temp, "release.json"), JSON.stringify(release, null, 2) + "\n");

    if (existsSync(versionDir) && readdirSync(versionDir).length > 0) {
      const existing = JSON.parse(readFileSync(join(versionDir, "release.json"), "utf8"));
      if (existing.buildDigest !== release.buildDigest) {
        throw new Error(`Extension ${id}@${version} already exists with different content`);
      }
    } else {
      rmSync(versionDir, { recursive: true, force: true });
      renameSync(temp, versionDir);
    }

    return {
      command: "build-extension",
      id,
      version,
      slot,
      ...(declaredSlots ? { slots: declaredSlots } : {}),
      outDir: versionDir,
      entry: runtimeManifest.entry,
      styles: builtStyles,
      buildDigest: release.buildDigest,
      files: Object.keys(files).length,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function providerHost(id) {
  const server = resolve(import.meta.dirname, "../server");
  const native = nativeExecutors.includes(id);
  const bridge = native ? resolve(server, "../extensions", id, "index.ts") : join(server, "host/extensions/proprietary-provider.ts");
  const bindings = new Map(Object.entries({
    "procs.ts": "procs", "engine-homes/engine-homes.ts": "homes", "contracts.ts": "contracts",
    "model-manifest/manifest.ts": "manifest", "drivers/native.ts": "native",
    ...(id === "codex" ? {
      "config.ts": "config", "proxy-paths.ts": "proxies", "bot-box/box.ts": "box",
      "key-rejections.ts": "keys", "startup-model-catalog.ts": "startup",
      "engine-versions.ts": "versions",
    } : {}),
  }));
  return {
    name: "provider-host",
    setup(build) {
      build.onResolve({ filter: /\.ts$/, namespace: "file" }, args => {
        if (args.kind !== "import-statement" || args.importer === bridge) return;
        const path = relative(server, resolve(args.resolveDir, args.path)).split(sep).join("/");
        if (bindings.has(path)) return { path, namespace: "host" };
      });
      build.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => {
        const standalone = !native || (id === "codex" && path === "config.ts");
        const fallback = standalone ? `require(${JSON.stringify("./" + path)})` : "{}";
        return {
          resolveDir: server,
          contents: `module.exports = require(${JSON.stringify(bridge)}).hostModules?.${bindings.get(path)} ?? ${fallback};`,
        };
      });
    },
  };
}

async function buildProvider(id, out) {
  if (id === "acp") return buildAcp(out);
  const src = resolve(import.meta.dirname, "../extensions", id);
  const manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  const dir = resolve(out, manifest.id, manifest.version);
  await esbuild({
    entryPoints: [join(src, "index.ts")], outfile: join(dir, manifest.entry),
    bundle: true, platform: "node", target: "node24", format: "esm",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    plugins: id === "compat" ? [] : [providerHost(id)],
  });
  copyFileSync(join(src, "manifest.json"), join(dir, "manifest.json"));
  if (id === "compat") copyFileSync(join(src, "providers.json"), join(dir, "providers.json"));
  return dir;
}

async function buildAcp(out) {
  const src = resolve(import.meta.dirname, "../extensions/acp");
  const manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  const rows = JSON.parse(readFileSync(join(src, "providers.json"), "utf8"));
  const dir = resolve(out, manifest.id, manifest.version);
  const drivers = resolve(src, "../../server/drivers/acp");
  const entry = join(src, "index.ts");
  const entryPoints = { index: entry };
  for (const row of rows) {
    const file = join(drivers, row.adapter + ".ts");
    entryPoints["adapters/" + row.adapter] = file;
    row.install = (await import(pathToFileURL(file).href))[row.factory].install;
  }
  await esbuild({
    entryPoints, outdir: dir, outExtension: { ".js": ".mjs" }, splitting: true,
    bundle: true, platform: "node", target: "node24", format: "esm",
    banner: { js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' },
    plugins: [{
      name: "acp-host",
      setup(build) {
        const shared = new Set(["./core.ts", "../../procs.ts", "../../model-manifest/manifest.ts",
          "../../attachments.ts", "../../config.ts", "../../engine-install.ts", "../../brand.ts"]);
        build.onResolve({ filter: /\.ts$/ }, args =>
          args.resolveDir === drivers && shared.has(args.path) ? { path: entry } : undefined);
      },
    }],
  });
  copyFileSync(join(src, "manifest.json"), join(dir, "manifest.json"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify(rows, null, 2) + "\n");
  return dir;
}

async function buildSet(set, out, hostRoot) {
  const root = resolve(import.meta.dirname, "..");
  const host = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const gitHead = readGitHead(root);
  if (set === "all") {
    await buildSet("initial", out);
    await buildSet("providers", out);
    const ui = {};
    for (const id of initialUi) {
      const { version, buildDigest } = await buildUiExtension({ id, outDir: out });
      ui[id] = { version, buildDigest };
    }
    const release = { host, gitHead, hostApi: EXTENSION_HOST_API, ui,
      initial: fileHash(join(out, "initial.json")), providers: fileHash(join(out, "providers.json")) };
    writeFileSync(join(out, "all.json"), JSON.stringify(release, null, 2) + "\n");
    return release;
  }
  const executors = {};
  for (const id of set === "providers" ? providerExecutors : initialExecutors) {
    const dir = providerExecutors.includes(id) || nativeExecutors.includes(id) ? await buildProvider(id, out) : await buildExecutor(id, out);
    const { version } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    executors[id] = { version, files: hashDirectory(dir) };
  }
  const release = { host, gitHead, hostApi: EXTENSION_HOST_API, executors };
  if (set === "initial" && hostRoot) {
    const web = resolve(out, "..", "dist");
    const ui = {};
    const temp = mkdtempSync(join(out, ".ui-"));
    try {
      for (const id of initialUi) {
        const built = await buildUiExtension({ id, outDir: temp });
        stageExtension(built.outDir, web, id, built.version);
        activateExtension(web, id, built.version);
        ui[id] = built.version;
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const manifest = webManifest(web, host, gitHead);
    writeFileSync(join(web, releaseFile), JSON.stringify(manifest, null, 2) + "\n");
    verifyWeb(web, host);
    const prepare = join(out, "prepare.mjs");
    await esbuild({
      stdin: { resolveDir: import.meta.dirname, contents: 'import { main } from "./verify-doro-extensions.mjs"; await main();' },
      define: { "import.meta.main": "false" }, outfile: prepare,
      bundle: true, platform: "node", format: "esm", target: "node24",
    });
    Object.assign(release, {
      ui, webBuild: manifest.webBuild, catalog: fileHash(join(web, "extensions/catalog.json")),
      server: fileHash(join(hostRoot, "dist-server/index.js")), prepare: fileHash(prepare),
    });
  }
  writeFileSync(join(out, set + ".json"), JSON.stringify(release, null, 2) + "\n");
  return release;
}

if (import.meta.main) {
  const { positionals: [id], values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(["out", "source", "set", "host-root"].map(k => [k, { type: "string" }])),
  });
  if (!values.out || (values.set ? !["initial", "providers", "all"].includes(values.set) || id : !id)) {
    throw new Error("Expected <id> or --set initial|providers|all, and --out <dir>");
  }
  const result = values.set
    ? await buildSet(values.set, resolve(values.out), values["host-root"])
    : !values.source && (nativeExecutors.includes(id) || providerExecutors.includes(id)) ? await buildProvider(id, values.out)
    : !values.source && initialExecutors.includes(id)
      ? await buildExecutor(id, values.out)
      : await buildUiExtension({ id, outDir: values.out, sourceDir: values.source });
  console.log(JSON.stringify(result));
}
