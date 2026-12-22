import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  LoaderCircle,
  X,
} from "lucide-react";
import {
  BATCH_IMAGE_MAX_BYTES,
  BATCH_IMAGE_MAX_COUNT,
  defaultImagesZipFilename,
  detectBatchLimitWarning,
  fetchAndPackImagesZip,
  formatZipByteSize,
  splitImageBatches,
  type BatchImageSource,
  type BatchZipProgress,
  type BatchZipResult,
} from "@/lib/batch-image-zip";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export interface BatchImageItem extends BatchImageSource {
  src: string;
  name: string;
}

export interface BatchImageDownloadModalProps {
  open: boolean;
  images: readonly BatchImageItem[];
  zipBaseName?: string;
  onClose: () => void;
}

export function BatchImageDownloadModal({
  open,
  images,
  zipBaseName,
  onClose,
}: BatchImageDownloadModalProps) {
  const [selectedIndexes, setSelectedIndexes] = useState<Set<number>>(() => new Set());
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<BatchZipProgress | null>(null);
  const [result, setResult] = useState<BatchZipResult<BatchImageItem> | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setSelectedIndexes(new Set(images.map((_, index) => index)));
    setDownloading(false);
    setProgress(null);
    setResult(null);
    setErrorMessage(null);
    dialogRef.current?.focus();
  }, [open, images]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (downloading) {
        abortRef.current?.abort();
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, downloading, onClose]);

  const selectedItems = useMemo(
    () => images.filter((_, index) => selectedIndexes.has(index)),
    [images, selectedIndexes],
  );

  const batches = useMemo(() => {
    const indexed = images.map((item, index) => ({ ...item, index }));
    return splitImageBatches(indexed);
  }, [images]);

  const limitWarning = useMemo(
    () => detectBatchLimitWarning(selectedItems),
    [selectedItems],
  );

  const toggleIndex = useCallback((index: number) => {
    if (downloading) return;
    setResult(null);
    setErrorMessage(null);
    setSelectedIndexes((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, [downloading]);

  const selectAll = () => {
    if (downloading) return;
    setResult(null);
    setErrorMessage(null);
    setSelectedIndexes(new Set(images.map((_, index) => index)));
  };

  const invertSelection = () => {
    if (downloading) return;
    setResult(null);
    setErrorMessage(null);
    setSelectedIndexes((prev) => {
      const next = new Set<number>();
      images.forEach((_, index) => {
        if (!prev.has(index)) next.add(index);
      });
      return next;
    });
  };

  const clearSelection = () => {
    if (downloading) return;
    setResult(null);
    setErrorMessage(null);
    setSelectedIndexes(new Set());
  };

  const selectBatch = (batchIndex: number) => {
    if (downloading) return;
    const batch = batches[batchIndex];
    if (!batch) return;
    setResult(null);
    setErrorMessage(null);
    setSelectedIndexes(new Set(batch.map((item) => item.index)));
  };

  const handleDownload = async () => {
    if (downloading || selectedItems.length === 0) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setDownloading(true);
    setResult(null);
    setErrorMessage(null);
    setProgress({ phase: "fetching", completed: 0, total: selectedItems.length });
    try {
      const outcome = await fetchAndPackImagesZip(selectedItems, {
        zipFilename: defaultImagesZipFilename(zipBaseName || "images"),
        signal: controller.signal,
        onProgress: (next) => setProgress(next),
      });
      setResult(outcome);
      if (!outcome.downloaded) {
        setErrorMessage(t("batchImages.allFailed"));
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      abortRef.current = null;
      setDownloading(false);
    }
  };

  if (!open) return null;

  const progressPct = progress && progress.total > 0
    ? Math.round((progress.completed / progress.total) * 100)
    : 0;

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !downloading) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("batchImages.modalTitle", { count: images.length })}
        tabIndex={-1}
        data-testid="batch-image-download-modal"
        className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-hairline/50 bg-panel shadow-2xl outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline/40 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <Archive size={17} className="shrink-0 text-accent" aria-hidden="true" />
            <h2 className="truncate text-[15px] font-semibold text-ink">
              {t("batchImages.modalTitle", { count: images.length })}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => (downloading ? abortRef.current?.abort() : onClose())}
            aria-label={t("batchImages.close")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={17} />
          </button>
        </header>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline/30 bg-inset/45 px-4 py-2.5 sm:px-5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={downloading}
              onClick={selectAll}
              className="rounded-lg border border-hairline/40 bg-card px-2.5 py-1 text-[12px] text-ink hover:bg-raised disabled:opacity-50"
            >
              {t("batchImages.selectAll")}
            </button>
            <button
              type="button"
              disabled={downloading}
              onClick={invertSelection}
              className="rounded-lg border border-hairline/40 bg-card px-2.5 py-1 text-[12px] text-ink hover:bg-raised disabled:opacity-50"
            >
              {t("batchImages.invertSelection")}
            </button>
            <button
              type="button"
              disabled={downloading || selectedIndexes.size === 0}
              onClick={clearSelection}
              className="rounded-lg border border-hairline/40 bg-card px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
            >
              {t("batchImages.clearSelection")}
            </button>
          </div>
          <span className="text-[12px] font-medium tabular-nums text-ink-secondary">
            {t("batchImages.selectedCount", {
              selected: selectedIndexes.size,
              total: images.length,
            })}
          </span>
        </div>

        {(limitWarning.exceeded || batches.length > 1) && (
          <div
            className="flex shrink-0 flex-col gap-2 border-b border-warning/25 bg-warning/10 px-4 py-2.5 text-[12px] text-ink sm:px-5"
            data-testid="batch-image-limit-warning"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
              <span className="min-w-0 leading-relaxed">
                {limitWarning.reason === "bytes"
                  ? t("batchImages.limitWarningBytes", {
                      maxMb: Math.round(BATCH_IMAGE_MAX_BYTES / (1024 * 1024)),
                      totalMb: (limitWarning.totalBytes / (1024 * 1024)).toFixed(1),
                    })
                  : t("batchImages.limitWarningCount", {
                      maxCount: BATCH_IMAGE_MAX_COUNT,
                      count: selectedItems.length || images.length,
                    })}
              </span>
            </div>
            {batches.length > 1 && (
              <div className="flex flex-wrap gap-1.5 ps-5">
                {batches.map((batch, batchIndex) => {
                  const start = batch[0]!.index + 1;
                  const end = batch[batch.length - 1]!.index + 1;
                  const isActive = batch.length === selectedIndexes.size
                    && batch.every((item) => selectedIndexes.has(item.index));
                  return (
                    <button
                      key={batchIndex}
                      type="button"
                      disabled={downloading}
                      onClick={() => selectBatch(batchIndex)}
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                        isActive
                          ? "border-accent bg-accent text-accent-ink"
                          : "border-hairline/50 bg-card text-ink hover:bg-raised",
                      )}
                    >
                      {t("batchImages.batchChip", { index: batchIndex + 1, start, end })}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
          {images.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-ink-secondary">
              {t("batchImages.empty")}
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
              {images.map((item, index) => {
                const checked = selectedIndexes.has(index);
                return (
                  <button
                    key={`${item.src}:${index}`}
                    type="button"
                    disabled={downloading}
                    onClick={() => toggleIndex(index)}
                    aria-pressed={checked}
                    className={cn(
                      "group relative flex min-w-0 flex-col overflow-hidden rounded-xl border text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                      checked
                        ? "border-accent ring-1 ring-accent/50 bg-accent/[0.05]"
                        : "border-hairline/40 bg-card opacity-75 hover:opacity-100",
                    )}
                  >
                    <div className="relative aspect-[4/3] w-full overflow-hidden bg-inset">
                      <img
                        src={item.src}
                        alt={item.name}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute right-2 top-2 flex size-5 items-center justify-center rounded-full border text-white shadow-sm transition-colors",
                          checked
                            ? "border-accent bg-accent text-accent-ink"
                            : "border-white/70 bg-black/45",
                        )}
                      >
                        {checked && <Check size={12} strokeWidth={2.75} />}
                      </span>
                    </div>
                    <div className="w-full px-2 py-1.5">
                      <div className="truncate text-[11px] font-medium text-ink">
                        {item.name}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {(downloading || result || errorMessage) && (
          <div className="flex shrink-0 flex-col gap-2 border-t border-hairline/35 bg-inset/50 px-4 py-2.5 text-[12px] sm:px-5">
            {downloading && progress && (
              <div className="flex flex-col gap-1.5" role="status">
                <div className="flex items-center justify-between gap-2 text-ink-secondary">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <LoaderCircle size={13} className="shrink-0 animate-spin text-accent" />
                    <span className="truncate">
                      {progress.phase === "packing"
                        ? t("batchImages.packingProgress")
                        : t("batchImages.downloadingProgress", {
                            completed: progress.completed,
                            total: progress.total,
                          })}
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums">{progressPct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                  <div
                    className="h-full rounded-full bg-accent transition-[width]"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            {!downloading && result?.downloaded && (
              <div className="flex items-start gap-2 text-success" role="status">
                <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0">
                  {t("batchImages.doneSummary", {
                    packed: result.packedCount,
                    size: formatZipByteSize(result.zipBytes),
                    filename: result.zipFilename,
                  })}
                </span>
              </div>
            )}

            {!downloading && errorMessage && (
              <div className="text-danger" role="alert">
                {errorMessage}
              </div>
            )}

            {!downloading && result && result.skipped.length > 0 && (
              <div className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-ink">
                <div className="font-medium">
                  {t("batchImages.skippedNotice", { count: result.skipped.length })}
                </div>
                <ul className="mt-1 max-h-24 list-disc overflow-y-auto ps-4 text-[11px] text-ink-secondary">
                  {result.skipped.map((entry, idx) => (
                    <li key={idx} className="truncate">
                      {entry.item.name} ({entry.reason})
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-hairline/40 px-4 py-3 sm:px-5">
          {downloading ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="rounded-xl border border-hairline/50 bg-card px-3.5 py-2 text-[13px] font-medium text-ink hover:bg-raised"
            >
              {t("batchImages.cancel")}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-hairline/50 bg-card px-3.5 py-2 text-[13px] font-medium text-ink-secondary hover:bg-raised hover:text-ink"
              >
                {t("batchImages.close")}
              </button>
              <button
                type="button"
                disabled={selectedItems.length === 0}
                onClick={() => void handleDownload()}
                data-testid="batch-image-download-submit"
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Archive size={15} />
                {t("batchImages.downloadButton", { count: selectedItems.length })}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
