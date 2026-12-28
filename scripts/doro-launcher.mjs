#!/usr/bin/env node
/**
 * Zero-dependency persistent launcher for OpenMausBot portable editions (Windows x64 / POSIX).
 *
 * Responsibilities:
 * - Supervises the active immutable app/<version>/ server process.
 * - Ensures deps/<depsHash>/node_modules is linked into app/<version>/node_modules (NTFS junction on Windows).
 * - On exit code 75 with pending-update.json:
 *   1. Backs up SQLite DB files only (never gigabyte attachments/workspaces) into <dataDir>/backups/pre-update-<ver>-<ts>/.
 *   2. Atomically switches current.json to the staged new version.
 *   3. Launches the new version and probes http://127.0.0.1:<port>/api/health for up to 60 seconds.
 *   4. On failure or early exit, kills the new process, restores SQLite backups, rolls back current.json,
 *      writes last-result.json, and restarts the previous healthy version.
 *   5. On success, writes last-result.json and lazily prunes older app/<version>/ dirs (keeping latest 2)
 *      and unreferenced deps/<depsHash>/ dirs.
 */
import { releaseBuild } from "./release-version.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RESTART_EXIT_CODE = 75;
const DEFAULT_PORT = 8799;
const DEFAULT_healthTimeoutMs = 60_000;
const NPM_MIRROR_REGISTRY = "https://registry.npmmirror.com";

const ROOT = resolve(process.env.OMB_LAUNCHER_ROOT || dirname(fileURLToPath(import.meta.url)));

function log(message) {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  process.stdout.write(`[launcher ${ts}] ${message}\n`);
}

function resolveDataDir(env = process.env) {
  const explicit = env.AGENT_DATA_DIR?.trim() || env.OPENMAUSBOT_HOME?.trim() || env.OMB_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  const home = homedir();
  const agentData = join(home, ".agent-data");
  const ombData = join(home, ".openmausbot");
  if (existsSync(agentData)) return agentData;
  if (existsSync(ombData)) return ombData;
  return agentData;
}

function computeDepsHash(dependencies) {
  const entries = Object.entries(dependencies ?? {})
    .filter((entry) => typeof entry[0] === "string" && typeof entry[1] === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex");
}

function isRetryableFsError(error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY";
}

async function withFsRetry(fn, retries = 8, baseDelayMs = 150) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      if (attempt >= retries || !isRetryableFsError(error)) throw error;
      await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
    }
  }
  throw lastError;
}

async function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await withFsRetry(() => renameSync(tmp, filePath));
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function resolveNodeExecutable() {
  if (process.platform === "win32") {
    const portable = join(ROOT, "runtime", "node", "node.exe");
    if (existsSync(portable)) return portable;
  } else {
    const portable = join(ROOT, "runtime", "node", "bin", "node");
    if (existsSync(portable)) return portable;
  }
  return process.execPath;
}

function resolveNpmCommand(nodeExec) {
  const nodeDir = dirname(nodeExec);
  if (process.platform === "win32") {
    const npmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) return { command: nodeExec, prefixArgs: [npmCli] };
    return { command: "npm.cmd", prefixArgs: [] };
  }
  const npmCli = join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(npmCli)) return { command: nodeExec, prefixArgs: [npmCli] };
  return { command: "npm", prefixArgs: [] };
}

function runSubprocess(command, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: options.stdio ?? "inherit",
      windowsHide: options.windowsHide ?? false,
    });
    child.once("error", rejectPromise);
    child.once("exit", (code) => resolvePromise(code ?? 1));
  });
}

async function safeRemoveAppDir(appDir) {
  if (!existsSync(appDir)) return;
  const nm = join(appDir, "node_modules");
  try {
    if (lstatSync(nm).isSymbolicLink()) {
      await withFsRetry(() => unlinkSync(nm));
    }
  } catch {
    // ignore
  }
  await withFsRetry(() => rmSync(appDir, { recursive: true, force: true }));
}

