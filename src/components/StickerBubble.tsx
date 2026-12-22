import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import {
  showStickerToast,
  stealStickerApi,
  stickerPrimaryLabel,
  toggleStickerFavoriteApi,
  useStickerById,
  useStickersEnabled,
  useStickersLoaded,
} from "@/state/stickers";
import type { StickerRecord } from "../../shared/stickers";
import { StickerContextMenu } from "./StickerContextMenu";
import { StickerLightbox } from "./StickerLightbox";
import { StickerToastHost } from "./StickerToastHost";

const LONG_PRESS_MS = 430;
const MOVE_CANCEL_PX = 8;
const MENU_SYNC_EVENT = "doro:sticker-menu-open";

export const StickerBubble = memo(function StickerBubble({
  id,
  side = "bot",
  stickersEnabled = true,
  onSendSticker,
}: {
  id: string;
  side?: "user" | "bot";
  stickersEnabled?: boolean;
  onSendSticker?: (sticker: StickerRecord) => void;
}) {
  const instanceId = useId();
  const globalEnabled = useStickersEnabled();
  const loaded = useStickersLoaded();
  const sticker = useStickerById(id);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [pressing, setPressing] = useState(false);
  const [stealBusy, setStealBusy] = useState(false);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
    setPressing(false);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOtherMenuOpen = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail !== instanceId) {
        setMenuPos(null);
      }
    };
    window.addEventListener(MENU_SYNC_EVENT, onOtherMenuOpen);
    return () => {
      window.removeEventListener(MENU_SYNC_EVENT, onOtherMenuOpen);
      clearLongPress();
    };
  }, [instanceId, clearLongPress]);

  const openMenuAt = useCallback(
    (x: number, y: number) => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(MENU_SYNC_EVENT, { detail: instanceId }));
      }
      setMenuPos({ x, y });
    },
    [instanceId],
  );

  if (!stickersEnabled || !globalEnabled) {
    return null;
  }

  if (!loaded) {
    return (
      <span
        aria-hidden="true"
        data-testid={`sticker-placeholder-${id}`}
        className="doro-sticker-placeholder"
      />
    );
  }

  if (!sticker) {
    return null;
  }

  const label = stickerPrimaryLabel(sticker);
  const isFav = Boolean(sticker.favorite);
  const isAnimated = Boolean(sticker.animated || sticker.meta?.animated || sticker.mime === "image/gif");

  const handleQuickSteal = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (stealBusy) return;
    setStealBusy(true);
    try {
      if (isFav) {
        await toggleStickerFavoriteApi(sticker.id, false);
        showStickerToast(t("stickers.toast.unfavorited"));
      } else {
        await stealStickerApi({ stickerId: sticker.id });
        showStickerToast(t("stickers.toast.stolen"));
      }
    } catch (err) {
      showStickerToast(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      setStealBusy(false);
    }
  };

  const handleQuickPlusOne = (e: React.MouseEvent) => {
    e.stopPropagation();
    onSendSticker?.(sticker);
  };

  return (
    <>
      <div
        data-testid={`sticker-bubble-${sticker.id}`}
        data-side={side}
        data-pressing={pressing ? "true" : undefined}
        className="doro-sticker-bubble"
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openMenuAt(e.clientX, e.clientY);
        }}
        onPointerDown={(e) => {
          if (e.button === 2) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest("[data-sticker-quick-action]")) return;
          longPressedRef.current = false;
          startPosRef.current = { x: e.clientX, y: e.clientY };
          setPressing(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          const px = e.clientX;
          const py = e.clientY;
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setPressing(false);
            longPressedRef.current = true;
            openMenuAt(px, py);
          }, LONG_PRESS_MS);
        }}
        onPointerMove={(e) => {
          if (!startPosRef.current) return;
          const dx = Math.abs(e.clientX - startPosRef.current.x);
          const dy = Math.abs(e.clientY - startPosRef.current.y);
          if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) {
            clearLongPress();
          }
        }}
        onPointerUp={clearLongPress}
        onPointerCancel={clearLongPress}
      >
        <button
          type="button"
          className="doro-sticker-visual-btn"
          aria-label={t("stickers.bubble.ariaLabel", { label })}
          title={sticker.keywords || label}
          onClick={() => {
            if (longPressedRef.current) {
              longPressedRef.current = false;
              return;
            }
            setLightboxOpen(true);
          }}
        >
          <img
            src={sticker.url}
            alt={label}
            loading="lazy"
            decoding="async"
            draggable={false}
            className="doro-sticker-img"
          />
          {isAnimated && (
            <span className="doro-sticker-anim-tag">{t("stickers.panel.animatedBadge")}</span>
          )}
        </button>

        <div className="doro-sticker-hover-actions" data-sticker-quick-action="">
          <button
            type="button"
            disabled={stealBusy}
            data-testid={`sticker-quick-steal-${sticker.id}`}
            className={isFav ? "doro-sticker-mini-pill saved" : "doro-sticker-mini-pill"}
            onClick={(e) => void handleQuickSteal(e)}
          >
            {t(isFav ? "stickers.bubble.quickSaved" : "stickers.bubble.quickSteal")}
          </button>
          {onSendSticker && (
            <button
              type="button"
              data-testid={`sticker-quick-plusone-${sticker.id}`}
              className="doro-sticker-mini-pill"
              onClick={handleQuickPlusOne}
            >
              {t("stickers.bubble.plusOne")}
            </button>
          )}
        </div>
      </div>

      <StickerContextMenu
        sticker={sticker}
        position={menuPos}
        onClose={() => setMenuPos(null)}
        onSendSticker={onSendSticker}
        onOpenLightbox={() => setLightboxOpen(true)}
      />

      <StickerLightbox
        sticker={sticker}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        onSendSticker={onSendSticker}
      />

      <StickerToastHost />
    </>
  );
});
