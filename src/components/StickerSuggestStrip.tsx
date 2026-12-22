import { useMemo } from "react";
import { t } from "@/lib/i18n";
import { matchStickerSuggestions, stickerPrimaryLabel, useStickers } from "@/state/stickers";
import type { StickerRecord } from "../../shared/stickers";

export function StickerSuggestStrip({
  query,
  visible = true,
  onSelectSticker,
}: {
  query: string;
  visible?: boolean;
  onSelectSticker: (sticker: StickerRecord) => void;
}) {
  const { enabled, stickers } = useStickers();

  const matches = useMemo(
    () => (visible && enabled ? matchStickerSuggestions(query, stickers, 6) : []),
    [visible, enabled, query, stickers],
  );

  if (!visible || !enabled || matches.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="sticker-suggest-strip"
      aria-label={t("stickers.suggest.aria")}
      className="doro-sticker-suggest-strip"
    >
      <span className="doro-sticker-suggest-label">{t("stickers.suggest.label")}</span>
      {matches.map((sticker) => {
        const label = stickerPrimaryLabel(sticker);
        return (
          <button
            key={sticker.id}
            type="button"
            data-testid={`sticker-suggest-chip-${sticker.id}`}
            className="doro-sticker-suggest-chip"
            title={sticker.keywords || label}
            onClick={() => onSelectSticker(sticker)}
          >
            <img
              src={sticker.thumbUrl || sticker.url}
              alt={label}
              loading="lazy"
              decoding="async"
              draggable={false}
              className="doro-sticker-suggest-img"
            />
            <span className="doro-sticker-suggest-kw">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
