import { ArrowUpCircle } from "lucide-react";

import { displayVersion } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useSelfUpdate } from "@/lib/self-update";
import { useStore } from "@/state/store";

const ACTIVE_PHASES = new Set(["waiting-idle", "downloading", "verifying", "extracting", "installing-deps", "restarting"]);

export function SidebarUpdateButton({ iconOnly = false, className }: { iconOnly?: boolean; className?: string }) {
  const { dispatch } = useStore();
  const { status } = useSelfUpdate();

  const version = displayVersion(status?.currentVersion);
  if (!status || status.mode === "disabled") {
    return iconOnly ? null : (
      <span data-sidebar-version="" className={cn("block min-w-0 whitespace-normal text-balance rounded-lg px-2 py-1 font-mono text-[12px] leading-4 text-ink-tertiary", className)}>
        v{version}
      </span>
    );
  }
  const available = status.available;
  const active = Boolean(status && ACTIVE_PHASES.has(status.phase));

  const openUpdates = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "updates" });
  };

  if (iconOnly) {
    return (
      <button
        type="button"
        data-sidebar-update-button=""
        onClick={openUpdates}
        title={available ? t("settings.selfUpdate.sidebarNewTitle", { version: status?.latest?.version ?? "" }) : `v${version} · ${t("settings.selfUpdate.checkButton")}`}
        aria-label={available ? t("settings.selfUpdate.sidebarNewLabel") : t("settings.selfUpdate.checkButton")}
        className={cn(
          "relative flex size-9 items-center justify-center rounded-xl text-ink-secondary transition-colors hover:bg-raised/60 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
          className,
        )}
      >
        <ArrowUpCircle size={18} strokeWidth={1.75} aria-hidden="true" />
        {(available || active) && (
          <span
            aria-hidden="true"
            data-sidebar-update-dot=""
            className={cn(
              "absolute right-1.5 top-1.5 size-2 rounded-full ring-2 ring-app",
              active ? "bg-accent animate-pulse" : "bg-danger",
            )}
          />
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      data-sidebar-update-button=""
      onClick={openUpdates}
      title={available ? t("settings.selfUpdate.sidebarNewTitle", { version: status?.latest?.version ?? "" }) : t("settings.selfUpdate.checkButton")}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 text-[12px] leading-4 text-ink-secondary transition-colors hover:bg-raised/50 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span data-sidebar-version="" className="whitespace-normal text-balance text-start font-mono text-[12px] leading-4 text-ink-tertiary">v{version}</span>
      </span>
      {active ? (
        <span className="flex shrink-0 items-center gap-1 text-[12px] font-medium leading-4 text-accent">
          <span aria-hidden="true" data-sidebar-update-dot="" className="size-2 shrink-0 rounded-full bg-accent animate-pulse" />
          <span>{status?.phase === "waiting-idle" ? t("settings.selfUpdate.sidebarWaiting") : t("settings.selfUpdate.sidebarUpdating")}</span>
        </span>
      ) : available ? (
        <span className="flex shrink-0 items-center gap-1 text-[12px] font-medium leading-4 text-danger">
          <span aria-hidden="true" data-sidebar-update-dot="" className="size-2 shrink-0 rounded-full bg-danger" />
          <span>{t("settings.selfUpdate.badgeNew")}</span>
        </span>
      ) : (
        <span className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{t("settings.selfUpdate.checkShort")}</span>
      )}
    </button>
  );
}
