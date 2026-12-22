import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Heart, Send, X } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import {
  showStickerToast,
  stealStickerApi,
  stickerPrimaryLabel,
  toggleStickerFavoriteApi,
  useStickers,
} from "@/state/stickers";
import { formatStickerMessageText, type StickerRecord } from "../../shared/stickers";

export function StickerLightbox({
  sticker,
  open,
  onClose,
  onSendSticker,
}: {
  sticker: StickerRecord | null;
  open: boolean;
  onClose: () => void;
  onSendSticker?: (sticker: StickerRecord) => void;
}) {
  const { packs, byId } = useStickers();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !sticker || typeof document === "undefined") return null;

  const current = byId.get(sticker.id) ?? sticker;
  const pack = packs.find((p) => p.id === current.packId);
  const label = stickerPrimaryLabel(current);
  const tag = formatStickerMessageText("", current.id);
  const isFav = Boolean(current.favorite);

  const handleToggleFavorite = async () => {
    if (busy) return;
    setBusy(true);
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
    } finally {
      setBusy(false);
    }
  };

  const handleCopyTag = async () => {
    await copyText(tag);
    showStickerToast(t("stickers.toast.copiedTag", { tag }));
  };

  return createPortal(
    <div
      className="doro-sticker-modal-backdrop"
      data-testid="sticker-lightbox"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("stickers.lightbox.title")}
        className="doro-sticker-lightbox-card"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="doro-sticker-lightbox-close"
        >
          <X size={16} />
        </button>

        <div className="doro-sticker-lightbox-stage">
          <img
            src={current.url}
            alt={label}
            className="doro-sticker-img"
          />
        </div>

        <div className="doro-sticker-lightbox-meta">
          <div className="doro-sticker-lightbox-title">
            {pack ? `${pack.name} · ${label}` : label}
          </div>
          <div className="doro-sticker-lightbox-keywords">
            {t("stickers.lightbox.keywordsLabel", {
              keywords: current.keywords?.trim() || t("stickers.lightbox.noKeywords"),
            })}
          </div>
        </div>

        <code className="doro-sticker-protocol-chip">{tag}</code>

        <div className="doro-sticker-lightbox-actions">
          <button
            type="button"
            disabled={busy}
            data-testid="sticker-lightbox-steal"
            onClick={() => void handleToggleFavorite()}
            className={isFav ? "doro-sticker-btn doro-sticker-btn-saved" : "doro-sticker-btn doro-sticker-btn-primary"}
          >
            <Heart size={14} className={isFav ? "fill-current" : undefined} />
            <span>{t(isFav ? "stickers.lightbox.saved" : "stickers.lightbox.steal")}</span>
          </button>

          {onSendSticker && (
            <button
              type="button"
              data-testid="sticker-lightbox-send"
              onClick={() => {
                onClose();
                onSendSticker(current);
              }}
              className="doro-sticker-btn"
            >
              <Send size={14} />
              <span>{t("stickers.lightbox.send")}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="sticker-lightbox-copy"
            onClick={() => void handleCopyTag()}
            className="doro-sticker-btn"
          >
            <Copy size={14} />
            <span>{t("stickers.lightbox.copyTag")}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
