import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Eye, Heart, HeartOff, PlusCircle, Sparkles } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import {
  recordStickerUsageApi,
  showStickerToast,
  stealStickerApi,
  toggleStickerFavoriteApi,
  useStickers,
} from "@/state/stickers";
import { formatStickerMessageText, type StickerRecord } from "../../shared/stickers";

const FALLBACK_MENU_W = 204;
const FALLBACK_MENU_H = 224;

export function clampMenuPosition(
  clientX: number,
  clientY: number,
  menuW = FALLBACK_MENU_W,
  menuH = FALLBACK_MENU_H,
  viewportW = typeof window !== "undefined" ? window.innerWidth : 1024,
  viewportH = typeof window !== "undefined" ? window.innerHeight : 768,
): { left: number; top: number } {
  const pad = 8;
  const maxLeft = Math.max(pad, viewportW - menuW - pad);
  const maxTop = Math.max(pad, viewportH - menuH - pad);
  return {
    left: Math.min(maxLeft, Math.max(pad, clientX)),
    top: Math.min(maxTop, Math.max(pad, clientY)),
  };
}

export function StickerContextMenu({
  sticker,
  position,
  onClose,
  onSendSticker,
  onOpenLightbox,
}: {
  sticker: StickerRecord | null;
  position: { x: number; y: number } | null;
  onClose: () => void;
  onSendSticker?: (sticker: StickerRecord) => void;
  onOpenLightbox?: (sticker: StickerRecord) => void;
}) {
  const { byId } = useStickers();
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>(() =>
    position ? clampMenuPosition(position.x, position.y) : { left: 8, top: 8 },
  );

  useLayoutEffect(() => {
    if (!position) return;
    const rect = menuRef.current?.getBoundingClientRect();
    setCoords(
      clampMenuPosition(
        position.x,
        position.y,
        rect?.width || FALLBACK_MENU_W,
        rect?.height || FALLBACK_MENU_H,
      ),
    );
  }, [position]);

  useEffect(() => {
    if (!position || !sticker) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onScrollOrResize = () => onClose();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [position, sticker, onClose]);

  if (!position || !sticker || typeof document === "undefined") return null;

  const current = byId.get(sticker.id) ?? sticker;
  const isFav = Boolean(current.favorite);
  const tag = formatStickerMessageText("", current.id);

  const handleStealOrUnfavorite = async () => {
    onClose();
    try {
      if (isFav) {
        await toggleStickerFavoriteApi(current.id, false);
        showStickerToast(t("stickers.toast.unfavorited"));
      } else {
        await stealStickerApi({ stickerId: current.id });
        showStickerToast(t("stickers.toast.stolen"));
      }
    } catch (err) {
      showStickerToast(err instanceof Error ? err.message : t("stickers.saveFailed"));
    }
  };

  const handlePinRecent = async () => {
    onClose();
    await recordStickerUsageApi(current.id);
    showStickerToast(t("stickers.toast.pinnedRecent"));
  };

  const handlePlusOne = () => {
    onClose();
    onSendSticker?.(current);
  };

  const handleViewLarge = () => {
    onClose();
    onOpenLightbox?.(current);
  };

  const handleCopyTag = async () => {
    onClose();
    await copyText(tag);
    showStickerToast(t("stickers.toast.copiedTag", { tag }));
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("stickers.menu.ariaLabel")}
      data-testid="sticker-ctx-menu"
      className="doro-sticker-ctx-menu"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        data-testid="sticker-ctx-steal"
        className="doro-sticker-ctx-item doro-sticker-ctx-highlight"
        onClick={() => void handleStealOrUnfavorite()}
      >
        <span className="doro-sticker-ctx-item-label">
          {isFav ? <HeartOff size={14} /> : <Heart size={14} />}
          <span>{t(isFav ? "stickers.menu.unfavorite" : "stickers.menu.steal")}</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="sticker-ctx-pin"
        className="doro-sticker-ctx-item"
        onClick={() => void handlePinRecent()}
      >
        <span className="doro-sticker-ctx-item-label">
          <Sparkles size={14} />
          <span>{t("stickers.menu.pinRecent")}</span>
        </span>
      </button>

      {onSendSticker && (
        <button
          type="button"
          role="menuitem"
          data-testid="sticker-ctx-plusone"
          className="doro-sticker-ctx-item"
          onClick={handlePlusOne}
        >
          <span className="doro-sticker-ctx-item-label">
            <PlusCircle size={14} />
            <span>{t("stickers.menu.plusOne")}</span>
          </span>
        </button>
      )}

      <div className="doro-sticker-ctx-divider" />

      <button
        type="button"
        role="menuitem"
        data-testid="sticker-ctx-zoom"
        className="doro-sticker-ctx-item"
        onClick={handleViewLarge}
      >
        <span className="doro-sticker-ctx-item-label">
          <Eye size={14} />
          <span>{t("stickers.menu.viewLarge")}</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="sticker-ctx-copy"
        className="doro-sticker-ctx-item"
        onClick={() => void handleCopyTag()}
      >
        <span className="doro-sticker-ctx-item-label">
          <Copy size={14} />
          <span>{t("stickers.menu.copyTag")}</span>
        </span>
      </button>
    </div>,
    document.body,
  );
}
