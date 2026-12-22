import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { rememberFailedComposerSend } from "@/lib/drafts";
import { formatStickerMessageText } from "../../shared/stickers";
import { markStickerUsedLocally, showStickerToast } from "./stickers";
import type { Action } from "./store";

type Target = { type: "send"; botId: string } | { type: "sendGroup"; groupId: string };

export function dispatchSticker(
  dispatch: (action: Action) => void,
  target: Target,
  threadId: string,
  stickerId: string,
  options: { sendId?: string; replyToId?: string; restore?: () => void; saved?: boolean } = {},
) {
  const sendId = options.sendId ?? randomUuid();
  const text = formatStickerMessageText("", stickerId);
  const draftId = target.type === "send" ? `bot:${target.botId}:${threadId}` : `group:${target.groupId}:${threadId}`;
  const label = t("stickers.bubble.ariaLabel", { label: stickerId });
  const replyToId = options.replyToId;
  showStickerToast([options.saved && t("stickers.savedFromChat"), t("widget.sending")].filter(Boolean).join(" · "));
  dispatch({
    ...target, threadId, stickerId, sendId, text, replyToId, mode: "chat",
    onSuccess(result) {
      if (result === "queued") {
        showStickerToast(t("task.queued"));
        return;
      }
      markStickerUsedLocally(stickerId);
      showStickerToast(t(options.saved ? "stickers.panel.uploadedAndSent" : "widget.sent"));
    },
    onError() {
      rememberFailedComposerSend(draftId, { sendId, threadId, stickerId, text: label, requestText: text, replyToId });
      options.restore?.();
      showStickerToast(t("composer.failed.notSent", { text: label }));
    },
  });
}

export function finishStickerUpload(
  result: Awaited<ReturnType<typeof import("./stickers").uploadStickersApi>>,
  send?: (sticker: import("../../shared/stickers").StickerRecord) => void,
) {
  const { imported, duplicates, errors } = result;
  const first = imported[0];
  if (first && send && errors.length === 0) {
    send(first);
    return;
  }
  const summary = first ? t("stickers.library.importedSummary", { count: imported.length })
    : duplicates ? t("stickers.savedFromChat") : t("stickers.saveFailed");
  showStickerToast([summary, errors[0]].filter(Boolean).join(" · "));
}
