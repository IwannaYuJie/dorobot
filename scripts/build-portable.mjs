// macOS release host with bsdtar, zip, lipo and codesign. Run after build and build:server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { create as tar } from "tar";
import { packedPackage, stageDuckdb } from "./prepare-duckdb.mjs";
import "./build-npm-package.mjs";

const root = resolve(import.meta.dirname, "..");
const output = resolve(process.argv[2] || join(root, "release/portable"));
const cache = join(root, "node_modules/.cache/dorobot-portable");
const nodeVersion = "24.24.0";
const targets = {
  "win32-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
  "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
  "linux-arm64": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  "linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
};
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const manifest = dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const installed = name => realpathSync(join(root, "node_modules", name));
const sibling = (dir, name) => realpathSync(join(dir, manifest(dir).name.startsWith("@") ? "../.." : "..", name));

async function stageEmbeddings(app, target, platform, arch) {
  // onnxruntime-node 1.30 ships no Intel macOS binding.
  if (target === "darwin-x64") return;
  const hf = installed("@huggingface/transformers");
  const ort = sibling(hf, "onnxruntime-node");
  const sharp = installed("sharp");
  const binary = join(ort, "bin/napi-v6", platform, arch);
  if (!existsSync(join(binary, "onnxruntime_binding.node"))) throw Error("Missing ONNX binding for " + target);
  const copy = (src, include = () => true) => cpSync(src, join(app, "node_modules", manifest(src).name), {
    recursive: true, dereference: true, filter: path => basename(path) !== "node_modules" && include(path),
  });
  copy(hf, path => path === hf || /^(LICENSE|NOTICE|README|package\.json|dist($|\/transformers\.node\.mjs$))/.test(path.slice(hf.length + 1)));
  copy(ort, path => !path.startsWith(ort + "/bin") || path.startsWith(binary) || binary.startsWith(path));
  copy(sibling(ort, "onnxruntime-common"));
  copy(sharp);
  for (const name of Object.keys(manifest(sharp).dependencies)) copy(sibling(sharp, name));
  for (const name of ["sharp-" + target, ...platform === "win32" ? [] : ["sharp-libvips-" + target]]) {
    const version = manifest(sharp).optionalDependencies["@img/" + name];
    const local = join(sharp, "../@img", name);
    copy(existsSync(local) ? realpathSync(local) : await packedPackage(name, version, cache, "@img"));
  }
}

function addRuntime(tmp, app, target, win) {
  const stem = `node-v${nodeVersion}-${target.replace("win32-", "win-")}`;
  const name = stem + (win ? ".zip" : ".tar.gz");
  const file = join(cache, name);
  if (!existsSync(file) || sha(file) !== targets[target]) {
    execFileSync("curl", ["-fsSL", "--retry", "2", `https://nodejs.org/dist/v${nodeVersion}/${name}`, "-o", file]);
  }
  if (sha(file) !== targets[target]) throw Error("Runtime checksum mismatch for " + name);
  const bin = win ? "node.exe" : "bin/node";
  execFileSync("tar", ["-xf", file, "-C", tmp, stem + "/" + bin, stem + "/LICENSE"]);
  copyFileSync(join(tmp, stem, bin), join(app, basename(bin)));
  copyFileSync(join(tmp, stem, "LICENSE"), join(app, "NODE-LICENSE"));
}

function launchers(dir, win) {
  if (win) {
    writeFileSync(join(dir, "DoroBot.cmd"), [
      "@echo off", "setlocal", 'set "PATH=%~dp0app;%PATH%"', 'set OMB_CLI_PREFIX="%~f0"',
      'if "%~1"=="" (', '  "%~dp0app\\node.exe" "%~dp0app\\cli.js" serve --no-open',
      '  if errorlevel 1 pause', ') else (', '  "%~dp0app\\node.exe" "%~dp0app\\cli.js" %*', ")", "",
    ].join("\r\n"));
    writeFileSync(join(dir, "Pair.cmd"), '@echo off\r\ncall "%~dp0DoroBot.cmd" pair\r\npause\r\n');
  } else {
    writeFileSync(join(dir, "dorobot"), `#!/bin/sh
set -eu
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export PATH="$dir/app:$PATH"
export OMB_CLI_PREFIX="\\"$dir/dorobot\\""
if [ "$#" -eq 0 ]; then set -- serve --no-open; fi
exec "$dir/app/node" "$dir/app/cli.js" "$@"
`, { mode: 0o755 });
    chmodSync(join(dir, "app/node"), 0o755);
  }
}

mkdirSync(output, { recursive: true });
mkdirSync(cache, { recursive: true });
const sums = [];
for (const target of Object.keys(targets)) {
  const [platform, arch] = target.split("-");
  const win = platform === "win32";
  const os = { win32: "windows", darwin: "macos", linux: "linux" }[platform];
  const file = `dorobot-${os}-${arch}` + (win ? ".zip" : ".tar.gz");
  const tmp = mkdtempSync(join(cache, "build-"));
  try {
    const dir = join(tmp, "DoroBot");
    const app = join(dir, "app");
    cpSync(join(root, "release/npm"), app, { recursive: true });
    await stageDuckdb({ root, stage: tmp, targets: [{ platform, arch }], cache });
    cpSync(join(tmp, target, "node_modules"), join(app, "node_modules"), { recursive: true });
    await stageEmbeddings(app, target, platform, arch);
    addRuntime(tmp, app, target, win);
    launchers(dir, win);
    const archive = join(output, file);
    if (win) {
      execFileSync("zip", ["-q", "-X", "-r", "-5", file, "DoroBot"], { cwd: tmp });
      copyFileSync(join(tmp, file), archive);
    } else {
      await tar({ cwd: tmp, file: archive, portable: true, gzip: { level: 5 } }, ["DoroBot"]);
    }
    sums.push(sha(archive) + "  " + file);
    console.log(sums.at(-1));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
writeFileSync(join(output, "SHA256SUMS.txt"), sums.join("\n") + "\n");