async function ensureNodeModulesLinked(appDir, nodeExec) {
  const pkg = readJsonSafe(join(appDir, "package.json"));
  if (!pkg) throw new Error(`Missing package.json in ${appDir}`);
  const depsHash = computeDepsHash(pkg.dependencies);
  const depsBase = join(ROOT, "deps");
  const depDir = join(depsBase, depsHash);
  const depNodeModules = join(depDir, "node_modules");
  const readyMarker = join(depDir, ".ready");

  if (!existsSync(depNodeModules) || !existsSync(readyMarker)) {
    log(`正在准备运行依赖（指纹 ${depsHash.slice(0, 12)}）...`);
    mkdirSync(depsBase, { recursive: true });
    const staging = join(depsBase, `.bootstrap-${depsHash}-${Date.now()}`);
    mkdirSync(staging, { recursive: true });
    try {
      writeFileSync(
        join(staging, "package.json"),
        `${JSON.stringify({ name: "omb-deps-cache", private: true, version: "1.0.0", dependencies: pkg.dependencies ?? {} }, null, 2)}\n`,
        "utf8",
      );
      const npm = resolveNpmCommand(nodeExec);
      const args = [...npm.prefixArgs, "install", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline"];
      let code = await runSubprocess(npm.command, args, { cwd: staging });
      if (code !== 0) {
        log(`官方源下载较慢或失败，正在自动切换国内镜像 ${NPM_MIRROR_REGISTRY} 重试...`);
        code = await runSubprocess(npm.command, [...args, `--registry=${NPM_MIRROR_REGISTRY}`], { cwd: staging });
      }
      if (code !== 0) {
        throw new Error(`npm install failed with exit code ${code}`);
      }
      writeFileSync(join(staging, ".ready"), `${depsHash}\n`, "utf8");
      if (existsSync(depDir)) {
        await withFsRetry(() => rmSync(depDir, { recursive: true, force: true }));
      }
      await withFsRetry(() => renameSync(staging, depDir));
    } catch (error) {
      await withFsRetry(() => rmSync(staging, { recursive: true, force: true })).catch(() => {});
      throw error;
    }
  }

  const appNodeModules = join(appDir, "node_modules");
  let needsLink = true;
  if (existsSync(appNodeModules)) {
    try {
      const stat = lstatSync(appNodeModules);
      if (stat.isSymbolicLink()) {
        needsLink = false;
      } else {
        await withFsRetry(() => rmSync(appNodeModules, { recursive: true, force: true }));
      }
    } catch {
      needsLink = true;
    }
  }
  if (needsLink) {
    try {
      symlinkSync(depNodeModules, appNodeModules, process.platform === "win32" ? "junction" : "dir");
    } catch {
      cpSync(depNodeModules, appNodeModules, { recursive: true });
    }
  }
  return depsHash;
}

function collectSqliteFiles(dataDir) {
  const files = [];
  if (!existsSync(dataDir)) return files;
  const dbExt = /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm))?$/i;
  for (const name of readdirSync(dataDir)) {
    if (!dbExt.test(name)) continue;
    const full = join(dataDir, name);
    try {
      if (statSync(full).isFile()) files.push({ rel: name, full });
    } catch {
      // ignore
    }
  }
  const syncIndex = join(dataDir, "sync", "index.db");
  for (const suffix of ["", "-wal", "-shm"]) {
    const candidate = `${syncIndex}${suffix}`;
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) {
          files.push({ rel: join("sync", `index.db${suffix}`), full: candidate });
        }
      } catch {
        // ignore
      }
    }
  }
  return files;
}

async function backupSqliteFiles(dataDir, fromVersion) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeVer = String(fromVersion || "unknown").replace(/[^0-9A-Za-z._-]/g, "_");
  const backupDir = join(dataDir, "backups", `pre-update-${safeVer}-${stamp}`);
  mkdirSync(backupDir, { recursive: true });
  const files = collectSqliteFiles(dataDir);
  const manifest = [];
  for (const entry of files) {
    const dest = join(backupDir, entry.rel);
    mkdirSync(dirname(dest), { recursive: true });
    await withFsRetry(() => copyFileSync(entry.full, dest));
    manifest.push(entry.rel);
  }
  await atomicWriteJson(join(backupDir, "backup-manifest.json"), {
    fromVersion,
    createdAt: new Date().toISOString(),
    files: manifest,
  });
  log(`已备份 ${manifest.length} 个 SQLite 数据库文件至 ${backupDir}`);
  return { backupDir, files: manifest };
}

