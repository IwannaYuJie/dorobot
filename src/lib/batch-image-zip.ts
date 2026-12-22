import { zipSync } from "fflate";

export const BATCH_IMAGE_MAX_COUNT = 40;
export const BATCH_IMAGE_MAX_BYTES = 80 * 1024 * 1024;
const MAX_FILENAME_CHARS = 140;

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/tiff": "tiff",
  "image/webp": "webp",
};

const KNOWN_IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "heif",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "tif",
  "tiff",
  "webp",
]);

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export interface BatchImageSource {
  src: string;
  name: string;
  downloadUrl?: string;
  downloadName?: string;
  estimatedBytes?: number;
}

export interface BatchLimitLimits {
  maxCount?: number;
  maxBytes?: number;
}

export interface BatchLimitWarning {
  exceeded: boolean;
  reason: "count" | "bytes" | "both" | null;
  count: number;
  totalBytes: number;
  batches: number;
}

export interface BatchZipProgress {
  phase: "fetching" | "packing";
  completed: number;
  total: number;
  currentName?: string;
}

export interface BatchZipSkippedItem<T extends BatchImageSource = BatchImageSource> {
  item: T;
  reason: string;
}

export interface BatchZipResult<T extends BatchImageSource = BatchImageSource> {
  downloaded: boolean;
  packedCount: number;
  totalBytes: number;
  zipBytes: number;
  zipFilename: string;
  filenames: string[];
  skipped: BatchZipSkippedItem<T>[];
}

function stripUnsafeChars(input: string): string {
  // Remove path prefixes, control characters, bidi overrides, and filesystem-illegal characters.
  const base = input.split(/[\\/]/).filter(Boolean).pop() ?? "";
  let out = "";
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    if ('<>:"/\\|?*'.includes(ch)) {
      out += "_";
      continue;
    }
    out += ch;
  }
  const cleaned = out.replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "").trim();
  if (!cleaned) return "image";
  const stem = cleaned.split(".", 1)[0] ?? "";
  return WINDOWS_RESERVED.test(stem) ? `_${cleaned}` : cleaned;
}

function extensionFromSource(sourceUrl: string | undefined): string | null {
  if (!sourceUrl) return null;
  let pathname = sourceUrl;
  try {
    pathname = decodeURIComponent(new URL(sourceUrl, "https://doro.local").pathname);
  } catch {
    pathname = sourceUrl.split(/[?#]/, 1)[0] ?? sourceUrl;
  }
  const ext = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase();
  return ext && KNOWN_IMAGE_EXTENSIONS.has(ext) ? ext : null;
}

function extensionFromMime(mime: string | null | undefined): string | null {
  if (!mime) return null;
  const mediaType = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXTENSION[mediaType] ?? null;
}

function splitStemAndExt(filename: string): { stem: string; ext: string } {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) {
    return { stem: filename, ext: "" };
  }
  const ext = filename.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) {
    return { stem: filename, ext: "" };
  }
  return { stem: filename.slice(0, dot), ext: `.${ext}` };
}

export function sanitizeZipEntryName(
  rawName: string | undefined,
  mime?: string | null,
  sourceUrl?: string,
): string {
  const base = stripUnsafeChars(rawName ?? "image");
  const { stem, ext } = splitStemAndExt(base);
  const currentExt = ext ? ext.slice(1) : null;
  const resolvedExt = extensionFromMime(mime)
    ?? (currentExt && KNOWN_IMAGE_EXTENSIONS.has(currentExt) ? currentExt : null)
    ?? extensionFromSource(sourceUrl)
    ?? currentExt
    ?? "png";
  const suffix = `.${resolvedExt}`;
  const maxStemLen = Math.max(1, MAX_FILENAME_CHARS - suffix.length);
  const trimmedStem = Array.from(stem || "image").slice(0, maxStemLen).join("").trim() || "image";
  const safeStem = WINDOWS_RESERVED.test(trimmedStem) ? `_${trimmedStem}` : trimmedStem;
  return `${safeStem}${suffix}`;
}

export function deduplicateZipFilenames(names: readonly string[]): string[] {
  const used = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const clean = stripUnsafeChars(raw);
    const { stem, ext } = splitStemAndExt(clean);
    let candidate = `${stem}${ext}`;
    let counter = 2;
    while (used.has(candidate.toLowerCase())) {
      const tag = ` (${counter})`;
      const maxStemLen = Math.max(1, MAX_FILENAME_CHARS - ext.length - tag.length);
      const slicedStem = Array.from(stem).slice(0, maxStemLen).join("");
      candidate = `${slicedStem}${tag}${ext}`;
      counter += 1;
    }
    used.add(candidate.toLowerCase());
    result.push(candidate);
  }
  return result;
}

