import { releaseBuild } from "../scripts/release-version.mjs";
import { isNewerVersion } from "./update-check.ts";
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import type {
  SelfUpdateBusyBot,
  SelfUpdateLastResult,
  SelfUpdateManifest,
  SelfUpdateMode,
  SelfUpdatePhase,
  SelfUpdateProgress,
  SelfUpdateStatus,
} from "../shared/self-update.ts";
import { SERVER_ROOT } from "./proxy-paths.ts";

export const DEFAULT_SELF_UPDATE_FEED_URL = process.env.OMB_UPDATE_FEED_URL ?? "";
export const SELF_UPDATE_PUBLIC_KEY_PEM = process.env.OMB_UPDATE_PUBLIC_KEY_PEM ?? "";

export const SELF_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const INITIAL_CHECK_DELAY_MS = 15_000;
const FETCH_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1_000;
const NPM_MIRROR_REGISTRY = "https://registry.npmmirror.com";
const REQUIRED_APP_FILES = [
  "package.json",
  "cli.js",
  join("dist", "index.html"),
  join("dist-server", "index.js"),
] as const;

export type UnsignedUpdateManifest = Omit<SelfUpdateManifest, "signature">;

export class SelfUpdateError extends Error {
  readonly status: number;
  readonly code: string;
  readonly busyBots?: SelfUpdateBusyBot[];

  constructor(status: number, code: string, message: string, busyBots?: SelfUpdateBusyBot[]) {
    super(message);
    this.name = "SelfUpdateError";
    this.status = status;
    this.code = code;
    this.busyBots = busyBots;
  }
}

export function parseDoroBuild(version: string, explicitBuild?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (typeof explicitBuild === "number" && Number.isInteger(explicitBuild) && explicitBuild >= 0) {
    return explicitBuild;
  }
  const fromEnv = Number(env.OMB_BUILD_NUMBER?.trim() ?? "");
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return releaseBuild(version);
}

export function computeDepsHash(dependencies: Record<string, string> | undefined): string {
  const entries = Object.entries(dependencies ?? {})
    .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex");
}

export function canonicalManifestPayload(manifest: UnsignedUpdateManifest): string {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    channel: manifest.channel,
    version: manifest.version,
    build: manifest.build,
    publishedAt: manifest.publishedAt,
    notes: manifest.notes,
    url: manifest.url,
    sha256: manifest.sha256.toLowerCase(),
    size: manifest.size,
    depsHash: manifest.depsHash.toLowerCase(),
    minNodeVersion: manifest.minNodeVersion,
    ...(manifest.feedUrl ? { feedUrl: manifest.feedUrl } : {}),
  });
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1");
  } catch {
    return false;
  }
}

function isAllowedArtifactUrl(rawUrl: string, allowLoopback: boolean): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return allowLoopback && isLoopbackUrl(rawUrl);
  } catch {
    return false;
  }
}

function isValidVersionSegment(version: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version) && !version.includes("..") && !version.includes("/") && !version.includes("\\");
}

export function isNodeVersionSupported(minVersion: string, currentVersion: string = process.versions.node): boolean {
  const parse = (raw: string): [number, number, number] | null => {
    const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
    if (!m) return null;
    return [Number(m[1]), Number(m[2] ?? "0"), Number(m[3] ?? "0")];
  };
  const min = parse(minVersion);
  const cur = parse(currentVersion);
  if (!min || !cur) return true;
  for (let i = 0; i < 3; i++) {
    if (cur[i]! !== min[i]!) return cur[i]! > min[i]!;
  }
  return true;
}