async function restoreSqliteFiles(dataDir, backupInfo) {
  if (!backupInfo || !existsSync(backupInfo.backupDir)) return;
  // Remove any leftover -wal/-shm files created by the failed new version first.
  for (const existing of collectSqliteFiles(dataDir)) {
    if (existing.rel.endsWith("-wal") || existing.rel.endsWith("-shm")) {
      await withFsRetry(() => unlinkSync(existing.full)).catch(() => {});
    }
  }
  for (const rel of backupInfo.files) {
    const src = join(backupInfo.backupDir, rel);
    const dest = join(dataDir, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    await withFsRetry(() => copyFileSync(src, dest));
  }
  log(`已从备份恢复 ${backupInfo.files.length} 个 SQLite 数据库文件（${backupInfo.backupDir}）`);
}

function probeHealthOnce(port) {
  return new Promise((resolvePromise) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/health", timeout: 2_500 },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          if (body.length < 4096) body += chunk.toString("utf8");
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolvePromise(null);
            return;
          }
          try {
            const parsed = JSON.parse(body);
            resolvePromise(parsed && parsed.app === "openmausbot" ? parsed : null);
          } catch {
            resolvePromise(null);
          }
        });
      },
    );
    req.on("error", () => resolvePromise(null));
    req.on("timeout", () => {
      req.destroy();
      resolvePromise(null);
    });
  });
}

async function pruneOldVersions(keepVersions) {
  const appsDir = join(ROOT, "app");
  if (!existsSync(appsDir)) return;
  const keepSet = new Set(keepVersions.filter(Boolean));
  const entries = readdirSync(appsDir);
  for (const name of entries) {
    if (keepSet.has(name)) continue;
    const dir = join(appsDir, name);
    try {
      await safeRemoveAppDir(dir);
      log(`已清理旧版本目录 app/${name}`);
    } catch {
      // Skip locked directories on Windows; will retry next boot.
    }
  }

  // Prune unreferenced deps/<hash>/ directories
  const depsDir = join(ROOT, "deps");
  if (!existsSync(depsDir)) return;
  const activeHashes = new Set();
  for (const name of readdirSync(appsDir)) {
    const pkg = readJsonSafe(join(appsDir, name, "package.json"));
    if (pkg) activeHashes.add(computeDepsHash(pkg.dependencies));
  }
  for (const name of readdirSync(depsDir)) {
    if (name.startsWith(".") || activeHashes.has(name)) continue;
    try {
      await withFsRetry(() => rmSync(join(depsDir, name), { recursive: true, force: true }));
      log(`已清理无引用依赖缓存 deps/${name.slice(0, 12)}`);
    } catch {
      // ignore
    }
  }
}

