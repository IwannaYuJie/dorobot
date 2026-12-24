import { Activity, Bookmark, BookmarkCheck, Code, Copy, Download, Eye, Pencil, Pin, PinOff, RefreshCw, Reply, Square, Trash2, Volume2 } from "lucide-react";
import { downloadReplyMarkdown } from "@/lib/export-transcript";
import { copyText } from "@/lib/copy-text";
import { stripStickerTags } from "../../shared/stickers";
import { traceRootId } from "../../shared/usage-trace";
import { t } from "@/lib/i18n";
import type { ConfigStatus, Group, Message, useStore } from "@/state/store";
import { ACTION_ICON, type MessageMenuItem } from "@/components/MessageActions";
import { useSpeakAction } from "@/components/SpeakButton";

export type PinAction = { pinned: boolean; onToggle: () => void; hint?: string };
export type BookmarkMenuAction = { bookmarked: boolean; onOpen: () => void };
export type TurnTraceTarget = { id: string; at: number };

export function turnTraceTarget(
  threadId: string,
  message: Pick<Message, "role" | "turnId" | "at">,
  excluded = false,
): TurnTraceTarget | null {
  if (excluded || message.role !== "bot" || !message.turnId) return null;
  return { id: traceRootId(threadId, message.turnId), at: message.at };
}

function bookmarkMenuItem(bookmark?: BookmarkMenuAction): MessageMenuItem[] {
  if (!bookmark) return [];
  return [{
    key: "bookmark",
    icon: bookmark.bookmarked ? <BookmarkCheck {...ACTION_ICON} /> : <Bookmark {...ACTION_ICON} />,
    label: t(bookmark.bookmarked ? "bookmarks.menu.edit" : "bookmarks.menu.add"),
    onSelect: bookmark.onOpen,
  }];
}

export function replyAndCopy(onReply: () => void, text: string): MessageMenuItem[] {
  const clean = stripStickerTags(text);
  return [
    { key: "reply", icon: <Reply {...ACTION_ICON} />, label: t("chat.reply"), onSelect: onReply },
    ...(clean.trim() ? [{ key: "copy", icon: <Copy {...ACTION_ICON} />, label: t("chat.copyMessage"), onSelect: () => { void copyText(clean); } }] : []),
  ];
}

export function roomPin(group: Pick<Group, "id" | "pinnedMessageId">, message: Message, dispatch: ReturnType<typeof useStore>["dispatch"]): PinAction | undefined {
  if (window.ogb?.remoteClient?.active) return undefined;
  const pinned = group.pinnedMessageId === message.id;
  return {
    pinned,
    hint: t("room.pinHint"),
    onToggle: () => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: pinned ? "" : message.id } }),
  };
}

function pinItem(pin: PinAction | undefined): MessageMenuItem[] {
  if (!pin) return [];
  return [{
    key: "pin",
    icon: pin.pinned ? <PinOff {...ACTION_ICON} /> : <Pin {...ACTION_ICON} />,
    label: pin.pinned ? t("chat.unpinMessage") : t("chat.pinMessage"),
    title: pin.pinned ? t("chat.unpinHint") : pin.hint ?? t("chat.pinHint"),
    onSelect: pin.onToggle,
  }];
}

function idItem(messageId: string): MessageMenuItem {
  return { key: "copy-id", icon: <Copy {...ACTION_ICON} />, label: t("chat.copyMessageId"), onSelect: () => { void copyText(messageId); } };
}

export function useBotMessageMenu({
  text,
  botId,
  messageId,
  voiceId,
  tts,
  localVoice,
  canSpeak,
  canDownload,
  viewRaw,
  onToggleRaw,
  onViewTrace,
  onRegenerate,
  pin,
  bookmark,
  onEdit,
  onDelete,
}: {
  text: string;
  botId?: string;
  messageId: string;
  voiceId?: string;
  tts: ConfigStatus["tts"];
  localVoice: boolean;
  canSpeak: boolean;
  canDownload: boolean;
  viewRaw: boolean;
  onToggleRaw: () => void;
  onViewTrace?: () => void;
  onRegenerate?: () => void;
  pin?: PinAction;
  bookmark?: BookmarkMenuAction;
  onEdit?: () => void;
  onDelete?: () => void;
}): MessageMenuItem[] {
  const speak = useSpeakAction({ text, botId, messageId, voiceId, tts, localVoice });
  const items: MessageMenuItem[] = [];
  if (canSpeak && text) {
    items.push({
      key: "speak",
      icon: speak.mine ? <Square {...ACTION_ICON} /> : <Volume2 {...ACTION_ICON} />,
      label: speak.mine ? t("chat.speak.stop") : t("chat.speak.read"),
      title: speak.label,
      disabled: !speak.ready,
      onSelect: speak.toggle,
    });
  }
  if (text) {
    items.push({
      key: "raw",
      icon: viewRaw ? <Eye {...ACTION_ICON} /> : <Code {...ACTION_ICON} />,
      label: t(viewRaw ? "chat.showRenderedMarkdown" : "chat.showRawMarkdown"),
      onSelect: onToggleRaw,
    });
  }
  if (canDownload && text.trim()) {
    items.push({
      key: "download-markdown",
      icon: <Download {...ACTION_ICON} />,
      label: t("chat.downloadMarkdown"),
      onSelect: () => downloadReplyMarkdown(messageId, text),
    });
  }
  if (onViewTrace) {
    items.push({
      key: "view-trace",
      icon: <Activity {...ACTION_ICON} />,
      label: t("chat.viewTurnTrace"),
      onSelect: onViewTrace,
    });
  }
  if (onEdit) items.push({ key: "edit", icon: <Pencil {...ACTION_ICON} />, label: t("chat.editMessage"), onSelect: onEdit, idleOnly: true });
  if (onRegenerate) items.push({ key: "regenerate", icon: <RefreshCw {...ACTION_ICON} />, label: t("chat.regenerate"), onSelect: onRegenerate });
  if (onDelete) items.push({ key: "delete", icon: <Trash2 {...ACTION_ICON} />, label: t("chat.deleteMessage"), onSelect: onDelete, idleOnly: true });
  items.push(...bookmarkMenuItem(bookmark), ...pinItem(pin), idItem(messageId));
  return items;
}

export function userMessageMenu({ messageId, onEdit, onDelete, pin, bookmark }: { messageId: string; onEdit?: () => void; onDelete?: () => void; pin?: PinAction; bookmark?: BookmarkMenuAction }): MessageMenuItem[] {
  return [
    ...(onEdit ? [{ key: "edit", icon: <Pencil {...ACTION_ICON} />, label: t("chat.editMessage"), onSelect: onEdit, idleOnly: true }] : []),
    ...(onDelete ? [{ key: "delete", icon: <Trash2 {...ACTION_ICON} />, label: t("chat.deleteMessage"), onSelect: onDelete, idleOnly: true }] : []),
    ...bookmarkMenuItem(bookmark),
    ...pinItem(pin),
    idItem(messageId),
  ];
}