export function parseAndVerifyManifest(
  raw: unknown,
  options: { publicKeyPem?: string; allowLoopbackUrl?: boolean } = {},
): SelfUpdateManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SelfUpdateError(502, "invalid_manifest", "更新清单格式无效。");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new SelfUpdateError(502, "invalid_manifest", "不支持的更新清单版本。");
  }
  const channel = typeof obj.channel === "string" ? obj.channel.trim() : "";
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const build = typeof obj.build === "number" ? obj.build : NaN;
  const publishedAt = typeof obj.publishedAt === "string" ? obj.publishedAt.trim() : "";
  const notes = typeof obj.notes === "string" ? obj.notes : "";
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256.trim().toLowerCase() : "";
  const size = typeof obj.size === "number" ? obj.size : NaN;
  const depsHash = typeof obj.depsHash === "string" ? obj.depsHash.trim().toLowerCase() : "";
  const minNodeVersion = typeof obj.minNodeVersion === "string" ? obj.minNodeVersion.trim() : "";
  const feedUrl = typeof obj.feedUrl === "string" && obj.feedUrl.trim() ? obj.feedUrl.trim() : undefined;
  const signature = typeof obj.signature === "string" ? obj.signature.trim() : "";

  if (!channel || !isValidVersionSegment(version) || !Number.isInteger(build) || build < 1) {
    throw new SelfUpdateError(502, "invalid_manifest", "更新清单缺少有效的版本号或构建号。");
  }
  if (!publishedAt || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isFinite(size) || size <= 0 || !/^[0-9a-f]{64}$/.test(depsHash)) {
    throw new SelfUpdateError(502, "invalid_manifest", "更新清单校验字段不完整。");
  }
  if (!minNodeVersion || !signature) {
    throw new SelfUpdateError(502, "invalid_signature", "更新清单缺少离线签名，已拒绝。");
  }
  if (!isAllowedArtifactUrl(url, options.allowLoopbackUrl === true)) {
    throw new SelfUpdateError(502, "invalid_manifest", "更新包下载地址不合法。");
  }
  if (feedUrl && !isAllowedArtifactUrl(feedUrl, options.allowLoopbackUrl === true)) {
    throw new SelfUpdateError(502, "invalid_manifest", "更新清单中的迁移源地址不合法。");
  }

  const manifest: SelfUpdateManifest = {
    schemaVersion: 1,
    channel,
    version,
    build,
    publishedAt,
    notes,
    url,
    sha256,
    size,
    depsHash,
    minNodeVersion,
    ...(feedUrl ? { feedUrl } : {}),
    signature,
  };

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(signature, "base64");
  } catch {
    throw new SelfUpdateError(502, "invalid_signature", "更新清单签名编码无效，已拒绝。");
  }
  if (sigBytes.length !== 64) {
    throw new SelfUpdateError(502, "invalid_signature", "更新清单 Ed25519 签名长度无效，已拒绝。");
  }
  const key = createPublicKey(options.publicKeyPem ?? SELF_UPDATE_PUBLIC_KEY_PEM);
  const payload = Buffer.from(canonicalManifestPayload(manifest), "utf8");
  const ok = cryptoVerify(null, payload, key, sigBytes);
  if (!ok) {
    throw new SelfUpdateError(502, "invalid_signature", "更新清单离线签名验证失败，可能被篡改，已拒绝。");
  }
  return manifest;
}

export interface DetectedSelfUpdateMode {
  mode: SelfUpdateMode;
  canApply: boolean;
  modeReason?: string;
  launcherRoot?: string;
}

export function detectSelfUpdateMode(options: {
  env?: NodeJS.ProcessEnv;
  serverRoot?: string;
  desktopManaged?: boolean;
  exists?: (path: string) => boolean;
  isWritable?: (path: string) => boolean;
} = {}): DetectedSelfUpdateMode {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const isWritable = options.isWritable ?? ((target: string) => {
    try {
      accessSync(target, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  });

  if (options.desktopManaged || env.OMB_DESKTOP_MANAGED === "1" || env.OMB_DESKTOP_PARENT) {
    return { mode: "electron", canApply: false, modeReason: "桌面版请使用桌面端自带更新或重新下载安装包。" };
  }
  if (env.OMB_LAUNCHER_MANAGED === "1") {
    const launcherRoot = env.OMB_LAUNCHER_ROOT?.trim();
    if (launcherRoot && exists(launcherRoot) && isWritable(launcherRoot)) {
      return { mode: "launcher", canApply: true, launcherRoot: resolve(launcherRoot) };
    }
    return { mode: "standalone", canApply: false, modeReason: "便携目录不可写，无法执行一键自动更新。" };
  }
  if (
    env.OMB_UPDATE_MANAGED === "1"
    || Boolean(env.INVOCATION_ID)
    || Boolean(env.NOTIFY_SOCKET)
    || exists("/.dockerenv")
    || exists("/run/.containerenv")
  ) {
    return { mode: "managed", canApply: false, modeReason: "当前为服务端托管部署，仅支持版本检查，请由管理员使用发布脚本升级。" };
  }
  const root = options.serverRoot ?? SERVER_ROOT;
  if (exists(join(root, "..", ".git")) || exists(join(root, ".git"))) {
    return { mode: "development", canApply: false, modeReason: "当前为源码开发模式，请通过 git 更新代码。" };
  }
  return { mode: "standalone", canApply: false, modeReason: "请通过便携版「一键启动」运行以启用应用内一键更新。" };
}

function isRetryableFsError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as NodeJS.ErrnoException).code) : "";
  return code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY";
}

