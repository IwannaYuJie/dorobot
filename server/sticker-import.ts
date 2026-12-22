import { randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookupPromise } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { AppConfig } from "./config.ts";
import {
  createStickerFromBuffer,
  detectStickerImageFormat,
  MAX_STICKER_BYTES,
  normalizeStickerMeta,
  updateStickerKeywords,
} from "./stickers-db.ts";
import { extractZipMember, readZipDirectory, safeArchivePath, type ZipMember } from "./zip-archive.ts";
import type { StickerRecord } from "../shared/stickers.ts";

const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_RATIO = 50;
const URL_FETCH_TIMEOUT_MS = 20_000;
const MAX_URL_REDIRECTS = 3;
const BATCH_CONCURRENCY = 4;
const AUTO_TAG_BATCH_DEADLINE_MS = 60_000;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE = 0o100000;

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

const defaultDnsLookup: DnsLookupFn = (hostname, options) =>
  dnsLookupPromise(hostname, options);

const BLOCKED_IPV4_LIST = new BlockList();
// IPv4 private, loopback, link-local, CGNAT, benchmarking, documentation & reserved
BLOCKED_IPV4_LIST.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("10.0.0.0", 8, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("100.64.0.0", 10, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("172.16.0.0", 12, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("192.0.0.0", 24, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("192.0.2.0", 24, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("192.88.99.0", 24, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("192.168.0.0", 16, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("198.18.0.0", 15, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("198.51.100.0", 24, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("203.0.113.0", 24, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("224.0.0.0", 4, "ipv4");
BLOCKED_IPV4_LIST.addSubnet("240.0.0.0", 4, "ipv4");

// Keep IPv6 rules in a separate BlockList so ::ffff:0:0/96 does not match ordinary IPv4 lookups.
const BLOCKED_IPV6_LIST = new BlockList();
// IPv6 loopback, unspecified, ULA, link-local, site-local, multicast, discard, docs, 6to4, NAT64, IPv4-compat/mapped
BLOCKED_IPV6_LIST.addAddress("::", "ipv6");
BLOCKED_IPV6_LIST.addAddress("::1", "ipv6");
BLOCKED_IPV6_LIST.addSubnet("::", 96, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("::ffff:0:0", 96, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("64:ff9b::", 96, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("64:ff9b:1::", 48, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("100::", 64, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("2001:2::", 48, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("2001:db8::", 32, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("2002::", 16, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("fc00::", 7, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("fe80::", 10, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("fec0::", 10, "ipv6");
BLOCKED_IPV6_LIST.addSubnet("ff00::", 8, "ipv6");

export function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized || normalized.includes("%")) return true;
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice("::ffff:".length);
    if (isIP(tail) === 4) return isBlockedIpAddress(tail);
  }
  const version = isIP(normalized);
  if (version === 4) {
    return BLOCKED_IPV4_LIST.check(normalized, "ipv4");
  }
  if (version === 6) {
    return BLOCKED_IPV6_LIST.check(normalized, "ipv6");
  }
  return true;
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  resolveHost: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Local or private hostnames are not allowed");
  }
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    if (isBlockedIpAddress(host)) throw new Error("Private or loopback IP addresses are not allowed");
    return url;
  }
  let resolved: LookupAddress[];
  try {
    resolved = await resolveHost(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`Could not resolve host "${host}"`);
  }
  if (resolved.length === 0) {
    throw new Error(`Could not resolve host "${host}"`);
  }
  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error(`Resolved address for "${host}" is private or blocked`);
    }
  }
  return url;
}

function createGuardedNodeLookup(resolveHost: DnsLookupFn) {
  return (
    hostname: string,
    opts: { all?: boolean; family?: number },
    cb: (err: Error | null, address?: string | LookupAddress[], family?: number) => void,
  ) => {
    void resolveHost(hostname, { all: true, verbatim: true }).then(
      (addrs) => {
        const filtered = opts.family === 4 || opts.family === 6
          ? addrs.filter((a) => a.family === opts.family)
          : addrs;
        const candidates = filtered.length > 0 ? filtered : addrs;
        if (candidates.length === 0 || addrs.some((a) => isBlockedIpAddress(a.address))) {
          cb(Object.assign(new Error("Private or blocked address"), { code: "EBLOCKED" }));
          return;
        }
        if (opts.all) {
          cb(null, candidates);
        } else {
          cb(null, candidates[0]!.address, candidates[0]!.family);
        }
      },
      (err) => cb(err instanceof Error ? err : new Error(String(err))),
    );
  };
}

function decodeUrlFilename(url: URL): string {
  const raw = basename(url.pathname) || "sticker.png";
  try {
    return decodeURIComponent(raw) || "sticker.png";
  } catch {
    return raw || "sticker.png";
  }
}

async function fetchHopWithPinnedDns(
  url: URL,
  signal: AbortSignal,
  resolveHost: DnsLookupFn,
): Promise<{ status: number; location?: string; buffer?: Buffer }> {
  const reqFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  const guardedLookup = createGuardedNodeLookup(resolveHost);

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = reqFn(
      url,
      {
        method: "GET",
        agent: false,
        signal,
        lookup: guardedLookup as never,
        headers: {
          accept: "image/png,image/jpeg,image/gif,image/webp,image/*;q=0.8",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          const locHeader = res.headers.location;
          const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
          res.resume();
          if (!settled) {
            settled = true;
            resolve({ status, location });
          }
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error("Remote image request failed"));
          return;
        }
        const clRaw = res.headers["content-length"];
        const clNum = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw ?? "0");
        if (Number.isFinite(clNum) && clNum > MAX_STICKER_BYTES) {
          res.destroy();
          fail(new Error(`Remote image exceeds ${MAX_STICKER_BYTES} byte limit`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buf.byteLength;
          if (total > MAX_STICKER_BYTES) {
            res.destroy();
            fail(new Error(`Remote image exceeds ${MAX_STICKER_BYTES} byte limit`));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolve({ status, buffer: Buffer.concat(chunks) });
          }
        });
        res.on("error", (err) => fail(err));
      },
    );

    req.on("socket", (socket) => {
      socket.once("connect", () => {
        if (socket.remoteAddress && isBlockedIpAddress(socket.remoteAddress)) {
          socket.destroy(Object.assign(new Error("Private or blocked address"), { code: "EBLOCKED" }));
        }
      });
    });

    req.on("error", (err) => fail(err));
    req.end();
  });
}

export async function fetchSafeImageBuffer(
  rawUrl: string,
  fetchImpl?: typeof fetch,
  validateUrl?: (url: string) => Promise<URL>,
  resolveHost: DnsLookupFn = defaultDnsLookup,
): Promise<{ buffer: Buffer; filename: string }> {
  const validate = validateUrl ?? ((u: string) => assertSafeRemoteUrl(u, resolveHost));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Remote image request timed out")), URL_FETCH_TIMEOUT_MS);
  timer.unref?.();

  try {
    let currentUrl = await validate(rawUrl);

    if (!fetchImpl) {
      for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop += 1) {
        const result = await fetchHopWithPinnedDns(currentUrl, controller.signal, resolveHost);
        if (result.status >= 300 && result.status < 400) {
          if (!result.location || hop === MAX_URL_REDIRECTS) {
            throw new Error("Too many redirects or missing redirect location");
          }
          currentUrl = await validate(new URL(result.location, currentUrl).toString());
          continue;
        }
        const buffer = result.buffer ?? Buffer.alloc(0);
        if (!detectStickerImageFormat(buffer)) {
          throw new Error("URL did not return a valid PNG/JPG/GIF/WebP image");
        }
        return { buffer, filename: decodeUrlFilename(currentUrl) };
      }
      throw new Error("Too many redirects or missing redirect location");
    }

    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop += 1) {
      response = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: "image/png,image/jpeg,image/gif,image/webp,image/*;q=0.8" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_URL_REDIRECTS) {
          throw new Error("Too many redirects or missing redirect location");
        }
        currentUrl = await validate(new URL(location, currentUrl).toString());
        continue;
      }
      break;
    }
    if (!response || !response.ok) {
      await response?.body?.cancel().catch(() => undefined);
      throw new Error("Remote image request failed");
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_STICKER_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Remote image exceeds ${MAX_STICKER_BYTES} byte limit`);
    }
    const reader = response.body?.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_STICKER_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Remote image exceeds ${MAX_STICKER_BYTES} byte limit`);
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const ab = await response.arrayBuffer();
      if (ab.byteLength > MAX_STICKER_BYTES) throw new Error(`Remote image exceeds ${MAX_STICKER_BYTES} byte limit`);
      chunks.push(Buffer.from(ab));
    }
    const buffer = Buffer.concat(chunks);
    if (!detectStickerImageFormat(buffer)) {
      throw new Error("URL did not return a valid PNG/JPG/GIF/WebP image");
    }
    return { buffer, filename: decodeUrlFilename(currentUrl) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function importStickersFromZipBuffer(
  db: DatabaseSync,
  dataDir: string,
  packId: string,
  zipBuffer: Buffer,
): Promise<{ imported: StickerRecord[]; duplicates: number; skipped: number; errors: string[] }> {
  const workDir = mkdtempSync(join(tmpdir(), "sticker-zip-"));
  const archivePath = join(workDir, "upload.zip");
  const extractDir = join(workDir, "out");
  try {
    writeFileSync(archivePath, zipBuffer);
    mkdirSync(extractDir, { recursive: true });
    const entries = await readZipDirectory(archivePath, MAX_ZIP_ENTRIES);
    let totalUncompressed = 0;
    const imported: StickerRecord[] = [];
    let duplicates = 0;
    let skipped = 0;
    const errors: string[] = [];
    const candidates: ZipMember[] = [];

    // Pass 1: Pre-validate all entries and enforce archive-wide size/ratio limits before extracting anything.
    for (const entry of entries) {
      if (entry.name.endsWith("/")) continue;
      if (!safeArchivePath(entry.name)) {
        errors.push(`Rejected unsafe archive path: ${entry.name}`);
        skipped += 1;
        continue;
      }
      const unixType = (entry.externalAttributes >>> 16) & UNIX_TYPE_MASK;
      if (unixType !== 0 && unixType !== UNIX_REGULAR_FILE) {
        errors.push(`Rejected non-regular archive entry: ${entry.name}`);
        skipped += 1;
        continue;
      }
      if (entry.name.startsWith("__MACOSX/") || basename(entry.name).startsWith(".")) {
        skipped += 1;
        continue;
      }
      if (entry.uncompressedBytes <= 0 || entry.uncompressedBytes > MAX_STICKER_BYTES) {
        skipped += 1;
        continue;
      }
      if (
        (entry.compressedBytes === 0 && entry.uncompressedBytes > 0)
        || (entry.compressedBytes > 0 && entry.uncompressedBytes / entry.compressedBytes > MAX_ZIP_RATIO)
      ) {
        errors.push(`Rejected suspicious compression ratio: ${entry.name}`);
        skipped += 1;
        continue;
      }
      totalUncompressed += entry.uncompressedBytes;
      if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
        throw new Error("ZIP archive uncompressed content exceeds 50 MB limit");
      }
      candidates.push(entry);
    }

    const manifest = new Map<string, Record<string, unknown>>();
    const manifests = candidates.filter((entry) => entry.name === "manifest.json");
    if (manifests.length > 1) throw new Error("Duplicate manifest.json");
    const manifestEntry = manifests[0];
    if (manifestEntry) {
      if (manifestEntry.uncompressedBytes > 64 * 1024) throw new Error("manifest.json exceeds 64 KB");
      const target = join(workDir, "manifest.json");
      await extractZipMember(archivePath, manifestEntry, target, 0o600);
      const document: unknown = JSON.parse(readFileSync(target, "utf8"));
      const records = (document as { stickers?: unknown } | null)?.stickers ?? document;
      function remember(name: unknown, info: unknown) {
        if (typeof name !== "string" || !safeArchivePath(name) || !info || typeof info !== "object" || Array.isArray(info)) {
          throw new Error("Invalid sticker manifest entry");
        }
        if (manifest.has(name)) throw new Error("Duplicate sticker manifest entry");
        manifest.set(name, info as Record<string, unknown>);
      }
      if (Array.isArray(records)) {
        for (const info of records) remember(info?.path ?? info?.filename ?? info?.file, info);
      } else if (records && typeof records === "object") {
        for (const [name, info] of Object.entries(records)) remember(name, info);
      } else {
        throw new Error("Invalid sticker manifest");
      }
    }

    // Pass 2: Extract validated candidates into collision-free temp paths.
    for (let i = 0; i < candidates.length; i += 1) {
      const entry = candidates[i]!;
      if (entry === manifestEntry) continue;
      const target = join(extractDir, `${i}_${randomUUID()}`);
      try {
        await extractZipMember(archivePath, entry, target, 0o600);
        const buf = readFileSync(target);
        if (!detectStickerImageFormat(buf)) {
          skipped += 1;
          continue;
        }
        const info = manifest.get(entry.name);
        const res = createStickerFromBuffer(db, dataDir, {
          packId,
          filename: basename(entry.name),
          buffer: buf,
          keywords: typeof info?.keywords === "string" ? info.keywords : undefined,
          meta: { ...normalizeStickerMeta(info?.meta ?? info), source: "zip" },
        });
        if (res.duplicate) duplicates += 1;
        else imported.push(res.sticker);
      } catch (error) {
        errors.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        skipped += 1;
      } finally {
        try {
          if (existsSync(target)) unlinkSync(target);
        } catch {
          // ignore temp unlink cleanup errors; workDir rmSync covers it
        }
      }
    }
    return { imported, duplicates, skipped, errors };
  } finally {
    if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
  }
}

function sanitizeVisionKeywords(raw: string): string {
  let noCtrl = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    noCtrl += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return noCtrl
    .replace(/[{}#<>`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function requestSignal(outer?: AbortSignal): AbortSignal {
  const step = AbortSignal.timeout(15_000);
  return outer ? AbortSignal.any([outer, step]) : step;
}

export async function autoTagStickerWithVision(
  cfg: AppConfig,
  sticker: StickerRecord,
  buffer: Buffer,
  fetchImpl: typeof fetch = fetch,
  outerSignal?: AbortSignal,
): Promise<{ ok: true; keywords: string } | { ok: false; error: string }> {
  const b64 = buffer.toString("base64");
  const dataUri = `data:${sticker.mime};base64,${b64}`;
  const promptText =
    "Analyze this chat sticker image. Return ONLY 3 to 6 concise emotion/situation keywords separated by commas (under 40 characters total, in the most natural expressive phrasing, e.g. '叉腰得意, 傲娇邀功, happy smug'). No explanation.";

  try {
    // 1. OpenRouter
    if (cfg.openrouter?.key?.trim()) {
      const resp = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.openrouter.key.trim()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.decider?.openrouterModel?.trim() || "google/gemini-2.5-flash",
          max_tokens: 80,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          }],
        }),
        signal: requestSignal(outerSignal),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (text) return { ok: true, keywords: sanitizeVisionKeywords(text) };
      } else {
        await resp.body?.cancel().catch(() => undefined);
      }
    }

    // 2. OpenAI
    if (cfg.openai?.key?.trim()) {
      const resp = await fetchImpl("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.openai.key.trim()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          max_tokens: 80,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          }],
        }),
        signal: requestSignal(outerSignal),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (text) return { ok: true, keywords: sanitizeVisionKeywords(text) };
      } else {
        await resp.body?.cancel().catch(() => undefined);
      }
    }

    // 3. Anthropic
    if (cfg.anthropic?.key?.trim()) {
      const resp = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": cfg.anthropic.key.trim(),
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 80,
          messages: [{
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: sticker.mime, data: b64 },
              },
              { type: "text", text: promptText },
            ],
          }],
        }),
        signal: requestSignal(outerSignal),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { content?: Array<{ text?: string }> };
        const text = json.content?.[0]?.text?.trim();
        if (text) return { ok: true, keywords: sanitizeVisionKeywords(text) };
      } else {
        await resp.body?.cancel().catch(() => undefined);
      }
    }

    // 4. OpenAI-Compat
    if (cfg.openaiCompat?.key?.trim() && cfg.openaiCompat?.url?.trim()) {
      const base = cfg.openaiCompat.url.trim().replace(/\/+$/, "");
      const resp = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.openaiCompat.key.trim()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.decider?.customModel?.trim() || "gpt-4o-mini",
          max_tokens: 80,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          }],
        }),
        signal: requestSignal(outerSignal),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (text) return { ok: true, keywords: sanitizeVisionKeywords(text) };
      } else {
        await resp.body?.cancel().catch(() => undefined);
      }
    }

    return { ok: false, error: "No vision-capable model key configured or vision request failed" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function autoTagStickersBatch(
  db: DatabaseSync,
  _dataDir: string,
  cfg: AppConfig,
  stickers: readonly StickerRecord[],
  readBuffer: (sticker: StickerRecord) => Buffer | null,
): Promise<{ updated: StickerRecord[]; failed: Array<{ id: string; error: string }> }> {
  const updated: StickerRecord[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const deadlineSignal = AbortSignal.timeout(AUTO_TAG_BATCH_DEADLINE_MS);

  await runWithConcurrency(stickers, BATCH_CONCURRENCY, async (sticker) => {
    if (deadlineSignal.aborted) {
      failed.push({ id: sticker.id, error: "Auto-tag batch deadline exceeded" });
      return;
    }
    const buf = readBuffer(sticker);
    if (!buf) {
      failed.push({ id: sticker.id, error: "Sticker file missing on disk" });
      return;
    }
    const tagged = await autoTagStickerWithVision(cfg, sticker, buf, fetch, deadlineSignal);
    if (!tagged.ok) {
      failed.push({ id: sticker.id, error: tagged.error });
      return;
    }
    const saved = updateStickerKeywords(db, sticker.id, tagged.keywords);
    if (saved) updated.push(saved);
  });

  return { updated, failed };
}
