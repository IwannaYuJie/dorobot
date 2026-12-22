import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Clock, Heart, ImagePlus, Search, Settings2, X } from "lucide-react";
import { finishStickerUpload } from "@/state/sticker-send";
import { t } from "@/lib/i18n";
import {
  createStickerPackApi,
  filterStickersByQuery,
  showStickerToast,
  stickerPrimaryLabel,
  uploadStickersApi,
  useStickers,
} from "@/state/stickers";
import type { StickerRecord } from "../../shared/stickers";
import { StickerContextMenu } from "./StickerContextMenu";
import { StickerLightbox } from "./StickerLightbox";

const LONG_PRESS_MS = 430;
const MOVE_CANCEL_PX = 8;
const MENU_SYNC_EVENT = "doro:sticker-menu-open";

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

type TabKey = "recent" | "favorites" | string;

export function StickerPickerPanel({
  open,
  mobile,
  onClose,
  onSelectSticker,
  onOpenManage,
  anchorRef,
}: {
  open: boolean;
  mobile: boolean;
  onClose: () => void;
  onSelectSticker: (sticker: StickerRecord) => void;
  onOpenManage: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
}) {
  const instanceId = useId();
  const { enabled, packs, stickers, favoriteStickers, recentStickers } = useStickers();
  const [userTab, setUserTab] = useState<TabKey | null>(null);
  const [query, setQuery] = useState("");
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [hovered, setHovered] = useState<{ sticker: StickerRecord; left: number; top: number } | null>(null);
  const [menuState, setMenuState] = useState<{ sticker: StickerRecord; x: number; y: number } | null>(null);
  const [lightboxSticker, setLightboxSticker] = useState<StickerRecord | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);

  const activeTab: TabKey = useMemo(() => {
    if (userTab) {
      if (userTab === "recent" || userTab === "favorites") return userTab;
      if (packs.some((p) => p.id === userTab)) return userTab;
    }
    if (recentStickers.length > 0) return "recent";
    if (favoriteStickers.length > 0) return "favorites";
    if (packs.length > 0) return packs[0]!.id;
    return "recent";
  }, [userTab, packs, recentStickers.length, favoriteStickers.length]);

  const clearLongPress = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) {
      setHovered(null);
      setDragging(false);
      clearLongPress();
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (mobile) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      if ((e.target as HTMLElement | null)?.closest?.("[data-testid='sticker-ctx-menu'], [data-testid='sticker-lightbox']")) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (menuState || lightboxSticker) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, mobile, onClose, anchorRef, menuState, lightboxSticker, clearLongPress]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOtherMenuOpen = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail !== instanceId) {
        setMenuState(null);
      }
    };
    window.addEventListener(MENU_SYNC_EVENT, onOtherMenuOpen);
    return () => {
      window.removeEventListener(MENU_SYNC_EVENT, onOtherMenuOpen);
      clearLongPress();
    };
  }, [instanceId, clearLongPress]);

  const trimmedQuery = query.trim();

  const visibleStickers = useMemo(() => {
    if (trimmedQuery) {
      return filterStickersByQuery(trimmedQuery, stickers);
    }
    if (activeTab === "recent") return recentStickers;
    if (activeTab === "favorites") return favoriteStickers;
    return stickers.filter((s) => !s.archivedAt && s.packId === activeTab);
  }, [trimmedQuery, activeTab, stickers, recentStickers, favoriteStickers]);

  const sectionTitle = useMemo(() => {
    if (trimmedQuery) {
      return t("stickers.panel.searchCount", { count: visibleStickers.length });
    }
    if (activeTab === "recent") return t("stickers.panel.recentTitle");
    if (activeTab === "favorites") return t("stickers.panel.favoritesTitle");
    return packs.find((p) => p.id === activeTab)?.name ?? t("stickers.library.defaultPackName");
  }, [trimmedQuery, visibleStickers.length, activeTab, packs]);

  const handleUploadFiles = async (files: File[]) => {
    const imgs = files.filter(
      (f) => f.type.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|apng)$/i.test(f.name),
    );
    if (imgs.length === 0 || uploading) return;
    setUploading(true);
    try {
      let targetPackId =
        activeTab !== "recent" && activeTab !== "favorites"
          ? activeTab
          : packs[0]?.id;
      if (!targetPackId) {
        const created = await createStickerPackApi(t("stickers.library.defaultPackName"));
        targetPackId = created.id;
      }
      const payload = await Promise.all(
        imgs.map(async (f) => ({
          filename: f.name,
          dataBase64: await readFileAsBase64(f),
        })),
      );
      const res = await uploadStickersApi(targetPackId, payload);
      finishStickerUpload(res, panelRef.current ? onSelectSticker : undefined);
    } catch (err) {
      showStickerToast(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const openContextMenu = (sticker: StickerRecord, x: number, y: number) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(MENU_SYNC_EVENT, { detail: instanceId }));
    }
    setHovered(null);
    setMenuState({ sticker, x, y });
  };

  if (!enabled) return null;

  return (
    <>
      {open && (
        <div
          ref={panelRef}
          data-testid="sticker-picker-panel"
          data-mobile={mobile ? "true" : undefined}
          role="dialog"
          aria-label={t("stickers.quickToggle")}
          className={mobile ? "doro-sticker-panel doro-sticker-panel-mobile" : "doro-sticker-panel doro-sticker-panel-desktop"}
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer.types ?? []).includes("Files")) return;
            e.preventDefault();
            e.stopPropagation();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node)) return;
            setDragging(false);
          }}
          onDrop={handleDrop}
        >
          {dragging && (
            <div className="doro-sticker-drop-overlay" data-testid="sticker-panel-drop-overlay">
              <div className="doro-sticker-drop-card">
                <div className="doro-sticker-drop-title">{t("stickers.panel.dropTitle")}</div>
                <div className="doro-sticker-drop-hint">{t("stickers.panel.dropHint")}</div>
              </div>
            </div>
          )}

          <div className="doro-sticker-panel-search-row">
            <div className="doro-sticker-search-box">
              <Search size={13} className="shrink-0 text-ink-tertiary" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("stickers.panel.searchPlaceholder")}
                data-testid="sticker-picker-search"
                aria-label={t("stickers.panel.searchPlaceholder")}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                  aria-label={t("stickers.panel.clearSearch")}
                  className="doro-sticker-search-clear"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/apng"
              multiple
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                e.target.value = "";
                void handleUploadFiles(picked);
              }}
            />
            <button
              type="button"
              disabled={uploading}
              data-testid="sticker-picker-upload"
              className="doro-sticker-panel-mini-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus size={13} />
              <span>{uploading ? t("stickers.panel.uploading") : t("stickers.panel.uploadShort")}</span>
            </button>
          </div>

          <div className="doro-sticker-panel-body">
            <div className="doro-sticker-panel-section-title">
              <span>{sectionTitle}</span>
              <span>{visibleStickers.length}</span>
            </div>

            {visibleStickers.length === 0 ? (
              <div className="doro-sticker-panel-empty" data-testid="sticker-picker-empty">
                <div>
                  {trimmedQuery
                    ? t("stickers.panel.emptySearch")
                    : activeTab === "favorites"
                      ? t("stickers.panel.emptyFavorites")
                      : activeTab === "recent"
                        ? t("stickers.panel.emptyRecent")
                        : t("stickers.panel.emptyPack")}
                </div>
              </div>
            ) : (
              <div className="doro-sticker-grid">
                {visibleStickers.map((s) => {
                  const label = stickerPrimaryLabel(s);
                  const isAnimated = Boolean(s.animated || s.meta?.animated || s.mime === "image/gif");
                  return (
                    <button
                      key={s.id}
                      type="button"
                      data-testid={`sticker-picker-item-${s.id}`}
                      className="doro-sticker-grid-tile"
                      title={s.keywords || label}
                      aria-label={label}
                      onMouseEnter={(e) => {
                        if (mobile) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
                        const cardW = 144;
                        const cardH = 148;
                        const left = Math.min(vw - cardW - 10, Math.max(10, rect.left + rect.width / 2 - cardW / 2));
                        const top = Math.max(10, rect.top - cardH - 8);
                        setHovered({ sticker: s, left, top });
                      }}
                      onMouseLeave={() => setHovered(null)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openContextMenu(s, e.clientX, e.clientY);
                      }}
                      onPointerDown={(e) => {
                        if (e.button === 2) return;
                        longPressedRef.current = false;
                        startPosRef.current = { x: e.clientX, y: e.clientY };
                        const px = e.clientX;
                        const py = e.clientY;
                        if (timerRef.current) clearTimeout(timerRef.current);
                        timerRef.current = setTimeout(() => {
                          timerRef.current = null;
                          longPressedRef.current = true;
                          openContextMenu(s, px, py);
                        }, LONG_PRESS_MS);
                      }}
                      onPointerMove={(e) => {
                        if (!startPosRef.current) return;
                        if (
                          Math.abs(e.clientX - startPosRef.current.x) > MOVE_CANCEL_PX ||
                          Math.abs(e.clientY - startPosRef.current.y) > MOVE_CANCEL_PX
                        ) {
                          clearLongPress();
                        }
                      }}
                      onPointerUp={clearLongPress}
                      onPointerCancel={clearLongPress}
                      onClick={() => {
                        if (longPressedRef.current) {
                          longPressedRef.current = false;
                          return;
                        }
                        setHovered(null);
                        onSelectSticker(s);
                      }}
                    >
                      <img
                        src={s.thumbUrl || s.url}
                        alt={label}
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="doro-sticker-tile-img"
                      />
                      {s.favorite && (
                        <span className="doro-sticker-tile-fav" aria-hidden="true">
                          ♥
                        </span>
                      )}
                      {isAnimated && (
                        <span className="doro-sticker-tile-gif" aria-hidden="true">
                          {t("stickers.panel.animatedBadge")}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="doro-sticker-panel-tabs">
            <button
              type="button"
              data-testid="sticker-tab-recent"
              className={!trimmedQuery && activeTab === "recent" ? "doro-sticker-tab-pill active" : "doro-sticker-tab-pill"}
              onClick={() => {
                setQuery("");
                setUserTab("recent");
              }}
            >
              <Clock size={12} />
              <span>{t("stickers.panel.tabRecent")}</span>
            </button>

            <button
              type="button"
              data-testid="sticker-tab-favorites"
              className={!trimmedQuery && activeTab === "favorites" ? "doro-sticker-tab-pill active" : "doro-sticker-tab-pill"}
              onClick={() => {
                setQuery("");
                setUserTab("favorites");
              }}
            >
              <Heart size={12} className="fill-current" />
              <span>{t("stickers.panel.tabFavorites", { count: favoriteStickers.length })}</span>
            </button>

            {packs.map((pack) => (
              <button
                key={pack.id}
                type="button"
                data-testid={`sticker-tab-pack-${pack.id}`}
                className={!trimmedQuery && activeTab === pack.id ? "doro-sticker-tab-pill active" : "doro-sticker-tab-pill"}
                onClick={() => {
                  setQuery("");
                  setUserTab(pack.id);
                }}
              >
                {pack.name}
              </button>
            ))}

            <div className="flex-1" />

            <button
              type="button"
              data-testid="sticker-tab-manage"
              className="doro-sticker-tab-pill"
              onClick={() => {
                setHovered(null);
                onOpenManage();
              }}
            >
              <Settings2 size={12} />
              <span>{t("stickers.panel.tabManage")}</span>
            </button>
          </div>
        </div>
      )}

      {open && !mobile && hovered && typeof document !== "undefined" &&
        createPortal(
          <div
            data-testid="sticker-hover-preview"
            className="doro-sticker-hover-preview"
            style={{ left: `${hovered.left}px`, top: `${hovered.top}px` }}
          >
            <img
              src={hovered.sticker.url}
              alt={stickerPrimaryLabel(hovered.sticker)}
              className="doro-sticker-hover-preview-img"
            />
            <div className="doro-sticker-hover-preview-kw">
              {hovered.sticker.keywords?.trim() || stickerPrimaryLabel(hovered.sticker)}
            </div>
          </div>,
          document.body,
        )}

      <StickerContextMenu
        sticker={menuState?.sticker ?? null}
        position={menuState ? { x: menuState.x, y: menuState.y } : null}
        onClose={() => setMenuState(null)}
        onSendSticker={onSelectSticker}
        onOpenLightbox={(st) => setLightboxSticker(st)}
      />

      <StickerLightbox
        sticker={lightboxSticker}
        open={Boolean(lightboxSticker)}
        onClose={() => setLightboxSticker(null)}
        onSendSticker={onSelectSticker}
      />
    </>
  );
}
