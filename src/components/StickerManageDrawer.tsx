import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  FileArchive,
  FolderPlus,
  Heart,
  ImagePlus,
  Pencil,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { t } from "@/lib/i18n";
import {
  createStickerPackApi,
  deleteStickerApi,
  deleteStickerPackApi,
  importPresetStickersApi,
  importStickersZipApi,
  showStickerToast,
  stickerPrimaryLabel,
  toggleStickerFavoriteApi,
  updateStickerApi,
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

export function StickerManageDrawer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { packs, stickers } = useStickers();
  const [selectedPackId, setSelectedPackId] = useState<string>("");
  const [newPackName, setNewPackName] = useState("");
  const [editingPack, setEditingPack] = useState(false);
  const [packNameDraft, setPackNameDraft] = useState("");
  const [editingStickerId, setEditingStickerId] = useState<string | null>(null);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const activePack = useMemo(
    () => packs.find((p) => p.id === selectedPackId) ?? packs[0] ?? null,
    [packs, selectedPackId],
  );

  const activeStickers = useMemo(
    () =>
      activePack
        ? stickers.filter((s) => !s.archivedAt && s.packId === activePack.id)
        : stickers.filter((s) => !s.archivedAt),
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

  const ensurePackId = async (): Promise<string> => {
    if (activePack) return activePack.id;
    const created = await createStickerPackApi(t("stickers.library.defaultPackName"));
    setSelectedPackId(created.id);
    return created.id;
  };

  const handleCreatePack = async () => {
    const clean = newPackName.trim();
    if (!clean || busyLabel) return;
    setBusyLabel(t("stickers.manage.creatingPack"));
    setErrorText(null);
    try {
      const pack = await createStickerPackApi(clean);
      setNewPackName("");
      setSelectedPackId(pack.id);
      showStickerToast(t("stickers.manage.packCreated", { name: pack.name }));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleRenamePack = async () => {
    if (!activePack || busyLabel) return;
    const clean = packNameDraft.trim();
    if (!clean) return;
    setBusyLabel(t("stickers.manage.saving"));
    setErrorText(null);
    try {
      await updateStickerPackApi(activePack.id, { name: clean });
      setEditingPack(false);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleDeletePack = async () => {
    if (!activePack || busyLabel) return;
    setBusyLabel(t("stickers.manage.deleting"));
    setErrorText(null);
    try {
      await deleteStickerPackApi(activePack.id);
      setEditingPack(false);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleUploadImages = async (files: File[]) => {
    const imgs = files.filter(
      (f) => f.type.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|apng)$/i.test(f.name),
    );
    if (imgs.length === 0 || busyLabel) return;
    setBusyLabel(t("stickers.library.uploading"));
    setErrorText(null);
    try {
      const packId = await ensurePackId();
      const payload = await Promise.all(
        imgs.map(async (f) => ({
          filename: f.name,
          dataBase64: await readFileAsBase64(f),
        })),
      );
      const res = await uploadStickersApi(packId, payload);
      showStickerToast(t("stickers.library.importedSummary", { count: res.imported.length }));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleUploadZip = async (file: File) => {
    if (busyLabel) return;
    setBusyLabel(t("stickers.library.uploading"));
    setErrorText(null);
    try {
      const packId = await ensurePackId();
      const base64 = await readFileAsBase64(file);
      const res = await importStickersZipApi(packId, base64);
      showStickerToast(t("stickers.library.importedSummary", { count: res.imported.length }));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleImportPreset = async () => {
    if (busyLabel) return;
    setBusyLabel(t("stickers.library.importingPreset"));
    setErrorText(null);
    try {
      const res = await importPresetStickersApi();
      setSelectedPackId(res.pack.id);
      showStickerToast(t("stickers.library.importedSummary", { count: res.imported }));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleSaveKeywords = async (stickerId: string) => {
    setBusyLabel(t("stickers.manage.saving"));
    setErrorText(null);
    try {
      await updateStickerApi(stickerId, { keywords: keywordDraft.trim() });
      setEditingStickerId(null);
      showStickerToast(t("stickers.manage.keywordsSaved"));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setBusyLabel(null);
    }
  };

  const handleDrop = async (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (!files.length) return;
    const zip = files.find((f) => /\.zip$/i.test(f.name));
    if (zip) {
      await handleUploadZip(zip);
    } else {
      await handleUploadImages(files);
    }
  };

  return createPortal(
    <div
      className="doro-sticker-drawer-backdrop"
      data-testid="sticker-manage-drawer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t("stickers.manage.title")}
        className="doro-sticker-drawer-panel"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setDragging(false);
        }}
        onDrop={(e) => void handleDrop(e)}
      >
        <div className="doro-sticker-drawer-head">
          <div>
            <div className="doro-sticker-drawer-title">{t("stickers.manage.title")}</div>
            <div className="doro-sticker-drawer-subtitle">
              {t("stickers.library.summary", {
                packs: packs.length,
                stickers: stickers.filter((s) => !s.archivedAt).length,
              })}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            data-testid="sticker-manage-close"
            className="doro-sticker-drawer-close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="doro-sticker-drawer-body">
          <div className="doro-sticker-manage-row">
            <input
              type="text"
              value={newPackName}
              onChange={(e) => setNewPackName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreatePack();
                }
              }}
              placeholder={t("stickers.library.newPackPlaceholder")}
              data-testid="sticker-manage-new-pack-input"
              className="doro-sticker-manage-input"
            />
            <button
              type="button"
              onClick={() => void handleCreatePack()}
              disabled={!newPackName.trim() || Boolean(busyLabel)}
              data-testid="sticker-manage-create-pack"
              className="doro-sticker-btn doro-sticker-btn-primary"
            >
              <FolderPlus size={14} />
              <span>{t("stickers.library.createPack")}</span>
            </button>
          </div>

          {packs.length > 0 && (
            <div className="doro-sticker-manage-packs">
              {packs.map((pack) => (
                <button
                  key={pack.id}
                  type="button"
                  onClick={() => {
                    setSelectedPackId(pack.id);
                    setEditingPack(false);
                  }}
                  className={
                    pack.id === activePack?.id
                      ? "doro-sticker-pack-pill active"
                      : "doro-sticker-pack-pill"
                  }
                >
                  {pack.name}
                </button>
              ))}
            </div>
          )}

          {activePack && (
            <div className="doro-sticker-manage-packbar">
              {editingPack ? (
                <>
                  <input
                    type="text"
                    value={packNameDraft}
                    onChange={(e) => setPackNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleRenamePack();
                      }
                    }}
                    className="doro-sticker-manage-input"
                  />
                  <button
                    type="button"
                    onClick={() => void handleRenamePack()}
                    className="doro-sticker-btn doro-sticker-btn-primary"
                    aria-label={t("common.save")}
                  >
                    <Check size={14} />
                  </button>
                </>
              ) : (
                <>
                  <span className="doro-sticker-manage-packname">{activePack.name}</span>
                  <div className="doro-sticker-manage-packops">
                    <button
                      type="button"
                      onClick={() => {
                        setPackNameDraft(activePack.name);
                        setEditingPack(true);
                      }}
                      className="doro-sticker-mini-icon-btn"
                      title={t("stickers.manage.renamePack")}
                      aria-label={t("stickers.manage.renamePack")}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeletePack()}
                      className="doro-sticker-mini-icon-btn danger"
                      title={t("stickers.library.deletePack")}
                      aria-label={t("stickers.library.deletePack")}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          <div className="doro-sticker-manage-actions">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/apng"
              multiple
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                e.target.value = "";
                void handleUploadImages(picked);
              }}
            />
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => {
                const picked = e.target.files?.[0];
                e.target.value = "";
                if (picked) void handleUploadZip(picked);
              }}
            />
            <button
              type="button"
              disabled={Boolean(busyLabel)}
              onClick={() => imageInputRef.current?.click()}
              data-testid="sticker-manage-upload-btn"
              className="doro-sticker-btn"
            >
              <ImagePlus size={14} />
              <span>{t("stickers.library.uploadImages")}</span>
            </button>
            <button
              type="button"
              disabled={Boolean(busyLabel)}
              onClick={() => zipInputRef.current?.click()}
              data-testid="sticker-manage-zip-btn"
              className="doro-sticker-btn"
            >
              <FileArchive size={14} />
              <span>{t("stickers.library.importZip")}</span>
            </button>
            <button
              type="button"
              disabled={Boolean(busyLabel)}
              onClick={() => void handleImportPreset()}
              data-testid="sticker-manage-preset-btn"
              className="doro-sticker-btn"
            >
              <Sparkles size={14} />
              <span>{t("stickers.library.importPreset")}</span>
            </button>
          </div>

          {busyLabel && <div className="doro-sticker-manage-status">{busyLabel}</div>}
          {errorText && <div className="doro-sticker-manage-error">{errorText}</div>}

          <div className={dragging ? "doro-sticker-manage-list dragging" : "doro-sticker-manage-list"}>
            {activeStickers.length === 0 ? (
              <div className="doro-sticker-panel-empty">
                <div>{t("stickers.library.dropEmpty")}</div>
                <div className="doro-sticker-panel-empty-hint">{t("stickers.library.dropHint")}</div>
              </div>
            ) : (
              <>
              {visibleStickers.map((s) => {
                const isEditing = editingStickerId === s.id;
                const label = stickerPrimaryLabel(s);
                return (
                  <div key={s.id} data-testid={`sticker-manage-item-${s.id}`} className="doro-sticker-manage-row-item">
                    <img
                      src={s.thumbUrl || s.url}
                      alt={label}
                      loading="lazy"
                      decoding="async"
                      className="doro-sticker-manage-thumb"
                    />
                    <div className="doro-sticker-manage-info">
                      <div className="doro-sticker-manage-name">{label}</div>
                      {isEditing ? (
                        <div className="doro-sticker-manage-kw-edit">
                          <input
                            type="text"
                            value={keywordDraft}
                            onChange={(e) => setKeywordDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveKeywords(s.id);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingStickerId(null);
                              }
                            }}
                            placeholder={t("stickers.library.keywordsPlaceholder")}
                            data-testid={`sticker-manage-kw-input-${s.id}`}
                            className="doro-sticker-manage-input"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSaveKeywords(s.id)}
                            data-testid={`sticker-manage-kw-save-${s.id}`}
                            className="doro-sticker-mini-icon-btn accent"
                            aria-label={t("common.save")}
                          >
                            <Check size={13} />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingStickerId(s.id);
                            setKeywordDraft(s.keywords || "");
                          }}
                          data-testid={`sticker-manage-kw-btn-${s.id}`}
                          className="doro-sticker-manage-kw-text"
                          title={t("stickers.library.editKeywords")}
                        >
                          {s.keywords?.trim() || t("stickers.manage.addKeywords")}
                        </button>
                      )}
                    </div>
                    <div className="doro-sticker-manage-item-ops">
                      <button
                        type="button"
                        onClick={() => void toggleStickerFavoriteApi(s.id)}
                        aria-label={t(s.favorite ? "stickers.menu.unfavorite" : "stickers.menu.steal")}
                        className={s.favorite ? "doro-sticker-mini-icon-btn accent" : "doro-sticker-mini-icon-btn"}
                      >
                        <Heart size={13} className={s.favorite ? "fill-current" : undefined} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteStickerApi(s.id)}
                        data-testid={`sticker-manage-delete-${s.id}`}
                        aria-label={t("stickers.library.deleteSticker")}
                        className="doro-sticker-mini-icon-btn danger"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
              {remainingCount > 0 && (
                <button
                  type="button"
                  data-testid="sticker-manage-load-more"
                  onClick={() => setVisibleCount((count) => count + STICKER_PAGE_SIZE)}
                  className="doro-sticker-btn"
                  style={{ alignSelf: "center", marginTop: 4 }}
                >
                  {t("stickers.library.loadMore", { remaining: remainingCount })}
                </button>
              )}
              </>
            )}
          </div>
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export default StickerManageDrawer;
