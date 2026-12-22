import { unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  BATCH_IMAGE_MAX_BYTES,
  BATCH_IMAGE_MAX_COUNT,
  buildImagesZipBlob,
  deduplicateZipFilenames,
  detectBatchLimitWarning,
  fetchAndPackImagesZip,
  sanitizeZipEntryName,
  splitImageBatches,
} from "./batch-image-zip";

describe("batch-image-zip", () => {
  it("sanitizes unsafe filenames and Windows reserved stems", () => {
    expect(sanitizeZipEntryName("../../secret/CON.png")).toBe("_CON.png");
    expect(sanitizeZipEntryName('bad<name>:"|?*.jpg')).toBe("bad_name______.jpg");
    expect(sanitizeZipEntryName("   ...   ", "image/webp")).toBe("image.webp");
  });

  it("completes or normalizes extensions from MIME type or source URL", () => {
    expect(sanitizeZipEntryName("avatar", "image/jpeg")).toBe("avatar.jpg");
    expect(sanitizeZipEntryName("diagram", undefined, "/api/attachments/shot.webp?v=1")).toBe("diagram.webp");
    expect(sanitizeZipEntryName("spoof.exe", "image/png")).toBe("spoof.png");
    expect(sanitizeZipEntryName("fallback-no-hint")).toBe("fallback-no-hint.png");
  });

  it("deduplicates colliding filenames case-insensitively", () => {
    expect(deduplicateZipFilenames(["photo.png", "photo.png", "Photo.PNG", "banner.jpg"])).toEqual([
      "photo.png",
      "photo (2).png",
      "Photo (3).png",
      "banner.jpg",
    ]);
  });

  it("splits items into batches by count and byte limits", () => {
    const many = Array.from({ length: 85 }, (_, index) => ({ id: index }));
    const countBatches = splitImageBatches(many);
    expect(countBatches.map((batch) => batch.length)).toEqual([40, 40, 5]);

    const heavy = [
      { id: 1, estimatedBytes: 50 * 1024 * 1024 },
      { id: 2, estimatedBytes: 40 * 1024 * 1024 },
      { id: 3, estimatedBytes: 20 * 1024 * 1024 },
    ];
    const byteBatches = splitImageBatches(heavy);
    expect(byteBatches.map((batch) => batch.map((item) => item.id))).toEqual([[1], [2, 3]]);
  });

  it("detects batch limit warnings for count, bytes, or both", () => {
    const ok = detectBatchLimitWarning(Array.from({ length: 5 }, () => ({ estimatedBytes: 1024 })));
    expect(ok).toEqual({ exceeded: false, reason: null, count: 5, totalBytes: 5120, batches: 1 });

    const countWarn = detectBatchLimitWarning(
      Array.from({ length: BATCH_IMAGE_MAX_COUNT + 1 }, () => ({})),
    );
    expect(countWarn.exceeded).toBe(true);
    expect(countWarn.reason).toBe("count");
    expect(countWarn.batches).toBe(2);

    const bothWarn = detectBatchLimitWarning(
      Array.from({ length: BATCH_IMAGE_MAX_COUNT + 5 }, () => ({})),
      BATCH_IMAGE_MAX_BYTES + 1024,
    );
    expect(bothWarn.exceeded).toBe(true);
    expect(bothWarn.reason).toBe("both");
    expect(bothWarn.batches).toBe(2);
  });

  it("packs real ZIP bytes with fflate STORE level 0 that round-trip via unzipSync", () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);

    const { blob, bytes, filenames } = buildImagesZipBlob([
      { filename: "photo.png", data: pngBytes },
      { filename: "photo.png", data: jpgBytes },
    ]);

    expect(blob.type).toBe("application/zip");
    expect(filenames).toEqual(["photo.png", "photo (2).png"]);

    const extracted = unzipSync(bytes);
    expect(Object.keys(extracted)).toEqual(["photo.png", "photo (2).png"]);
    expect(extracted["photo.png"]).toEqual(pngBytes);
    expect(extracted["photo (2).png"]).toEqual(jpgBytes);
  });

  it("fetches images, skips individual failures without aborting, and reports progress", async () => {
    const png = new Uint8Array([1, 2, 3, 4]);
    const webp = new Uint8Array([9, 8, 7]);
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/ok1")) {
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.endsWith("/fail")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(webp, { status: 200, headers: { "content-type": "image/webp" } });
    }) as unknown as typeof fetch;

    const progressEvents: Array<{ phase: string; completed: number; total: number }> = [];
    let downloadedBlob: Blob | null = null;
    let downloadedName = "";

    const result = await fetchAndPackImagesZip(
      [
        { src: "/api/attachments/ok1", name: "shot" },
        { src: "/api/attachments/fail", name: "broken.png" },
        { src: "/api/attachments/ok2", name: "shot" },
      ],
      {
        zipFilename: "bundle.zip",
        fetcher,
        onProgress: (p) => progressEvents.push({ phase: p.phase, completed: p.completed, total: p.total }),
        download: (blob, filename) => {
          downloadedBlob = blob;
          downloadedName = filename;
        },
      },
    );

    expect(result.downloaded).toBe(true);
    expect(result.packedCount).toBe(2);
    expect(result.filenames).toEqual(["shot.png", "shot.webp"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.item.name).toBe("broken.png");
    expect(result.skipped[0]!.reason).toBe("HTTP 404");
    expect(downloadedName).toBe("bundle.zip");
    expect(downloadedBlob).not.toBeNull();
    expect(progressEvents[0]).toEqual({ phase: "fetching", completed: 0, total: 3 });
    expect(progressEvents[progressEvents.length - 1]).toEqual({ phase: "packing", completed: 3, total: 3 });
  });

  it("returns downloaded=false without triggering download when every image fails", async () => {
    const fetcher = vi.fn(async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
    const download = vi.fn();
    const result = await fetchAndPackImagesZip(
      [{ src: "/api/attachments/a.png", name: "a.png" }],
      { fetcher, download },
    );
    expect(result.downloaded).toBe(false);
    expect(result.packedCount).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(download).not.toHaveBeenCalled();
  });
});
