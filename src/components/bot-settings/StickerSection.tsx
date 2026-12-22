import { useState } from "react";
import { FolderOpen, Smile } from "lucide-react";

import { t } from "@/lib/i18n";
import { useStickers } from "@/state/stickers";
import { useStore, type Bot } from "@/state/store";
import {
  STICKER_FREQUENCIES,
  type BotStickerConfig,
  type StickerFrequency,
} from "../../../shared/stickers";
import { StickerLibraryModal } from "../StickerLibraryModal";
import type { BotPatch } from "./useBotSettingsDerived";

const FREQUENCY_KEYS = {
  low: ["botSettings.stickers.freq.low", "botSettings.stickers.freq.lowHint"],
  medium: ["botSettings.stickers.freq.medium", "botSettings.stickers.freq.mediumHint"],
  high: ["botSettings.stickers.freq.high", "botSettings.stickers.freq.highHint"],
} as const satisfies Record<StickerFrequency, readonly [string, string]>;

export function StickerSection({ bot, patch }: { bot: Bot; patch: (patch: BotPatch) => void }) {
  const { state } = useStore();
  const { packs } = useStickers();
  const [libraryOpen, setLibraryOpen] = useState(false);

  if (state.config?.stickersEnabled === false) return null;

  const current: BotStickerConfig = bot.stickerConfig ?? {
    enabled: false,
    packIds: [],
    frequency: "medium",
  };

  const update = (next: Partial<BotStickerConfig>) => {
    patch({ stickerConfig: { ...current, ...next } });
  };

  const togglePack = (packId: string) => {
    const has = current.packIds.includes(packId);
    const nextPackIds = has
      ? current.packIds.filter((id) => id !== packId)
      : [...current.packIds, packId];
    update({ packIds: nextPackIds });
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-card p-4" data-sticker-settings>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-1.5 text-[15px] font-medium text-ink">
            <Smile size={16} className="text-accent" />
            <span>{t("botSettings.stickers.title")}</span>
          </div>
          <div className="mt-0.5 text-[13px] text-ink-secondary">{t("botSettings.stickers.subtitle")}</div>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
          <input
            type="checkbox"
            checked={current.enabled}
            onChange={(e) => update({ enabled: e.target.checked })}
            className="size-4 rounded border-hairline accent-accent"
          />
          <span>{current.enabled ? t("common.on") : t("common.off")}</span>
        </label>
      </div>

      {current.enabled && (
        <>
          <div>
            <div className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t("botSettings.stickers.frequency")}</div>
            <div role="radiogroup" aria-label={t("botSettings.stickers.frequency")} className="flex flex-col gap-2">
              {STICKER_FREQUENCIES.map((freq) => (
                <label key={freq} className="flex cursor-pointer items-start gap-2 text-[13px] text-ink">
                  <input
                    type="radio"
                    className="mt-1"
                    name={`sticker-freq-${bot.id}`}
                    value={freq}
                    checked={current.frequency === freq}
                    onChange={() => update({ frequency: freq })}
                  />
                  <span>
                    {t(FREQUENCY_KEYS[freq][0])}
                    <span className="block text-[12px] text-ink-secondary">{t(FREQUENCY_KEYS[freq][1])}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="border-t border-hairline/70 pt-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-ink-secondary">{t("botSettings.stickers.packs")}</span>
              <button
                type="button"
                onClick={() => setLibraryOpen(true)}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-accent hover:underline"
              >
                <FolderOpen size={13} />
                {t("stickers.library.manage")}
              </button>
            </div>
            {packs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-hairline px-3 py-2.5 text-[12px] text-ink-secondary">
                {t("botSettings.stickers.noPacks")}
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {packs.map((pack) => {
                  const selected = current.packIds.includes(pack.id);
                  return (
                    <label
                      key={pack.id}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-hairline bg-app/60 px-2.5 py-1 text-[12px] text-ink hover:border-accent/40"
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => togglePack(pack.id)}
                        className="rounded border-hairline accent-accent"
                      />
                      <span>{pack.name}</span>
                      <span className="text-[11px] text-ink-secondary">({pack.stickerCount})</span>
                    </label>
                  );
                })}
              </div>
            )}
            {packs.length > 0 && current.packIds.length === 0 && (
              <p className="mt-1.5 text-[11px] text-ink-secondary">{t("botSettings.stickers.allPacksHint")}</p>
            )}
          </div>
        </>
      )}

      <StickerLibraryModal open={libraryOpen} onClose={() => setLibraryOpen(false)} />
    </div>
  );
}
