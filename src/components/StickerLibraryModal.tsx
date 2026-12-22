import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  FileArchive,
  FolderPlus,
  ImagePlus,
  Link2,
  Package,
  Smile,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  autoTagStickersApi,
  createStickerPackApi,
  deleteStickerApi,
  deleteStickerPackApi,
  importPresetStickersApi,
  importStickersUrlsApi,
  importStickersZipApi,
  updateStickerKeywordsApi,
  updateStickerPackApi,
  uploadStickersApi,
  useStickers,
} from "@/state/stickers";

const STICKER_PAGE_SIZE = 120;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function StickerLibraryModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { packs, stickers } = useStickers();
  const [selectedPackId, setSelectedPackId] = useState<string>("");
  const [newPackName, setNewPackName] = useState("");
  const [creatingPack, setCreatingPack] = useState(false);
  const [editingPackName, setEditingPackName] = useState(false);
  const [packNameDraft, setPackNameDraft] = useState("");
  const [urlInputOpen, setUrlInputOpen] = useState(false);
  const [urlLines, setUrlLines] = useState("");
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editingStickerId, setEditingStickerId] = useState<string | null>(null);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [visibleCount, setVisibleCount] = useState(STICKER_PAGE_SIZE);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    if (packs.length > 0 && !packs.some((p) => p.id === selectedPackId)) {
      setSelectedPackId(packs[0]!.id);
    } else if (packs.length === 0) {
      setSelectedPackId("");
    }
  }, [open, packs, selectedPackId]);

  const activePack = useMemo(
    () => packs.find((p) => p.id === selectedPackId) ?? packs[0] ?? null,
    [packs, selectedPackId],
  );

  const activeStickers = useMemo(
    () => (activePack ? stickers.filter((s) => !s.archivedAt && s.packId === activePack.id) : []),
    [stickers, activePack],
  );

  useEffect(() => {
    setVisibleCount(STICKER_PAGE_SIZE);
  }, [open, activePack?.id]);

  const visibleStickers = useMemo(
    () => activeStickers.slice(0, visibleCount),
    [activeStickers, visibleCount],
  );
  const remainingCount = Math.max(0, activeStickers.length - visibleStickers.length);

  if (!open || typeof document === "undefined") return null;

  const ensureActivePackId = async (): Promise<string> => {
    if (activePack) return activePack.id;
    const created = await createStickerPackApi(t("stickers.library.defaultPackName"));
    setSelectedPackId(created.id);
    return created.id;
  };

  const handleImportPreset = async () => {
    setBusyMessage(t("stickers.library.importingPreset"));
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await importPresetStickersApi();
      setSelectedPackId(res.pack.id);
      setStatusMessage(t("stickers.library.importedSummary", { count: res.stickers.length }));
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCreatePack = async () => {
    const name = newPackName.trim();
    if (!name || creatingPack) return;
    setCreatingPack(true);
    setErrorMessage(null);
    try {
      const pack = await createStickerPackApi(name);
      setSelectedPackId(pack.id);
      setNewPackName("");
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setCreatingPack(false);
    }
  };

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setErrorMessage(null);
    setStatusMessage(null);

    const zipFiles = files.filter((f) => f.name.toLowerCase().endsWith(".zip"));
    const imageFiles = files.filter((f) => !f.name.toLowerCase().endsWith(".zip"));

    setBusyMessage(t("stickers.library.uploading"));
    try {
      const targetPackId = await ensureActivePackId();
      let totalImported = 0;
      const errors: string[] = [];

      if (imageFiles.length > 0) {
        const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
        const validImages: File[] = [];
        for (const file of imageFiles) {
          if (file.size > MAX_IMAGE_BYTES) {
            errors.push(`${file.name}: exceeds 5 MB limit`);
          } else {
            validImages.push(file);
          }
        }
        let cursor = 0;
        const workerCount = Math.min(3, validImages.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (true) {
              const idx = cursor;
              cursor += 1;
              if (idx >= validImages.length) break;
              const file = validImages[idx]!;
              try {
                const dataBase64 = await readFileAsBase64(file);
                const res = await uploadStickersApi(targetPackId, [{ filename: file.name, dataBase64 }]);
                totalImported += res.imported.length;
                errors.push(...res.errors);
              } catch (err) {
                errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }),
        );
      }

      for (const zf of zipFiles) {
        const b64 = await readFileAsBase64(zf);
        const res = await importStickersZipApi(targetPackId, b64);
        totalImported += res.imported.length;
        errors.push(...res.errors);
      }

      if (errors.length > 0) setErrorMessage(errors.slice(0, 3).join("; "));
      setStatusMessage(t("stickers.library.importedSummary", { count: totalImported }));
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyMessage(null);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length > 0) {
      void handleFilesSelected(e.dataTransfer.files);
    }
  };

  const handleImportUrls = async () => {
    const urls = urlLines
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (urls.length === 0) return;
    setBusyMessage(t("stickers.library.fetchingUrls"));
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const targetPackId = await ensureActivePackId();
      const res = await importStickersUrlsApi(targetPackId, urls);
      if (res.errors.length > 0) setErrorMessage(res.errors.slice(0, 3).join("; "));
      setStatusMessage(t("stickers.library.importedSummary", { count: res.imported.length }));
      if (res.imported.length > 0) {
        setUrlLines("");
        setUrlInputOpen(false);
      }
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyMessage(null);
    }
  };

  const handleAutoTagPack = async () => {
    if (!activePack || activeStickers.length === 0) return;
    setBusyMessage(t("stickers.library.autoTagging"));
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await autoTagStickersApi({ packId: activePack.id });
      if (res.failed.length > 0 && res.updated.length === 0) {
        setErrorMessage(res.failed[0]!.error);
      } else {
        setStatusMessage(t("stickers.library.autoTaggedSummary", { count: res.updated.length }));
      }
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyMessage(null);
    }
  };

  const saveStickerKeywords = async (stickerId: string) => {
    const trimmed = keywordDraft.trim();
    setEditingStickerId(null);
    try {
      await updateStickerKeywordsApi(stickerId, trimmed);
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/65 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("stickers.library.title")}
        data-testid="sticker-library-modal"
        className="flex h-[85vh] max-h-[780px] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-hairline bg-card shadow-2xl"
      >
        <header className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-xl bg-accent/15 text-accent">
              <Smile size={18} />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-ink">{t("stickers.library.title")}</h2>
              <p className="text-[12px] text-ink-secondary">{t("stickers.library.subtitle")}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={Boolean(busyMessage)}
              onClick={() => void handleImportPreset()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:border-accent/45"
            >
              <Sparkles size={14} className="text-accent" />
              {t("stickers.library.importPreset")}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <X size={17} />
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Pack Sidebar */}
          <aside className="flex w-full shrink-0 flex-col border-b border-hairline bg-panel/60 p-3 sm:w-60 sm:border-b-0 sm:border-r">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-secondary">
              {t("stickers.library.packs")}
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto">
              {packs.map((pack) => (
                <button
                  key={pack.id}
                  type="button"
                  onClick={() => {
                    setSelectedPackId(pack.id);
                    setEditingPackName(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition-colors",
                    activePack?.id === pack.id
                      ? "bg-accent/15 font-medium text-ink"
                      : "text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Package size={14} className={activePack?.id === pack.id ? "text-accent" : undefined} />
                    <span className="truncate">{pack.name}</span>
                  </span>
                  <span className="shrink-0 rounded-full bg-raised px-1.5 py-0.5 text-[11px] tabular-nums text-ink-secondary">
                    {pack.stickerCount}
                  </span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-1.5 border-t border-hairline pt-3">
              <input
                value={newPackName}
                onChange={(e) => setNewPackName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleCreatePack()}
                placeholder={t("stickers.library.newPackPlaceholder")}
                className="min-w-0 flex-1 rounded-xl border border-hairline bg-inset px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none"
              />
              <button
                type="button"
                disabled={!newPackName.trim() || creatingPack}
                onClick={() => void handleCreatePack()}
                title={t("stickers.library.createPack")}
                aria-label={t("stickers.library.createPack")}
                className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-ink disabled:opacity-40"
              >
                <FolderPlus size={14} />
              </button>
            </div>
          </aside>

          {/* Main Pack Detail & Sticker Grid */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={cn(
              "flex min-w-0 flex-1 flex-col overflow-y-auto p-4 transition-colors",
              dragging && "bg-accent/5 ring-2 ring-inset ring-accent/40",
            )}
          >
            {/* Toolbar */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {activePack ? (
                  editingPackName ? (
                    <input
                      value={packNameDraft}
                      onChange={(e) => setPackNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          void updateStickerPackApi(activePack.id, { name: packNameDraft });
                          setEditingPackName(false);
                        }
                        if (e.key === "Escape") setEditingPackName(false);
                      }}
                      onBlur={() => {
                        if (packNameDraft.trim() && packNameDraft.trim() !== activePack.name) {
                          void updateStickerPackApi(activePack.id, { name: packNameDraft });
                        }
                        setEditingPackName(false);
                      }}
                      autoFocus
                      className="rounded-lg border border-focus bg-inset px-2 py-1 text-[14px] font-semibold text-ink focus:outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setPackNameDraft(activePack.name);
                        setEditingPackName(true);
                      }}
                      className="truncate text-[15px] font-semibold text-ink hover:text-accent"
                    >
                      {activePack.name}
                    </button>
                  )
                ) : (
                  <span className="text-[14px] font-medium text-ink-secondary">
                    {t("stickers.library.noPackSelected")}
                  </span>
                )}
                {activePack && (
                  <button
                    type="button"
                    onClick={() => void deleteStickerPackApi(activePack.id)}
                    title={t("stickers.library.deletePack")}
                    aria-label={t("stickers.library.deletePack")}
                    className="rounded-lg p-1 text-ink-secondary hover:bg-danger/10 hover:text-danger"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) void handleFilesSelected(e.target.files);
                    e.target.value = "";
                  }}
                />
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) void handleFilesSelected(e.target.files);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  disabled={Boolean(busyMessage)}
                  onClick={() => imageInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink disabled:opacity-50"
                >
                  <ImagePlus size={14} />
                  {t("stickers.library.uploadImages")}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyMessage)}
                  onClick={() => zipInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:border-accent/45 disabled:opacity-50"
                >
                  <FileArchive size={14} />
                  {t("stickers.library.importZip")}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyMessage)}
                  onClick={() => setUrlInputOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:border-accent/45 disabled:opacity-50"
                >
                  <Link2 size={14} />
                  {t("stickers.library.importUrls")}
                </button>
                {activeStickers.length > 0 && (
                  <button
                    type="button"
                    disabled={Boolean(busyMessage)}
                    onClick={() => void handleAutoTagPack()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-hairline bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:border-accent/45 disabled:opacity-50"
                  >
                    <Wand2 size={14} className="text-accent" />
                    {t("stickers.library.autoTag")}
                  </button>
                )}
              </div>
            </div>

            {urlInputOpen && (
              <div className="mb-3 rounded-xl border border-hairline bg-panel p-3">
                <div className="mb-1.5 text-[12px] font-medium text-ink">{t("stickers.library.urlsHint")}</div>
                <textarea
                  value={urlLines}
                  onChange={(e) => setUrlLines(e.target.value)}
                  rows={3}
                  placeholder="https://example.com/cat_happy.gif"
                  className="w-full rounded-xl border border-hairline bg-inset p-2 text-[12px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none"
                />
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setUrlInputOpen(false)}
                    className="rounded-lg px-3 py-1 text-[12px] text-ink-secondary hover:bg-raised"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={!urlLines.trim() || Boolean(busyMessage)}
                    onClick={() => void handleImportUrls()}
                    className="rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-accent-ink disabled:opacity-40"
                  >
                    {t("stickers.library.fetchUrls")}
                  </button>
                </div>
              </div>
            )}

            {(busyMessage || statusMessage || errorMessage) && (
              <div className="mb-3 space-y-1">
                {busyMessage && (
                  <div className="rounded-xl bg-accent/10 px-3 py-2 text-[12px] text-accent">{busyMessage}</div>
                )}
                {statusMessage && (
                  <div className="rounded-xl bg-success/12 px-3 py-2 text-[12px] text-success">{statusMessage}</div>
                )}
                {errorMessage && (
                  <div className="rounded-xl bg-danger/12 px-3 py-2 text-[12px] text-danger">{errorMessage}</div>
                )}
              </div>
            )}

            {activeStickers.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-hairline p-8 text-center">
                <ImagePlus size={28} className="mb-2 text-ink-secondary" />
                <div className="text-[14px] font-medium text-ink">{t("stickers.library.dropEmpty")}</div>
                <p className="mt-1 max-w-md text-[12px] text-ink-secondary">{t("stickers.library.dropHint")}</p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {visibleStickers.map((sticker) => {
                  const isEditing = editingStickerId === sticker.id;
                  return (
                    <div
                      key={sticker.id}
                      data-testid={`sticker-card-${sticker.id}`}
                      className="group relative flex flex-col rounded-2xl border border-hairline bg-panel p-2.5"
                    >
                      <button
                        type="button"
                        onClick={() => void deleteStickerApi(sticker.id)}
                        title={t("stickers.library.deleteSticker")}
                        aria-label={t("stickers.library.deleteSticker")}
                        className="absolute right-2 top-2 rounded-lg bg-card/80 p-1 text-ink-secondary opacity-0 transition-opacity hover:text-danger group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100"
                      >
                        <Trash2 size={13} />
                      </button>
                      <div className="flex h-24 items-center justify-center rounded-xl bg-app/60 p-2">
                        <img
                          src={sticker.thumbUrl || sticker.url}
                          alt={sticker.keywords || sticker.filename}
                          loading="lazy"
                          decoding="async"
                          className="doro-sticker-img max-h-20 max-w-20 rounded-xl object-contain"
                        />
                      </div>
                      <div className="mt-2">
                        {isEditing ? (
                          <input
                            value={keywordDraft}
                            onChange={(e) => setKeywordDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void saveStickerKeywords(sticker.id);
                              if (e.key === "Escape") setEditingStickerId(null);
                            }}
                            onBlur={() => void saveStickerKeywords(sticker.id)}
                            autoFocus
                            className="w-full rounded-lg border border-focus bg-inset px-2 py-1 text-[11px] text-ink focus:outline-none"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingStickerId(sticker.id);
                              setKeywordDraft(sticker.keywords);
                            }}
                            title={t("stickers.library.editKeywords")}
                            className="line-clamp-2 w-full rounded-lg px-1 py-0.5 text-left text-[11px] leading-snug text-ink hover:bg-raised"
                          >
                            {sticker.keywords || (
                              <span className="text-ink-secondary">{t("stickers.library.keywordsPlaceholder")}</span>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                </div>
                {remainingCount > 0 && (
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      data-testid="sticker-library-load-more"
                      onClick={() => setVisibleCount((count) => count + STICKER_PAGE_SIZE)}
                      className="rounded-xl border border-hairline bg-raised px-4 py-2 text-[12px] font-medium text-ink hover:border-accent/45"
                    >
                      {t("stickers.library.loadMore", { remaining: remainingCount })}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
