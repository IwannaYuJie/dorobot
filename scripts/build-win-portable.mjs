#!/usr/bin/env node
/**
 * Build the Windows x64 zero-install portable initial package:
 *   DoroBot-<version>-win-x64-portable.zip
 *
 * Layout inside the zip:
 *   DoroBot/
 *     一键启动.bat
 *     使用说明.txt
 *     launcher.mjs
 *     current.json
 *     runtime/node/          (official portable Node.js win-x64, SHA-256 verified)
 *     app/<version>/         (pre-built cross-platform JS/UI bundle from release/npm/openmausbot-<ver>.tgz)
 *     deps/<depsHash>/       (optional pre-installed Windows x64 node_modules from --win-deps-tar; auto-bootstraps on first run if omitted)
 */
import { releaseBuild } from "./release-version.mjs";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_NODE_VERSION = "24.12.0";

function parseArgs(argv) {
  const args = {
    tgz: "",
    outDir: path.join(ROOT, "release", "portable"),
    nodeVersion: DEFAULT_NODE_VERSION,
    winDepsTar: "",
    cacheDir: path.join(os.tmpdir(), "doro-node-cache"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tgz" && argv[i + 1]) { args.tgz = path.resolve(argv[++i]); }
    else if (a === "--out-dir" && argv[i + 1]) { args.outDir = path.resolve(argv[++i]); }
    else if (a === "--node-version" && argv[i + 1]) { args.nodeVersion = argv[++i]; }
    else if (a === "--win-deps-tar" && argv[i + 1]) { args.winDepsTar = path.resolve(argv[++i]); }
    else if (a === "--cache-dir" && argv[i + 1]) { args.cacheDir = path.resolve(argv[++i]); }
  }
  return args;
}

function computeDepsHash(dependencies) {
  const entries = Object.entries(dependencies ?? {})
    .filter(([k, v]) => typeof k === "string" && typeof v === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto.createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex");
}

async function ensureWindowsNodeZip(nodeVersion, cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const zipName = `node-v${nodeVersion}-win-x64.zip`;
  const zipPath = path.join(cacheDir, zipName);
  const sumsUrl = `https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`;
  const zipUrl = `https://nodejs.org/dist/v${nodeVersion}/${zipName}`;

  console.log(`==> Fetching Node.js v${nodeVersion} SHASUMS256.txt ...`);
  const sumsRes = await fetch(sumsUrl, { signal: AbortSignal.timeout(30_000) });
  if (!sumsRes.ok) throw new Error(`Failed to download ${sumsUrl}: HTTP ${sumsRes.status}`);
  const sumsText = await sumsRes.text();
  const sumLine = sumsText.split("\n").find((line) => line.trim().endsWith(` ${zipName}`));
  if (!sumLine) throw new Error(`${zipName} not found in SHASUMS256.txt`);
  const expectedSha = sumLine.trim().split(/\s+/)[0].toLowerCase();

  const shaOf = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (fs.existsSync(zipPath) && shaOf(zipPath) === expectedSha) {
    console.log(`==> Using cached & SHA-256 verified ${zipPath}`);
    return zipPath;
  }

  console.log(`==> Downloading ${zipUrl} ...`);
  const res = await fetch(zipUrl, { signal: AbortSignal.timeout(5 * 60 * 1000) });
  if (!res.ok) throw new Error(`Failed to download ${zipUrl}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`Node zip SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  }
  fs.writeFileSync(zipPath, buf);
  console.log(`==> Downloaded & verified ${zipName} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  return zipPath;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const tgzPath = args.tgz || path.join(ROOT, "release", "npm", `openmausbot-${rootPkg.version}.tgz`);
  if (!fs.existsSync(tgzPath)) {
    throw new Error(`Release tarball missing: ${tgzPath}`);
  }

  const nodeZip = await ensureWindowsNodeZip(args.nodeVersion, args.cacheDir);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omb-win-portable-"));

  try {
    const bundleRoot = path.join(work, "DoroBot");
    const runtimeDir = path.join(bundleRoot, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });

    // 1. Unpack Windows Node 24 x64 into runtime/node/
    console.log("==> Extracting portable Windows Node.js runtime ...");
    const nodeUnpack = path.join(work, "node-unpack");
    fs.mkdirSync(nodeUnpack, { recursive: true });
    execFileSync("unzip", ["-q", nodeZip, "-d", nodeUnpack]);
    fs.renameSync(path.join(nodeUnpack, `node-v${args.nodeVersion}-win-x64`), path.join(runtimeDir, "node"));
    if (!fs.existsSync(path.join(runtimeDir, "node", "node.exe"))) {
      throw new Error("Portable node.exe missing after extraction");
    }

    // 2. Unpack cross-platform app tarball into app/<version>/
    const appUnpack = path.join(work, "app-unpack");
    fs.mkdirSync(appUnpack, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "-C", appUnpack]);
    const pkgDir = path.join(appUnpack, "package");
    const appPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    const version = appPkg.version;
    const build = releaseBuild(version);
    const depsHash = computeDepsHash(appPkg.dependencies);

    const appDest = path.join(bundleRoot, "app", version);
    fs.mkdirSync(path.dirname(appDest), { recursive: true });
    fs.renameSync(pkgDir, appDest);

    // Ensure zero Linux node_modules slipped in
    if (fs.existsSync(path.join(appDest, "node_modules"))) {
      throw new Error("Cross-platform tarball unexpectedly contained node_modules!");
    }

    // 3. Optional pre-installed Windows x64 deps/<depsHash>/node_modules
    let winDepsIncluded = false;
    if (args.winDepsTar) {
      if (!fs.existsSync(args.winDepsTar)) throw new Error(`--win-deps-tar not found: ${args.winDepsTar}`);
      const depDest = path.join(bundleRoot, "deps", depsHash);
      fs.mkdirSync(depDest, { recursive: true });
      console.log(`==> Embedding pre-installed Windows x64 dependencies into deps/${depsHash.slice(0, 12)} ...`);
      if (args.winDepsTar.endsWith(".zip")) {
        execFileSync("unzip", ["-q", args.winDepsTar, "-d", depDest]);
      } else {
        execFileSync("tar", ["-xzf", args.winDepsTar, "-C", depDest]);
      }
      if (!fs.existsSync(path.join(depDest, "node_modules"))) {
        throw new Error("Windows deps archive did not contain node_modules/");
      }
      fs.writeFileSync(path.join(depDest, ".ready"), `${depsHash}\n`, "utf8");
      winDepsIncluded = true;
    }

    // 4. Write launcher.mjs, current.json, 一键启动.bat, 使用说明.txt
    fs.copyFileSync(path.join(ROOT, "scripts", "release-version.mjs"), path.join(bundleRoot, "release-version.mjs"));
    fs.copyFileSync(path.join(ROOT, "scripts", "doro-launcher.mjs"), path.join(bundleRoot, "launcher.mjs"));
    fs.writeFileSync(
      path.join(bundleRoot, "current.json"),
      `${JSON.stringify({ version, build, depsHash, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );

    const bat = [
      "@echo off",
      "chcp 65001 >nul",
      "setlocal",
      "title DoroBot",
      'set "ROOT=%~dp0"',
      'set "NODE_EXE=%ROOT%runtime\\node\\node.exe"',
      'if not exist "%NODE_EXE%" (',
      "  echo [错误] 找不到内置 Node 运行时，请确认压缩包已完整解压后再运行。",
      "  pause",
      "  exit /b 1",
      ")",
      "echo ========================================================",
      "echo   DoroBot 正在启动（关闭此窗口或按 Ctrl+C 可停止服务）",
      "echo   浏览器将自动打开；后续有新版本时软件左下角会亮小红点提示",
      "echo ========================================================",
      '"%NODE_EXE%" "%ROOT%launcher.mjs" %*',
      "set EXIT_CODE=%ERRORLEVEL%",
      "if not \"%EXIT_CODE%\"==\"0\" (",
      "  echo.",
      "  echo [提示] 程序异常退出（退出码 %EXIT_CODE%）。请截图反馈给管理员。",
      "  pause",
      ")",
      "exit /b %EXIT_CODE%",
      "",
    ].join("\r\n");
    fs.writeFileSync(path.join(bundleRoot, "一键启动.bat"), bat, "utf8");

    const cli = [
      "@echo off",
      "setlocal",
      'pushd "%~dp0" || exit /b 1',
      'for /f "delims=" %%V in (\'runtime\\node\\node.exe -p "require(\'./current.json\').version"\') do set "DORO_VERSION=%%V"',
      '"runtime\\node\\node.exe" "app\\%DORO_VERSION%\\cli.js" %*',
      'set "DORO_EXIT=%ERRORLEVEL%"',
      "popd",
      "exit /b %DORO_EXIT%",
      "",
    ].join("\r\n");
    fs.writeFileSync(path.join(bundleRoot, "dorobot.cmd"), cli, "utf8");

    const readme = [
      "DoroBot Windows 免安装便携版 使用说明",
      "==========================================",
      "",
      "1. 解压本压缩包到任意文件夹（建议不要放在压缩包内直接双击，支持中文路径）。",
      "2. 双击「一键启动.bat」即可启动，浏览器会自动打开主界面（无需安装 Node.js，无需编译）。",
      "3. 保持黑色控制台窗口打开即可正常使用；需要关闭时直接按 Ctrl+C 或关闭窗口即可，数据会自动保存。",
      "如需配对，请先启动程序，再在本目录的命令提示符中运行 dorobot pair。",
      "4. 后续版本更新：",
      "   - 软件启动时及每 6 小时会自动静默检查是否有新版本；",
      "   - 发现新版本时，界面左下角版本号旁会亮起小红点并提示「有新版本」；",
      "   - 点一下左下角版本号（或进入 设置 → 软件更新），点击「立即更新」即可自动下载、验签、备份数据并重启升级，全程免输任何激活码；",
      "   - 如遇异常启动失败，启动器会在 60 秒内自动恢复数据库备份并切回旧版本。",
      "5. 你的聊天记录、Bot 配置与密钥保存在用户目录（升级沿用原数据目录），更新或更换程序文件夹不会丢失数据。",
      "",
      `当前内置版本：v${version} (build ${build})`,
      `内置运行环境：Node.js v${args.nodeVersion} (Windows x64)`,
      `预装 Windows 依赖：${winDepsIncluded ? "已预装（真正离线双击秒开）" : "首次启动自动通过国内镜像补齐"}`,
      "",
    ].join("\r\n");
    fs.writeFileSync(path.join(bundleRoot, "使用说明.txt"), readme, "utf8");

    // 5. Create final zip
    fs.mkdirSync(args.outDir, { recursive: true });
    const zipName = `DoroBot-${version}-win-x64-portable.zip`;
    const outZip = path.join(args.outDir, zipName);
    fs.rmSync(outZip, { force: true });
    console.log(`==> Packing ${outZip} ...`);
    // macOS zip omits the UTF-8 filename flag required for the Chinese launchers on Windows.
    if (process.platform === "darwin") execFileSync("python3", ["-m", "zipfile", "-c", outZip, "DoroBot"], { cwd: work });
    else execFileSync("zip", ["-rq", outZip, "DoroBot"], { cwd: work });

    const sha = crypto.createHash("sha256").update(fs.readFileSync(outZip)).digest("hex");
    const size = fs.statSync(outZip).size;
    fs.writeFileSync(`${outZip}.sha256`, `${sha}  ${zipName}\n`, "utf8");
    console.log(`Portable package ready: ${outZip}`);
    console.log(`  size=${(size / 1024 / 1024).toFixed(2)} MB (${size} bytes)`);
    console.log(`  sha256=${sha}`);
    console.log(`  depsHash=${depsHash}`);
    console.log(`  winDepsIncluded=${winDepsIncluded}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
