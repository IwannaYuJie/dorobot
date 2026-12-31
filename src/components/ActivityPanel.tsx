import { useLayoutEffect, useState } from "react";
import { X } from "lucide-react";
import type { UiExtensionContext } from "../../shared/plugin-api/ui";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { t } from "@/lib/i18n";
import { useActivityPanelApi } from "@/shell/activity-api";
import { isUiExtensionAvailable } from "@/shell/catalog";
import { UiSlot, useUiCatalog } from "@/shell/slots";
import { useStoreDispatch } from "@/state/store-select";
import { useStore, type Bot } from "@/state/store";

function ActivityPanelUnavailable({
  botName,
  reason,
  onClose,
}: {
  botName: string;
  reason?: string;
  onClose: () => void;
}) {
  const { dragProps } = useCaptionChrome();
  return (
    <aside
      aria-label={t("activity.panel.aria", { name: botName })}
      data-activity-unavailable=""
      className="animate-panel-in flex h-full w-[400px] max-w-full shrink-0 flex-col border-l border-hairline/40 bg-panel max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30"
    >
      <div {...dragProps} className="flex items-center justify-between border-b border-hairline/40 px-4 py-3">
        <span className="text-[15px] font-semibold text-ink">{t("activity.panel.title")}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("activity.panel.close")}
          title={t("activity.panel.close")}
          className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={18} />
        </button>
      </div>
      <div role="alert" className="flex flex-col gap-2 px-4 py-6 text-[13px] text-ink-secondary">
        <span>{t("screenLoad.failed")}</span>
        {reason && <span className="font-mono text-[11px] text-danger">{reason}</span>}
      </div>
    </aside>
  );
}

function ActiveActivityPanel({ bot, slotContext }: { bot: Bot; slotContext?: UiExtensionContext }) {
  const { dispatch } = useStore();
  const api = useActivityPanelApi(bot);
  const [slotError, setSlotError] = useState<string | undefined>(undefined);
  const close = () => dispatch({ type: "toggleActivity", open: false });

  return (
    <UiSlot
      slot="page"
      extensionId="activity"
      context={slotContext}
      api={api}
      className="flex h-full shrink-0 max-md:contents"
      onStatusChange={(status, detail) => {
        setSlotError(status === "error" ? detail : undefined);
      }}
      fallback={<ActivityPanelUnavailable botName={bot.name} reason={slotError} onClose={close} />}
    />
  );
}

/** Shell host entry for the extracted `activity` page-slot extension; holds no activity view implementation. */
export function ActivityPanel({ bot, slotContext }: { bot: Bot; slotContext?: UiExtensionContext }) {
  const dispatch = useStoreDispatch();
  const catalog = useUiCatalog();
  const available = isUiExtensionAvailable("page", "activity", slotContext, catalog);
  useLayoutEffect(() => {
    if (catalog.status === "ready" && !available) dispatch({ type: "toggleActivity", open: false });
  }, [available, catalog.status, dispatch]);
  if (!available) return null;
  return <ActiveActivityPanel bot={bot} slotContext={slotContext} />;
}