async function withFsRetry<T>(fn: () => T, retries = 6, baseDelayMs = 150): Promise<T> {
  let lastError: unknown;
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

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await withFsRetry(() => renameSync(tmp, filePath));
}

async function safeRemoveAppDir(appDir: string): Promise<void> {
  if (!existsSync(appDir)) return;
  const nm = join(appDir, "node_modules");
  try {
    const stat = lstatSync(nm);
    if (stat.isSymbolicLink()) {
      await withFsRetry(() => unlinkSync(nm));
    }
  } catch {
    // node_modules missing or already removed
  }
  await withFsRetry(() => rmSync(appDir, { recursive: true, force: true }));
}

async function linkSharedNodeModules(targetNodeModules: string, destNodeModules: string): Promise<void> {
  if (existsSync(destNodeModules)) {
    try {
      if (lstatSync(destNodeModules).isSymbolicLink()) {
        await withFsRetry(() => unlinkSync(destNodeModules));
      } else {
        await withFsRetry(() => rmSync(destNodeModules, { recursive: true, force: true }));
      }
    } catch {
      // ignore
    }
  }
  try {
    symlinkSync(targetNodeModules, destNodeModules, process.platform === "win32" ? "junction" : "dir");
  } catch {
    cpSync(targetNodeModules, destNodeModules, { recursive: true });
  }
}

