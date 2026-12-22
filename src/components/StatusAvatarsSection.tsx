import { useRef } from "react";
import { ImagePlus, Loader2, Trash2 } from "lucide-react";

import type { Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  BOT_STATUS_AVATAR_HINT_KEY,
  BOT_STATUS_AVATAR_KEYS,
  BOT_STATUS_AVATAR_LABEL_KEY,
  hasConfiguredStatusAvatars,
  type BotStatusAvatarKey,
} from "@/lib/bot-status-avatar";

const STATUS_DOT_TONE: Record<BotStatusAvatarKey, string> = {
  idle: "bg-success",
  working: "bg-accent animate-pulse",
  busy: "bg-accent",
  handoff: "bg-warning animate-pulse",
  bored: "bg-ink-secondary/60",
  afk: "bg-ink-tertiary/60",
  alerting: "bg-danger animate-pulse",
};

export function BotLiveStatusBadge({
  statusKey,
  className,
}: {
  statusKey: BotStatusAvatarKey;
  className?: string;
}) {
  const label = t(BOT_STATUS_AVATAR_LABEL_KEY[statusKey]);
  return (
    <span
      data-testid="bot-live-status-badge"
      data-status-key={statusKey}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border border-hairline/60 bg-inset px-2.5 py-0.5 text-[12px] font-medium text-ink",
        className,
      )}
    >
      <span className={cn("size-2 shrink-0 rounded-full", STATUS_DOT_TONE[statusKey])} aria-hidden="true" />
      <span className="truncate">{t("botIdentity.statusAvatars.currentBadge", { status: label })}</span>
    </span>
  );
}

export function StatusAvatarsSection({
  bot,
  liveStatusKey,
  previewKey,
  busy,
  uploadingStatusKey,
  compact = false,
  onSelectPreview,
  onUpload,
  onClear,
  onClearAll,
}: {
  bot: Bot;
  liveStatusKey: BotStatusAvatarKey;
  previewKey?: BotStatusAvatarKey | null;
  busy: boolean;
  uploadingStatusKey: BotStatusAvatarKey | null;
  compact?: boolean;
  onSelectPreview?: (key: BotStatusAvatarKey | null) => void;
  onUpload: (key: BotStatusAvatarKey, file: File | undefined) => void;
  onClear: (key: BotStatusAvatarKey) => void;
  onClearAll: () => void;
}) {
  const fileInputs = useRef<Partial<Record<BotStatusAvatarKey, HTMLInputElement | null>>>({});
  const configured = hasConfiguredStatusAvatars(bot.statusAvatars);

  return (
    <div
      data-testid="bot-status-avatars-section"
      className={cn("mt-4 border-t border-hairline/40 pt-3.5", compact && "mt-3 pt-3")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
            {t("botIdentity.statusAvatars.title")}
          </span>
          <BotLiveStatusBadge statusKey={liveStatusKey} />
        </div>
        {configured && (
          <button
            type="button"
            data-testid="status-avatars-clear-all"
            disabled={busy}
            onClick={() => {
              onSelectPreview?.(null);
              onClearAll();
            }}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"
          >
            {t("botIdentity.statusAvatars.clearAll")}
          </button>
        )}
      </div>

      {!compact && (
        <p className="mt-1 text-[12px] text-ink-secondary">
          {t("botIdentity.statusAvatars.description")}
        </p>
      )}

      {previewKey && onSelectPreview && (
        <div
          data-testid="status-avatar-preview-banner"
          className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1.5 text-[12px] text-ink"
        >
          <span className="truncate">
            {t("botIdentity.statusAvatars.previewing", { status: t(BOT_STATUS_AVATAR_LABEL_KEY[previewKey]) })}
          </span>
          <button
            type="button"
            data-testid="status-avatar-exit-preview"
            onClick={() => onSelectPreview(null)}
            className="shrink-0 rounded-md px-2 py-0.5 font-medium text-accent-text hover:bg-accent/15"
          >
            {t("botIdentity.statusAvatars.exitPreview")}
          </button>
        </div>
      )}

      <div className={cn("mt-2.5 grid gap-2", compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3")}>
        {BOT_STATUS_AVATAR_KEYS.map((key) => {
          const url = bot.statusAvatars?.[key];
          const label = t(BOT_STATUS_AVATAR_LABEL_KEY[key]);
          const hint = t(BOT_STATUS_AVATAR_HINT_KEY[key]);
          const isLive = liveStatusKey === key;
          const isPreviewed = previewKey === key;
          const isUploading = uploadingStatusKey === key;

          return (
            <div
              key={key}
              data-testid={`status-avatar-slot-${key}`}
              data-configured={url ? "true" : "false"}
              data-live={isLive ? "true" : "false"}
              className={cn(
                "flex min-w-0 flex-col rounded-xl border bg-inset/70 p-2 transition-colors",
                isPreviewed
                  ? "border-accent ring-1 ring-accent-border"
                  : isLive
                    ? "border-accent/45"
                    : "border-hairline/50",
              )}
            >
              <input
                ref={(el) => {
                  fileInputs.current[key] = el;
                }}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  onUpload(key, file);
                }}
              />

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (url && onSelectPreview) {
                      onSelectPreview(isPreviewed ? null : key);
                    } else {
                      fileInputs.current[key]?.click();
                    }
                  }}
                  title={hint}
                  aria-label={url ? label : t("botIdentity.statusAvatars.upload", { status: label })}
                  className={cn(
                    "relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-raised transition-colors disabled:opacity-50",
                    url ? "border-hairline/60 hover:border-accent/50" : "border-dashed border-hairline hover:border-ink/30",
                  )}
                >
                  {isUploading ? (
                    <Loader2 size={16} className="animate-spin text-ink-secondary" />
                  ) : url ? (
                    <img
                      src={url}
                      alt={label}
                      width={44}
                      height={44}
                      decoding="async"
                      loading="lazy"
                      draggable={false}
                      className="block size-full object-cover"
                    />
                  ) : (
                    <ImagePlus size={15} className="text-ink-tertiary" />
                  )}
                </button>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1">
                    <span className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_TONE[key])} aria-hidden="true" />
                    <span className="truncate text-[12px] font-medium text-ink">{label}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-ink-secondary" title={hint}>
                    {url ? t("botIdentity.statusAvatars.configured") : t("botIdentity.statusAvatars.empty")}
                  </div>
                </div>
              </div>

              <div className="mt-2 flex items-center gap-1">
                <button
                  type="button"
                  data-testid={`status-avatar-upload-${key}`}
                  disabled={busy}
                  onClick={() => fileInputs.current[key]?.click()}
                  aria-label={
                    url
                      ? t("botIdentity.statusAvatars.replace", { status: label })
                      : t("botIdentity.statusAvatars.upload", { status: label })
                  }
                  className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md bg-control px-2 py-1 text-[11px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
                >
                  <ImagePlus size={12} aria-hidden="true" />
                  <span className="truncate">{url ? t("keys.row.replace") : t("botIdentity.uploadImage")}</span>
                </button>
                {url && (
                  <button
                    type="button"
                    data-testid={`status-avatar-clear-${key}`}
                    disabled={busy}
                    onClick={() => {
                      if (isPreviewed) onSelectPreview?.(null);
                      onClear(key);
                    }}
                    title={t("botIdentity.statusAvatars.clear", { status: label })}
                    aria-label={t("botIdentity.statusAvatars.clear", { status: label })}
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