function loadOrBootstrapCurrent() {
  const currentPath = join(ROOT, "current.json");
  const current = readJsonSafe(currentPath);
  if (current?.version && existsSync(join(ROOT, "app", current.version, "cli.js"))) {
    return current;
  }
  const appsDir = join(ROOT, "app");
  if (!existsSync(appsDir)) {
    throw new Error(`找不到任何可用程序目录：${appsDir}`);
  }
  const candidates = readdirSync(appsDir)
    .filter((name) => existsSync(join(appsDir, name, "cli.js")))
    .sort((a, b) => b.split("-")[0].localeCompare(a.split("-")[0], "en", { numeric: true })
      || Number(a.includes("-")) - Number(b.includes("-"))
      || b.localeCompare(a, "en", { numeric: true }));
  if (candidates.length === 0) {
    throw new Error(`app/ 目录下没有有效的 DoroBot 版本`);
  }
  const version = candidates[0];
  const pkg = readJsonSafe(join(appsDir, version, "package.json")) || {};
  const bootstrapped = {
    version,
    build: releaseBuild(version),
    depsHash: computeDepsHash(pkg.dependencies),
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(currentPath, `${JSON.stringify(bootstrapped, null, 2)}\n`, "utf8");
  return bootstrapped;
}

function parseLauncherArgs(argv) {
  let port = Number(process.env.OMB_LAUNCHER_PORT || process.env.OMB_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_PORT;
  let openBrowser = true;
  const passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      const p = Number(argv[i + 1]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      i++;
    } else if (arg === "--no-open") {
      openBrowser = false;
    } else if (arg === "--open") {
      openBrowser = true;
    } else {
      passthrough.push(arg);
    }
  }
  return { port, openBrowser, passthrough };
}

async function writeLastResult(dataDir, payload) {
  const file = join(dataDir, "self-update", "last-result.json");
  await atomicWriteJson(file, payload).catch(() => {});
}

async function main() {
  const { port, openBrowser, passthrough } = parseLauncherArgs(process.argv.slice(2));
  const dataDir = resolveDataDir();
  const nodeExec = resolveNodeExecutable();
  const healthTimeoutMs = Number(process.env.OMB_LAUNCHER_healthTimeoutMs || DEFAULT_healthTimeoutMs);

  let current = loadOrBootstrapCurrent();
  let shuttingDown = false;
  let activeChild = null;
  let firstBoot = true;

  const stopChild = async (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolveStop) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveStop();
      };
      child.once("exit", finish);
      try { child.kill("SIGTERM"); } catch { finish(); return; }
      const forceKill = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        finish();
      }, 10_000);
      forceKill.unref?.();
    });
  };

  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("收到退出信号，正在优雅关闭服务...");
    void stopChild(activeChild).then(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const spawnVersion = async (verRecord, allowOpen) => {
    const appDir = join(ROOT, "app", verRecord.version);
    await ensureNodeModulesLinked(appDir, nodeExec);
    const cliPath = join(appDir, "cli.js");
    const args = [cliPath, "serve", "--port", String(port), "--no-pair"];
    if (!allowOpen) args.push("--no-open");
    args.push(...passthrough);

    const env = {
      ...process.env,
      AGENT_DATA_DIR: dataDir,
      OMB_DATA_DIR: dataDir,
      OMB_PORT: String(port),
      OMB_LAUNCHER_MANAGED: "1",
      OMB_LAUNCHER_ROOT: ROOT,
      OMB_LAUNCHER_PORT: String(port),
    };
    if (typeof verRecord.build === "number" && verRecord.build > 0) {
      env.OMB_BUILD_NUMBER = String(verRecord.build);
    }

    log(`正在启动 DoroBot v${verRecord.version} (build ${verRecord.build ?? 0})，端口 ${port}...`);
    const child = spawn(nodeExec, args, {
      cwd: ROOT,
      env,
      stdio: "inherit",
    });
    activeChild = child;
    return child;
  };

  const waitForExit = (child) =>
    new Promise((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit(child.exitCode);
        return;
      }
      child.once("error", () => resolveExit(1));
      child.once("exit", (code, signal) => {
        resolveExit(code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1));
      });
    });

  const waitUntilHealthyOrExit = async (child, timeoutMs) => {
    let exitedCode = null;
    const onExit = (code, signal) => {
      exitedCode = code ?? (signal ? 1 : 0);
    };
    child.once("exit", onExit);
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline && !shuttingDown) {
        if (exitedCode !== null) {
          return { healthy: false, reason: `新版本启动后提前退出（exit ${exitedCode}）` };
        }
        const health = await probeHealthOnce(port);
        if (health) {
          return { healthy: true, health };
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      if (shuttingDown) return { healthy: false, reason: "用户中止" };
      return { healthy: false, reason: `新版本在 ${Math.round(timeoutMs / 1000)} 秒内未通过健康检查` };
    } finally {
      child.removeListener("exit", onExit);
    }
  };

  // Initial cleanup of stale extra versions (keeping current + previous)
  await pruneOldVersions([current.version, current.previousVersion]).catch(() => {});

  const mintLocalSignInUrl = (targetPort) =>
    new Promise((resolveUrl) => {
      const payload = JSON.stringify({ label: "Local browser" });
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: targetPort,
          path: "/api/auth/pairing",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            "x-openmausbot-cli": "1",
          },
          timeout: 3000,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => {
            try {
              const parsed = JSON.parse(body);
              if (res.statusCode === 200 && typeof parsed?.code === "string" && parsed.code) {
                resolveUrl(`http://127.0.0.1:${targetPort}/pair#code=${encodeURIComponent(parsed.code)}`);
                return;
              }
            } catch {}
            resolveUrl(`http://127.0.0.1:${targetPort}/`);
          });
        },
      );
      req.on("error", () => resolveUrl(`http://127.0.0.1:${targetPort}/`));
      req.on("timeout", () => { req.destroy(); resolveUrl(`http://127.0.0.1:${targetPort}/`); });
      req.write(payload);
      req.end();
    });

  const openUrlInBrowser = (url) => {
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
    try {
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
      const opener = spawn(cmd, args, { stdio: "ignore", windowsHide: true, detached: true });
      opener.unref();
    } catch {}
  };

  const announceAndOpenFirstBoot = async (bootChild) => {
    const res = await waitUntilHealthyOrExit(bootChild, healthTimeoutMs);
    if (!res.healthy || shuttingDown) return;
    const url = await mintLocalSignInUrl(port);
    log(`服务已就绪！请在浏览器中访问：${url}`);
    if (openBrowser) openUrlInBrowser(url);
  };

  // Supervise loop
  let child = await spawnVersion(current, firstBoot && openBrowser);
  if (firstBoot) {
    void announceAndOpenFirstBoot(child);
  }
  firstBoot = false;

  for (;;) {
    const exitCode = await waitForExit(child);
    activeChild = null;
    if (shuttingDown) process.exit(0);

    const pendingPath = join(ROOT, "pending-update.json");
    const pending = exitCode === RESTART_EXIT_CODE ? readJsonSafe(pendingPath) : null;

    if (exitCode === RESTART_EXIT_CODE && pending?.targetVersion) {
      const targetAppDir = join(ROOT, "app", pending.targetVersion);
      if (!existsSync(join(targetAppDir, "cli.js"))) {
        log(`错误：待切换版本目录不完整（${targetAppDir}），继续运行当前版本 v${current.version}`);
        await withFsRetry(() => unlinkSync(pendingPath)).catch(() => {});
        await writeLastResult(dataDir, {
          ok: false,
          action: "rolled-back",
          fromVersion: current.version,
          targetVersion: pending.targetVersion,
          reason: "待切换版本目录不完整",
          at: new Date().toISOString(),
        });
        child = await spawnVersion(current, false);
        continue;
      }

      const previous = { ...current };
      let backupInfo = null;
      try {
        backupInfo = await backupSqliteFiles(dataDir, previous.version);
      } catch (error) {
        log(`警告：SQLite 备份失败（${error instanceof Error ? error.message : String(error)}），已中止切换并重启旧版`);
        await withFsRetry(() => unlinkSync(pendingPath)).catch(() => {});
        await writeLastResult(dataDir, {
          ok: false,
          action: "rolled-back",
          fromVersion: previous.version,
          targetVersion: pending.targetVersion,
          reason: `更新前数据库备份失败：${error instanceof Error ? error.message : String(error)}`,
          at: new Date().toISOString(),
        });
        child = await spawnVersion(previous, false);
        continue;
      }

      const nextRecord = {
        version: pending.targetVersion,
        build: typeof pending.targetBuild === "number" ? pending.targetBuild : releaseBuild(pending.targetVersion),
        depsHash: pending.targetDepsHash || "",
        previousVersion: previous.version,
        previousBuild: previous.build,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(join(ROOT, "current.json"), nextRecord);
      await withFsRetry(() => unlinkSync(pendingPath)).catch(() => {});

      log(`正在切换至新版本 v${nextRecord.version} (build ${nextRecord.build})，开始 ${Math.round(healthTimeoutMs / 1000)} 秒健康探测...`);
      let nextChild;
      let probe;
      try {
        nextChild = await spawnVersion(nextRecord, false);
        probe = await waitUntilHealthyOrExit(nextChild, healthTimeoutMs);
      } catch (error) {
        probe = { healthy: false, reason: error instanceof Error ? error.message : String(error) };
      }

      if (probe.healthy) {
        current = nextRecord;
        log(`新版本 v${current.version} 健康检查通过！更新完成。`);
        await writeLastResult(dataDir, {
          ok: true,
          action: "updated",
          fromVersion: previous.version,
          toVersion: current.version,
          toBuild: current.build,
          at: new Date().toISOString(),
        });
        await pruneOldVersions([current.version, previous.version]).catch(() => {});
        child = nextChild;
        continue;
      }

      // Automatic rollback!
      log(`新版本启动失败（${probe.reason}），正在自动回滚至旧版本 v${previous.version}...`);
      if (nextChild) await stopChild(nextChild);
      activeChild = null;
      await restoreSqliteFiles(dataDir, backupInfo).catch((err) => {
        log(`警告：恢复 SQLite 备份时出现异常：${err instanceof Error ? err.message : String(err)}`);
      });
      await atomicWriteJson(join(ROOT, "current.json"), previous);
      current = previous;
      await writeLastResult(dataDir, {
        ok: false,
        action: "rolled-back",
        fromVersion: previous.version,
        targetVersion: nextRecord.version,
        reason: probe.reason,
        at: new Date().toISOString(),
      });
      child = await spawnVersion(previous, false);
      continue;
    }

    if (exitCode === RESTART_EXIT_CODE) {
      log("服务请求原地重启，正在重新启动当前版本...");
      child = await spawnVersion(current, false);
      continue;
    }

    log(`服务已退出（退出码 ${exitCode}）。`);
    process.exit(exitCode);
  }
}

main().catch((error) => {
  console.error(`[launcher] 致命错误：${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