function runSubprocess(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill("SIGTERM"); } catch {}
          rejectPromise(new Error(`${command} timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs)
      : undefined;
    timer?.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 16_384) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

function resolveNpmCommand(): { command: string; prefixArgs: string[] } {
  const nodeDir = dirname(process.execPath);
  if (process.platform === "win32") {
    const npmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) return { command: process.execPath, prefixArgs: [npmCli] };
    return { command: "npm.cmd", prefixArgs: [] };
  }
  const npmCli = join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(npmCli)) return { command: process.execPath, prefixArgs: [npmCli] };
  return { command: "npm", prefixArgs: [] };
}

export interface SelfUpdateServiceOptions {
  dataDir: string;
  currentVersion: string;
  currentBuild?: number;
  serverRoot?: string;
  desktopManaged?: boolean;
  env?: NodeJS.ProcessEnv;
  feedUrl?: string;
  publicKeyPem?: string;
  fetchImpl?: typeof fetch;
  getBusyBots: () => SelfUpdateBusyBot[];
  requestRestart: () => void;
  onStatusChange?: (status: SelfUpdateStatus) => void;
  log?: (line: string) => void;
}

export interface SelfUpdateService {
  status(): SelfUpdateStatus;
  check(options?: { force?: boolean; silent?: boolean }): Promise<SelfUpdateStatus>;
  apply(options?: { mode?: "now" | "when-idle" | "force" }): Promise<SelfUpdateStatus>;
  cancel(): SelfUpdateStatus;
  startBackgroundChecks(): void;
  dispose(): void;
}

export function createSelfUpdateService(options: SelfUpdateServiceOptions): SelfUpdateService {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line: string) => console.log(`[self-update] ${line}`));
  const currentVersion = options.currentVersion;
  const currentBuild = parseDoroBuild(currentVersion, options.currentBuild, env);
  const isUpdate = (manifest: SelfUpdateManifest) =>
    currentVersion.includes("-doro.") && manifest.version.includes("-doro.")
      ? manifest.build > currentBuild
      : isNewerVersion(manifest.version, currentVersion);
  const stateDir = join(options.dataDir, "self-update");
  const lastResultPath = join(stateDir, "last-result.json");
  const feedOverridePath = join(stateDir, "feed-override.json");

  const detected: DetectedSelfUpdateMode = resolveFeedUrl()
    ? detectSelfUpdateMode({ env, serverRoot: options.serverRoot, desktopManaged: options.desktopManaged })
    : { mode: "disabled", canApply: false, modeReason: "当前版本未启用便携更新。" };

  let phase: SelfUpdatePhase = "idle";
  let checkedAt: string | undefined;
  let verifiedManifest: SelfUpdateManifest | undefined;
  let progress: SelfUpdateProgress | undefined;
  let errorMessage: string | undefined;
  let checkInFlight: Promise<SelfUpdateStatus> | null = null;
  let applyInFlight = false;
  let waitingIdleCancel = false;
  let waitingIdleTimer: ReturnType<typeof setInterval> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  function readLastResult(): SelfUpdateLastResult | undefined {
    try {
      if (!existsSync(lastResultPath)) return undefined;
      const parsed = JSON.parse(readFileSync(lastResultPath, "utf8")) as Record<string, unknown>;
      if (typeof parsed.ok !== "boolean" || (parsed.action !== "updated" && parsed.action !== "rolled-back")) return undefined;
      if (typeof parsed.fromVersion !== "string" || typeof parsed.at !== "string") return undefined;
      return {
        ok: parsed.ok,
        action: parsed.action,
        fromVersion: parsed.fromVersion,
        ...(typeof parsed.toVersion === "string" ? { toVersion: parsed.toVersion } : {}),
        ...(typeof parsed.targetVersion === "string" ? { targetVersion: parsed.targetVersion } : {}),
        ...(typeof parsed.toBuild === "number" ? { toBuild: parsed.toBuild } : {}),
        ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
        at: parsed.at,
      };
    } catch {
      return undefined;
    }
  }

  function resolveFeedUrl(): string {
    const explicit = options.feedUrl?.trim() || env.OMB_UPDATE_FEED_URL?.trim();
    if (explicit) return explicit;
    try {
      if (existsSync(feedOverridePath)) {
        const saved = JSON.parse(readFileSync(feedOverridePath, "utf8")) as { feedUrl?: unknown };
        if (typeof saved.feedUrl === "string" && saved.feedUrl.startsWith("https://")) {
          return saved.feedUrl;
        }
      }
    } catch {
      // fall through to built-in default
    }
    return DEFAULT_SELF_UPDATE_FEED_URL;
  }

  function buildStatus(): SelfUpdateStatus {
    const busyBots = options.getBusyBots();
    const nodeCompatible = verifiedManifest ? isNodeVersionSupported(verifiedManifest.minNodeVersion) : true;
    const available = Boolean(verifiedManifest && isUpdate(verifiedManifest) && nodeCompatible);
    const lastResult = readLastResult();
    return {
      currentVersion,
      currentBuild,
      mode: detected.mode,
      canApply: detected.canApply,
      ...(detected.modeReason ? { modeReason: detected.modeReason } : {}),
      phase,
      available,
      ...(checkedAt ? { checkedAt } : {}),
      ...(verifiedManifest ? {
        latest: {
          version: verifiedManifest.version,
          build: verifiedManifest.build,
          publishedAt: verifiedManifest.publishedAt,
          notes: verifiedManifest.notes,
          size: verifiedManifest.size,
          minNodeVersion: verifiedManifest.minNodeVersion,
          nodeCompatible,
        },
      } : {}),
      ...(progress ? { progress } : {}),
      busyBots,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(lastResult ? { lastResult } : {}),
    };
  }

  function emit(): SelfUpdateStatus {
    const snapshot = buildStatus();
    try {
      options.onStatusChange?.(snapshot);
    } catch {
      // ignore listener errors
    }
    return snapshot;
  }

  function clearWaitingIdle(): void {
    if (waitingIdleTimer) {
      clearInterval(waitingIdleTimer);
      waitingIdleTimer = null;
    }
  }

  async function check(checkOptions: { force?: boolean; silent?: boolean } = {}): Promise<SelfUpdateStatus> {
    if (detected.mode === "disabled" || applyInFlight) return buildStatus();
    if (checkInFlight) return checkInFlight;

    const prevPhase = phase;
    if (!checkOptions.silent) {
      phase = "checking";
      errorMessage = undefined;
      emit();
    }

    checkInFlight = (async () => {
      try {
        const feedUrl = resolveFeedUrl();
        const allowLoopback = isLoopbackUrl(feedUrl);
        const response = await fetchImpl(feedUrl, {
          cache: "no-store",
          headers: { accept: "application/json", "cache-control": "no-cache" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new SelfUpdateError(502, "fetch_failed", `检查更新失败（HTTP ${response.status}）。`);
        }
        const raw = await response.json();
        const manifest = parseAndVerifyManifest(raw, {
          publicKeyPem: options.publicKeyPem,
          allowLoopbackUrl: allowLoopback,
        });

        verifiedManifest = manifest;
        checkedAt = new Date().toISOString();
        errorMessage = undefined;

        // Signed feed migration (ignored if OMB_UPDATE_FEED_URL env override is active).
        if (manifest.feedUrl && !env.OMB_UPDATE_FEED_URL?.trim() && !options.feedUrl?.trim() && manifest.feedUrl !== feedUrl) {
          await atomicWriteJson(feedOverridePath, {
            feedUrl: manifest.feedUrl,
            migratedAt: checkedAt,
            fromBuild: manifest.build,
          }).catch(() => {});
        }

        const nodeOk = isNodeVersionSupported(manifest.minNodeVersion);
        if (isUpdate(manifest)) {
          if (!nodeOk) {
            phase = "error";
            errorMessage = `新版本 ${manifest.version} 需要 Node.js >= ${manifest.minNodeVersion}，当前运行版本为 ${process.versions.node}。`;
          } else {
            phase = "available";
          }
        } else {
          phase = "up-to-date";
        }
        return emit();
      } catch (error) {
        const msg = error instanceof Error ? error.message : "检查更新失败。";
        if (checkOptions.silent) {
          phase = prevPhase;
          log(`silent check skipped: ${msg}`);
          return buildStatus();
        }
        phase = "error";
        errorMessage = msg;
        emit();
        throw error;
      } finally {
        checkInFlight = null;
      }
    })();

    return checkInFlight;
  }

  async function ensureDeps(launcherRoot: string, depsHash: string, extractedPkgJsonPath: string): Promise<string> {
    const depsBase = join(launcherRoot, "deps");
    mkdirSync(depsBase, { recursive: true });
    const targetDir = join(depsBase, depsHash);
    const targetNm = join(targetDir, "node_modules");
    const readyMarker = join(targetDir, ".ready");
    if (existsSync(targetNm) && existsSync(readyMarker)) {
      return targetNm;
    }

    phase = "installing-deps";
    progress = { stage: "正在同步新版本运行依赖..." };
    emit();

    const stagingDir = join(depsBase, `.staging-${depsHash}-${Date.now()}`);
    mkdirSync(stagingDir, { recursive: true });
    try {
      const pkg = JSON.parse(readFileSync(extractedPkgJsonPath, "utf8")) as {
        name?: string;
        version?: string;
        dependencies?: Record<string, string>;
      };
      writeFileSync(
        join(stagingDir, "package.json"),
        `${JSON.stringify({ name: "omb-deps-cache", private: true, version: "1.0.0", dependencies: pkg.dependencies ?? {} }, null, 2)}\n`,
        "utf8",
      );

      const npmCmd = resolveNpmCommand();
      const baseArgs = [...npmCmd.prefixArgs, "install", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline"];

      let result = await runSubprocess(npmCmd.command, baseArgs, { cwd: stagingDir, timeoutMs: 8 * 60 * 1_000 });
      if (result.code !== 0) {
        progress = { stage: "官方依赖源较慢，正在切换国内镜像重试..." };
        emit();
        result = await runSubprocess(
          npmCmd.command,
          [...baseArgs, `--registry=${NPM_MIRROR_REGISTRY}`],
          { cwd: stagingDir, timeoutMs: 8 * 60 * 1_000 },
        );
      }
      if (result.code !== 0) {
        const detail = (result.stderr || result.stdout).trim().slice(-400);
        throw new SelfUpdateError(500, "deps_install_failed", `依赖安装失败，已放弃本次更新（当前版本不受影响）：${detail || `exit ${result.code}`}`);
      }
      writeFileSync(join(stagingDir, ".ready"), `${depsHash}\n`, "utf8");
      if (existsSync(targetDir)) {
        await withFsRetry(() => rmSync(targetDir, { recursive: true, force: true }));
      }
      await withFsRetry(() => renameSync(stagingDir, targetDir));
      return targetNm;
    } catch (error) {
      await withFsRetry(() => rmSync(stagingDir, { recursive: true, force: true })).catch(() => {});
      throw error;
    }
  }

  async function stageAndSwitch(manifest: SelfUpdateManifest, waitForIdle: boolean): Promise<void> {
    const launcherRoot = detected.launcherRoot;
    if (!launcherRoot) {
      throw new SelfUpdateError(409, "not_launcher_managed", detected.modeReason ?? "当前环境不支持一键自动更新。");
    }

    const stagingRoot = join(launcherRoot, ".staging", `${manifest.version}-${Date.now()}`);
    const archiveTmp = join(stagingRoot, "package.tgz.tmp");
    const archivePath = join(stagingRoot, "package.tgz");
    const unpackDir = join(stagingRoot, "unpacked");
    mkdirSync(unpackDir, { recursive: true });

    try {
      // 1. Download archive with streaming SHA-256
      phase = "downloading";
      progress = { stage: "正在下载更新包...", percent: 0, downloadedBytes: 0, totalBytes: manifest.size };
      emit();

      const response = await fetchImpl(manifest.url, {
        cache: "no-store",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok || !response.body) {
        throw new SelfUpdateError(502, "download_failed", `下载更新包失败（HTTP ${response.status}）。`);
      }

      const hash = createHash("sha256");
      const out = createWriteStream(archiveTmp);
      let downloadedBytes = 0;
      let lastEmitAt = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (waitingIdleCancel) {
            throw new SelfUpdateError(499, "cancelled", "已取消本次更新。");
          }
          const chunk = Buffer.from(value);
          downloadedBytes += chunk.length;
          if (downloadedBytes > manifest.size + 1024 * 1024) {
            throw new SelfUpdateError(502, "size_mismatch", "更新包体积超出清单声明，已中止。");
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            await new Promise<void>((resolveDrain) => out.once("drain", resolveDrain));
          }
          const now = Date.now();
          if (now - lastEmitAt >= 250 || downloadedBytes >= manifest.size) {
            lastEmitAt = now;
            const percent = Math.min(99, Math.round((downloadedBytes / manifest.size) * 100));
            progress = { stage: "正在下载更新包...", percent, downloadedBytes, totalBytes: manifest.size };
            emit();
          }
        }
      } finally {
        await new Promise<void>((resolveEnd, rejectEnd) => {
          out.on("error", rejectEnd);
          out.end(() => resolveEnd());
        });
      }

      // 2. Verify size & SHA-256
      phase = "verifying";
      progress = { stage: "正在校验文件完整性（SHA-256）...", percent: 100, downloadedBytes, totalBytes: manifest.size };
      emit();

      const actualSha = hash.digest("hex");
      if (downloadedBytes !== manifest.size) {
        throw new SelfUpdateError(502, "size_mismatch", `更新包大小不匹配（期望 ${manifest.size}，实际 ${downloadedBytes}）。`);
      }
      if (actualSha !== manifest.sha256.toLowerCase()) {
        throw new SelfUpdateError(502, "sha256_mismatch", "更新包 SHA-256 校验失败，已丢弃。");
      }
      await withFsRetry(() => renameSync(archiveTmp, archivePath));

      // 3. Extract tarball (uses native Win10+ tar.exe / POSIX tar)
      phase = "extracting";
      progress = { stage: "正在解压新版本程序文件..." };
      emit();

      const tarResult = await runSubprocess("tar", ["-xzf", archivePath, "-C", unpackDir], {
        cwd: stagingRoot,
        timeoutMs: 120_000,
      });
      if (tarResult.code !== 0) {
        throw new SelfUpdateError(500, "extract_failed", `解压更新包失败：${tarResult.stderr.trim() || `exit ${tarResult.code}`}`);
      }

      const pkgRoot = existsSync(join(unpackDir, "package", "package.json"))
        ? join(unpackDir, "package")
        : unpackDir;
      for (const rel of REQUIRED_APP_FILES) {
        if (!existsSync(join(pkgRoot, rel))) {
          throw new SelfUpdateError(502, "corrupt_package", `更新包缺少关键文件：${rel}`);
        }
      }

      const extractedPkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
        version?: string;
        dependencies?: Record<string, string>;
      };
      if (extractedPkg.version !== manifest.version) {
        throw new SelfUpdateError(502, "version_mismatch", `更新包内版本号（${extractedPkg.version ?? "未知"}）与清单（${manifest.version}）不一致。`);
      }
      const actualDepsHash = computeDepsHash(extractedPkg.dependencies);
      if (actualDepsHash !== manifest.depsHash.toLowerCase()) {
        throw new SelfUpdateError(502, "deps_hash_mismatch", "更新包依赖指纹与签名清单不一致，已拒绝安装。");
      }

      // 4. Prepare shared deps/<depsHash>/node_modules (reuses existing immediately when unchanged)
      const sharedNodeModules = await ensureDeps(launcherRoot, actualDepsHash, join(pkgRoot, "package.json"));
      await linkSharedNodeModules(sharedNodeModules, join(pkgRoot, "node_modules"));

      // 5. Move into immutable app/<version>/ directory (never touches running app/<currentVersion>/)
      const appsRoot = join(launcherRoot, "app");
      mkdirSync(appsRoot, { recursive: true });
      const targetAppDir = join(appsRoot, manifest.version);
      if (existsSync(targetAppDir)) {
        await safeRemoveAppDir(targetAppDir);
      }
      await withFsRetry(() => renameSync(pkgRoot, targetAppDir));

      // Cleanup staging
      await withFsRetry(() => rmSync(stagingRoot, { recursive: true, force: true })).catch(() => {});

      // 6. If waiting for idle, hold switch until all bots finish
      const triggerSwitch = async () => {
        if (waitingIdleCancel || disposed) {
          applyInFlight = false;
          phase = verifiedManifest && isUpdate(verifiedManifest) ? "available" : "idle";
          progress = undefined;
          emit();
          return;
        }
        const pendingPath = join(launcherRoot, "pending-update.json");
        await atomicWriteJson(pendingPath, {
          targetVersion: manifest.version,
          targetBuild: manifest.build,
          targetDepsHash: actualDepsHash,
          fromVersion: currentVersion,
          fromBuild: currentBuild,
          stagedAt: new Date().toISOString(),
        });
        phase = "restarting";
        progress = { stage: "更新已就绪，正在安全重启应用..." };
        emit();
        setTimeout(() => {
          options.requestRestart();
        }, 350).unref?.();
      };

      if (waitForIdle && options.getBusyBots().length > 0) {
        phase = "waiting-idle";
        progress = { stage: "更新包已准备就绪，等待当前机器人完成工作后自动重启更新..." };
        emit();
        waitingIdleTimer = setInterval(() => {
          if (waitingIdleCancel || disposed) {
            clearWaitingIdle();
            applyInFlight = false;
            phase = verifiedManifest && isUpdate(verifiedManifest) ? "available" : "idle";
            progress = undefined;
            emit();
            return;
          }
          if (options.getBusyBots().length === 0) {
            clearWaitingIdle();
            void triggerSwitch().catch((err) => {
              applyInFlight = false;
              phase = "error";
              errorMessage = err instanceof Error ? err.message : "触发重启失败。";
              progress = undefined;
              emit();
            });
          }
        }, 2_000);
        waitingIdleTimer.unref?.();
        return;
      }

      await triggerSwitch();
    } catch (error) {
      await withFsRetry(() => rmSync(stagingRoot, { recursive: true, force: true })).catch(() => {});
      applyInFlight = false;
      clearWaitingIdle();
      if (error instanceof SelfUpdateError && error.code === "cancelled") {
        phase = verifiedManifest && isUpdate(verifiedManifest) ? "available" : "idle";
        progress = undefined;
        errorMessage = undefined;
        emit();
        return;
      }
      phase = "error";
      progress = undefined;
      errorMessage = error instanceof Error ? error.message : "自动更新失败。";
      emit();
    }
  }

  async function apply(applyOptions: { mode?: "now" | "when-idle" | "force" } = {}): Promise<SelfUpdateStatus> {
    const mode = applyOptions.mode ?? "now";
    if (!detected.canApply) {
      const code = detected.mode === "disabled" ? "update_disabled" : "not_launcher_managed";
      throw new SelfUpdateError(409, code, detected.modeReason ?? "当前环境不支持一键自动更新。");
    }
    if (applyInFlight) {
      if (mode === "force" && phase === "waiting-idle") {
        // User escalated from waiting-idle to force!
        clearWaitingIdle();
        if (verifiedManifest && detected.launcherRoot) {
          const pendingPath = join(detected.launcherRoot, "pending-update.json");
          await atomicWriteJson(pendingPath, {
            targetVersion: verifiedManifest.version,
            targetBuild: verifiedManifest.build,
            targetDepsHash: verifiedManifest.depsHash,
            fromVersion: currentVersion,
            fromBuild: currentBuild,
            stagedAt: new Date().toISOString(),
          });
          phase = "restarting";
          progress = { stage: "正在强制重启应用以完成更新..." };
          emit();
          setTimeout(() => {
            options.requestRestart();
          }, 350).unref?.();
          return buildStatus();
        }
      }
      throw new SelfUpdateError(409, "update_in_progress", "更新正在进行中，请稍候。");
    }

    if (!verifiedManifest || !isUpdate(verifiedManifest)) {
      await check({ force: true });
    }
    if (!verifiedManifest || !isUpdate(verifiedManifest)) {
      throw new SelfUpdateError(409, "no_update", "当前已是最新版本。");
    }
    if (!isNodeVersionSupported(verifiedManifest.minNodeVersion)) {
      throw new SelfUpdateError(409, "node_too_old", `新版本需要 Node.js >= ${verifiedManifest.minNodeVersion}。`);
    }

    const busyBots = options.getBusyBots();
    if (busyBots.length > 0 && mode === "now") {
      throw new SelfUpdateError(
        409,
        "bots_busy",
        `当前有 ${busyBots.length} 个机器人正在工作，更新会中断它们。`,
        busyBots,
      );
    }

    applyInFlight = true;
    waitingIdleCancel = false;
    errorMessage = undefined;
    const manifest = verifiedManifest;

    // Kick off async staging pipeline so HTTP request returns immediately while UI tracks progress
    void stageAndSwitch(manifest, mode === "when-idle");
    return buildStatus();
  }

  function cancel(): SelfUpdateStatus {
    if (phase === "waiting-idle" || applyInFlight) {
      waitingIdleCancel = true;
      clearWaitingIdle();
      if (phase === "waiting-idle") {
        applyInFlight = false;
        phase = verifiedManifest && isUpdate(verifiedManifest) ? "available" : "idle";
        progress = undefined;
        errorMessage = undefined;
        return emit();
      }
    }
    return buildStatus();
  }

  function startBackgroundChecks(): void {
    if (detected.mode === "disabled" || env.VITEST || env.NODE_ENV === "test") return;
    if (initialTimer || periodicTimer) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (!disposed) void check({ silent: true }).catch(() => {});
    }, INITIAL_CHECK_DELAY_MS);
    initialTimer.unref?.();

    periodicTimer = setInterval(() => {
      if (!disposed) void check({ silent: true }).catch(() => {});
    }, SELF_UPDATE_CHECK_INTERVAL_MS);
    periodicTimer.unref?.();
  }

  function dispose(): void {
    disposed = true;
    clearWaitingIdle();
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  return {
    status: buildStatus,
    check,
    apply,
    cancel,
    startBackgroundChecks,
    dispose,
  };
}
