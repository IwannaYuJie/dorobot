import { memo, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { useStickerById, useStickersEnabled, useStickersLoaded } from "@/state/stickers";

export const StickerInline = memo(function StickerInline({
  id,
  stickersEnabled = true,
}: {
  id: string;
  stickersEnabled?: boolean;
}) {
  const globalEnabled = useStickersEnabled();
  const loaded = useStickersLoaded();
  const sticker = useStickerById(id);
  const [zoomOpen, setZoomOpen] = useState(false);

  if (!stickersEnabled || !globalEnabled) {
    return null;
  }
  if (!loaded) {
    return (
      <span
        aria-hidden="true"
        data-testid={`sticker-placeholder-${id}`}
        className="my-1 inline-block h-[148px] w-[148px] animate-pulse rounded-2xl bg-raised/40 align-middle"
      />
    );
  }
  if (!sticker) {
    return null;
  }

  const label = sticker.keywords || sticker.filename;

  return (
    <>
      <span className="my-1 inline-flex items-center align-middle">
        <button
          type="button"
          onClick={() => setZoomOpen(true)}
          title={label}
          aria-label={label}
          data-testid={`sticker-inline-${sticker.id}`}
          className="group relative inline-flex cursor-pointer items-center justify-center rounded-2xl bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
        >
          <img
            src={sticker.url}
            alt={label}
            loading="lazy"
            decoding="async"
            className="doro-sticker-img block max-h-[148px] max-w-[148px] rounded-2xl object-contain transition-transform duration-150 group-hover:scale-[1.03]"
          />
        </button>
      </span>
      {zoomOpen && typeof document !== "undefined" && createPortal(
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onMouseDown={(e) => e.target === e.currentTarget && setZoomOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={label}
            className="relative flex max-w-md flex-col items-center gap-3 rounded-2xl border border-hairline bg-card p-5 shadow-2xl"
          >
            <button
              type="button"
              onClick={() => setZoomOpen(false)}
              aria-label={t("common.close")}
              className="absolute right-3 top-3 rounded-lg p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <X size={16} />
            </button>
            <img
              src={sticker.url}
              alt={label}
              className="doro-sticker-img max-h-[320px] max-w-[320px] rounded-2xl object-contain"
            />
            {sticker.keywords && (
              <div className="text-center text-[13px] text-ink-secondary">{sticker.keywords}</div>
            )}
            <div className="rounded-lg bg-raised px-2 py-0.5 font-mono text-[11px] text-ink-secondary">
              {`{{sticker:${sticker.id}}}`}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
});
