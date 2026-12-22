import { useState } from "react";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { useStickers } from "@/state/stickers";
import { t } from "@/lib/i18n";
import { SettingRow, SettingsLinkRow, Switch } from "./SettingsPrimitives";
import { StickerLibraryModal } from "./StickerLibraryModal";

export function StickersSettingsRow() {
  const { state, dispatch } = useStore();
  const { packs, stickers } = useStickers();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const enabled = state.config?.stickersEnabled !== false;

  const toggle = async (next: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ stickersEnabled: next }),
      });
      dispatch({ type: "configStatus", config });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingRow
        title={t("stickers.settings.globalTitle")}
        subtitle={t("stickers.settings.globalHint")}
      >
        <Switch
          checked={enabled}
          disabled={saving}
          aria-label={t("stickers.settings.globalTitle")}
          onClick={() => void toggle(!enabled)}
        />
      </SettingRow>
      {enabled && (
        <SettingsLinkRow
          title={t("stickers.library.manage")}
          value={t("stickers.library.summary", { packs: packs.length, stickers: stickers.length })}
          onClick={() => setLibraryOpen(true)}
          data={{ "data-settings-door": "stickers-library" }}
        />
      )}
      <StickerLibraryModal open={libraryOpen} onClose={() => setLibraryOpen(false)} />
    </>
  );
}