function readEstimatedBytes(item: object): number {
  const raw = (item as { estimatedBytes?: unknown }).estimatedBytes;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function splitImageBatches<T extends object>(
  items: readonly T[],
  limits: BatchLimitLimits = {},
): T[][] {
  const maxCount = Math.max(1, limits.maxCount ?? BATCH_IMAGE_MAX_COUNT);
  const maxBytes = Math.max(1, limits.maxBytes ?? BATCH_IMAGE_MAX_BYTES);
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const itemBytes = readEstimatedBytes(item);
    const countFull = current.length >= maxCount;
    const bytesFull = current.length > 0 && itemBytes > 0 && currentBytes + itemBytes > maxBytes;
    if (countFull || bytesFull) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function detectBatchLimitWarning(
  items: readonly object[],
  totalBytesOverride?: number,
  limits: BatchLimitLimits = {},
): BatchLimitWarning {
  const maxCount = Math.max(1, limits.maxCount ?? BATCH_IMAGE_MAX_COUNT);
  const maxBytes = Math.max(1, limits.maxBytes ?? BATCH_IMAGE_MAX_BYTES);
  const count = items.length;
  const estimatedSum = items.reduce((sum, item) => sum + readEstimatedBytes(item), 0);
  const totalBytes = totalBytesOverride !== undefined ? Math.max(0, totalBytesOverride) : estimatedSum;
  const countExceeded = count > maxCount;
  const bytesExceeded = totalBytes > maxBytes;
  const reason = countExceeded && bytesExceeded
    ? "both"
    : countExceeded
      ? "count"
      : bytesExceeded
        ? "bytes"
        : null;
  const batches = Math.max(
    splitImageBatches(items, { maxCount, maxBytes }).length,
    bytesExceeded ? Math.ceil(totalBytes / maxBytes) : 0,
  );
  return {
    exceeded: reason !== null,
    reason,
    count,
    totalBytes,
    batches,
  };
}

export function buildImagesZipBlob(
  entries: readonly { filename: string; data: Uint8Array }[],
): { blob: Blob; bytes: Uint8Array<ArrayBuffer>; filenames: string[] } {
  const filenames = deduplicateZipFilenames(entries.map((entry) => entry.filename));
  const archive: Record<string, Uint8Array> = {};
  for (let index = 0; index < entries.length; index += 1) {
    archive[filenames[index]!] = entries[index]!.data;
  }
  // Images are already compressed (PNG/JPEG/WEBP/GIF); level 0 (STORE) avoids redundant CPU work and extra memory.
  const bytes = zipSync(archive, { level: 0 });
  const blob = new Blob([bytes], { type: "application/zip" });
  return { blob, bytes, filenames };
}

export function defaultImagesZipFilename(prefix = "images", now = new Date()): string {
  const safePrefix = stripUnsafeChars(prefix).replace(/\.[^.]+$/, "") || "images";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${safePrefix}-${stamp}.zip`;
}

export function formatZipByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function triggerZipDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.toLowerCase().endsWith(".zip") ? filename : `${filename}.zip`;
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Keep the object URL alive briefly so Electron / WebView / portable Windows downloads can start cleanly.
    const timer = setTimeout(() => URL.revokeObjectURL(url), 10_000);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }
}

export async function fetchAndPackImagesZip<T extends BatchImageSource>(
  items: readonly T[],
  options: {
    zipFilename?: string;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
    onProgress?: (progress: BatchZipProgress) => void;
    download?: (blob: Blob, filename: string) => void;
  } = {},
): Promise<BatchZipResult<T>> {
  const fetcher = options.fetcher ?? fetch;
  const downloader = options.download ?? triggerZipDownload;
  const zipFilename = options.zipFilename ?? defaultImagesZipFilename();
  const total = items.length;
  const entries: { filename: string; data: Uint8Array }[] = [];
  const skipped: BatchZipSkippedItem<T>[] = [];
  let totalBytes = 0;

  for (let index = 0; index < items.length; index += 1) {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const item = items[index]!;
    options.onProgress?.({
      phase: "fetching",
      completed: index,
      total,
      currentName: item.name,
    });
    const fetchUrl = item.downloadUrl || item.src;
    try {
      const response = await fetcher(fetchUrl, {
        credentials: "same-origin",
        signal: options.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        skipped.push({ item, reason: `HTTP ${response.status}` });
        continue;
      }
      const buffer = await response.arrayBuffer();
      const data = new Uint8Array(buffer);
      if (data.byteLength === 0) {
        skipped.push({ item, reason: "Empty response" });
        continue;
      }
      const mime = response.headers.get("content-type");
      const filename = sanitizeZipEntryName(item.downloadName || item.name, mime, fetchUrl);
      entries.push({ filename, data });
      totalBytes += data.byteLength;
    } catch (error) {
      if (options.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
      }
      skipped.push({
        item,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  options.onProgress?.({
    phase: "fetching",
    completed: total,
    total,
  });

  if (entries.length === 0) {
    return {
      downloaded: false,
      packedCount: 0,
      totalBytes: 0,
      zipBytes: 0,
      zipFilename,
      filenames: [],
      skipped,
    };
  }

  options.onProgress?.({
    phase: "packing",
    completed: total,
    total,
  });

  const { blob, bytes, filenames } = buildImagesZipBlob(entries);
  downloader(blob, zipFilename);

  return {
    downloaded: true,
    packedCount: entries.length,
    totalBytes,
    zipBytes: bytes.byteLength,
    zipFilename,
    filenames,
    skipped,
  };
}
