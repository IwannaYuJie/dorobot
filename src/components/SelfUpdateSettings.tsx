import { useEffect } from "react";

import { displayVersion } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import {
  applySelfUpdate,
  cancelSelfUpdate,
  checkSelfUpdate,
  dismissBusyPrompt,
  loadSelfUpdateStatus,
  useSelfUpdate,
} from "@/lib/self-update";
import { SettingRow, SettingsGroup, SettingsRows, SettingsTag } from "./SettingsPrimitives";

const ACTIVE_PHASES = new Set(["waiting-idle", "downloading", "verifying", "extracting", "installing-deps", "restarting"]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function SelfUpdateSettings() {
  const { status, checking, applying, error, busyPrompt } = useSelfUpdate();

  useEffect(() => {
    void loadSelfUpdateStatus({ background: false });
  }, []);

  const currentVersion = displayVersion(status?.currentVersion);
  if (!status || status.mode === "disabled") {
    return (
      <p className="px-4 text-[13px] leading-5 text-ink-secondary">
        {t("settings.selfUpdate.currentTitle")} {t("settings.selfUpdate.currentLine", { version: currentVersion })}
      </p>
    );
  }
  const currentBuild = status.currentBuild;
  const phase = status?.phase ?? "idle";
  const isActive = applying || ACTIVE_PHASES.has(phase);
  const available = status?.available === true;
  const canApply = status?.canApply === true;
  const latest = status?.latest;
  const progress = status?.progress;
  const lastResult = status?.lastResult;
  const visibleError = error || (phase === "error" ? status?.error : null);

  const statusTag = phase === "restarting"
    ? t("settings.selfUpdate.tagRestarting")
    : isActive
      ? t("settings.selfUpdate.tagUpdating")
      : available
        ? t("settings.selfUpdate.badgeNew")
        : phase === "up-to-date"
          ? t("settings.selfUpdate.tagUpToDate")
          : undefined;

  const versionSubtitle = currentBuild > 0
    ? t("settings.selfUpdate.currentBuildLine", { version: currentVersion, build: String(currentBuild) })
    : t("settings.selfUpdate.currentLine", { version: currentVersion });

  return (
    <SettingsGroup
      label={t("settings.selfUpdate.title")}
      description={t("settings.selfUpdate.description")}
      block="updates"
    >
      <SettingsRows>
        <SettingRow
          title={t("settings.selfUpdate.currentTitle")}
          tag={statusTag}
          subtitle={versionSubtitle}
          message={status?.checkedAt ? t("settings.selfUpdate.lastChecked", { time: formatDate(status.checkedAt) }) : undefined}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              data-self-update-check=""
              className="ui-button"
              disabled={checking || isActive}
              onClick={() => void checkSelfUpdate()}
            >
              {checking ? t("settings.selfUpdate.checkingButton") : t("settings.selfUpdate.checkButton")}
            </button>
            {available && canApply && !isActive && (
              <button
                type="button"
                data-self-update-apply=""
                className="ui-button bg-accent text-white hover:brightness-110"
                onClick={() => void applySelfUpdate("now")}
              >
                {t("settings.selfUpdate.applyButton")}
              </button>
            )}
          </div>
        </SettingRow>

        {latest && (
          <div data-self-update-release="" className="px-4 py-3 text-[13px] leading-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-ink">
                {available
                  ? t("settings.selfUpdate.latestAvailable", { version: latest.version })
                  : t("settings.selfUpdate.latestCurrent", { version: latest.version })}
              </span>
              <span className="flex items-center gap-2 text-[12px] leading-4 text-ink-secondary">
                {latest.size > 0 && <span>{formatBytes(latest.size)}</span>}
                {latest.publishedAt && <span>{formatDate(latest.publishedAt)}</span>}
              </span>
            </div>
            {latest.notes && (
              <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg border-[0.5px] border-(--settings-edge) bg-raised p-3 font-sans text-[12px] leading-5 text-ink-secondary">
                {latest.notes}
              </pre>
            )}
          </div>
        )}

        {busyPrompt && (
          <div
            role="alert"
            data-self-update-busy-prompt=""
            className="px-4 py-3 text-[13px] leading-5"
          >
            <div className="rounded-lg border-[0.5px] border-(--settings-edge) bg-raised p-3">
              <p className="font-medium text-ink">
                {t("settings.selfUpdate.busyTitle", { count: String(busyPrompt.count) })}
              </p>
              {busyPrompt.bots.length > 0 && (
                <p className="mt-1 text-[12px] leading-4 text-ink-secondary">
                  {busyPrompt.bots.map((b) => b.name).join("、")}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-self-update-when-idle=""
                  className="ui-button bg-accent text-white hover:brightness-110"
                  onClick={() => void applySelfUpdate("when-idle")}
                >
                  {t("settings.selfUpdate.waitIdleButton")}
                </button>
                <button
                  type="button"
                  data-self-update-force=""
                  className="ui-button text-danger"
                  onClick={() => void applySelfUpdate("force")}
                >
                  {t("settings.selfUpdate.forceButton")}
                </button>
                <button
                  type="button"
                  className="ui-button"
                  onClick={dismissBusyPrompt}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          </div>
        )}

        {isActive && (
          <div data-self-update-progress="" className="px-4 py-3 text-[13px] leading-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-ink">
                {progress?.stage || (phase === "restarting" ? t("settings.selfUpdate.restartingLine") : t("settings.selfUpdate.updatingLine"))}
              </span>
              {typeof progress?.percent === "number" && (
                <span className="font-mono text-[12px] leading-4 text-ink-secondary">
                  {progress.percent}%
                  {progress.downloadedBytes && progress.totalBytes
                    ? ` (${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)})`
                    : ""}
                </span>
              )}
            </div>
            {typeof progress?.percent === "number" && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-ink/[0.08]">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
                />
              </div>
            )}
            {phase === "restarting" && (
              <p className="mt-2 text-[12px] leading-4 text-ink-secondary">
                {t("settings.selfUpdate.restartingHint")}
              </p>
            )}
            {phase === "waiting-idle" && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-self-update-force=""
                  className="ui-button text-danger"
                  onClick={() => void applySelfUpdate("force")}
                >
                  {t("settings.selfUpdate.forceButton")}
                </button>
                <button
                  type="button"
                  data-self-update-cancel=""
                  className="ui-button"
                  onClick={() => void cancelSelfUpdate()}
                >
                  {t("settings.selfUpdate.cancelWaitingButton")}
                </button>
              </div>
            )}
          </div>
        )}

        {visibleError && (
          <div role="alert" data-self-update-error="" className="px-4 py-3 text-[13px] leading-5 text-danger">
            {visibleError}
          </div>
        )}

        {lastResult && (
          <div data-self-update-last-result="" className="px-4 py-3 text-[12px] leading-4 text-ink-secondary">
            <div className="flex flex-wrap items-center gap-2">
              <SettingsTag>
                {lastResult.ok ? t("settings.selfUpdate.lastUpdatedTag") : t("settings.selfUpdate.lastRolledBackTag")}
              </SettingsTag>
              <span>
                {lastResult.ok
                  ? t("settings.selfUpdate.lastUpdatedLine", { from: lastResult.fromVersion, to: lastResult.toVersion ?? currentVersion })
                  : t("settings.selfUpdate.lastRolledBackLine", { target: lastResult.targetVersion ?? "", from: lastResult.fromVersion, reason: lastResult.reason ?? "" })}
              </span>
            </div>
          </div>
        )}

        {status && !canApply && status.modeReason && (
          <div data-self-update-mode-note="" className="px-4 py-3 text-[12px] leading-4 text-ink-secondary">
            {status.modeReason}
          </div>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
