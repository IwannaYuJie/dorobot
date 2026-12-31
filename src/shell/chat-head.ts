import {
  avatarCropRadius,
  botAvatarProfile,
  clampAvatarFocus,
  clampAvatarZoom,
  type BotAvatarCrop,
  type BotStatusAvatarKey,
} from "../../shared/bot-avatar";
import type { UiDispose } from "../../shared/plugin-api/ui";
import { resolveBotStatusAvatar } from "@/lib/bot-status-avatar";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import type { Bot } from "@/state/store";
import { awayFromMainThread } from "@/state/thread-navigation";
import { resolveBotAvatarOutcome } from "@/components/Avatar";
import { sidebarBotActivityTasks } from "@/components/SidebarBotActivity";
import { BOT_PANEL_ID } from "@/components/bot-panel/side-panel";
import { sharedChatAudience } from "@/components/TeamPrivateChatsLine";

const UNTITLED = "New thread";

export type ChatHeadPrivacy =
  | { kind: "private" }
  | { kind: "ownHelper" }
  | { kind: "shared"; team: string; onlyPeopleAdded?: boolean; sharedWith?: string }
  | null;

export interface ChatHeadAvatarSnapshot {
  readonly mode: "image" | "mascot";
  readonly url: string | null;
  readonly fallbackUrl: string | null;
  readonly statusKey: BotStatusAvatarKey;
  readonly crop: BotAvatarCrop;
  readonly radius: string;
  readonly zoom: number;
  readonly focusX: number;
  readonly focusY: number;
  readonly alt: string;
  readonly initials: string;
  readonly color: string;
  readonly status: string;
}

export interface ChatHeadPrivacySnapshot {
  readonly kind: "private" | "ownHelper" | "shared";
  readonly label: string;
}

/**
 * Narrow read-only chat-head projection handed to the `chat-head` UI extension.
 * Intentionally omits raw Bot records, messages, config, and arbitrary store dispatch.
 */
export interface ChatHeadSnapshot {
  readonly title: string;
  readonly conversation: string | null;
  readonly avatar: ChatHeadAvatarSnapshot;
  readonly activityCount: number;
  readonly activityLabel: string | null;
  readonly privacy: ChatHeadPrivacySnapshot | null;
  readonly open: boolean;
  readonly ariaLabel: string;
  readonly tooltip: string;
  readonly controlsId: string | null;
}

export interface ChatHeadExtensionApi {
  snapshot(): ChatHeadSnapshot;
  subscribe(listener: (snapshot: ChatHeadSnapshot) => void): () => void;
  toggleProfile(): void;
  mountAvatar?(container: HTMLElement): UiDispose;
}

export function privacyLabelOf(privacy: ChatHeadPrivacy): string | null {
  switch (privacy?.kind) {
    case "private":
      return t("team.privateHeader");
    case "ownHelper":
      return t("team.ownHelperHeader");
    case "shared":
      return sharedChatAudience(privacy.team, privacy.onlyPeopleAdded, privacy.sharedWith);
    default:
      return null;
  }
}

function initialsOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  return trimmed.slice(0, 2).toUpperCase();
}

export function projectChatHeadSnapshot(input: {
  bot: Bot;
  avatarState: string;
  privacy: ChatHeadPrivacy;
  open: boolean;
  pendingQueued: Record<string, unknown[]>;
}): ChatHeadSnapshot {
  const { bot, avatarState, privacy, open, pendingQueued } = input;
  const activityCount = sidebarBotActivityTasks(bot, pendingQueued).filter(
    (task) => task.threadId !== bot.threadId,
  ).length;
  const privacyLabel = privacyLabelOf(privacy);
  const title = bot.tasks?.find((task) => task.threadId === bot.threadId)?.title;
  const conversation = !awayFromMainThread(bot, false)
    ? privacy?.kind === "shared"
      ? t("task.sharedChat")
      : null
    : !title || title === UNTITLED
      ? t("task.untitledChat")
      : localizedTaskTitle(title);
  const baseLabel = t("chat.openProfileAria", { name: bot.name });
  const profile = botAvatarProfile(bot);
  const resolvedAvatar = resolveBotStatusAvatar(
    {
      ...bot,
      avatarUrl: profile.avatarUrl ?? null,
      statusAvatars: profile.statusAvatars,
    },
    avatarState,
  );
  const outcome = resolveBotAvatarOutcome({
    avatarCrop: profile.avatarCrop,
    hasUrl: Boolean(resolvedAvatar.url),
    imageFailed: false,
  });
  const isImage = outcome === "flatImage" && Boolean(resolvedAvatar.url);
  const fallbackUrl =
    isImage && profile.avatarUrl && profile.avatarUrl !== resolvedAvatar.url ? profile.avatarUrl : null;
  return {
    title: bot.name,
    conversation,
    avatar: {
      mode: isImage ? "image" : "mascot",
      url: isImage ? resolvedAvatar.url : null,
      fallbackUrl,
      statusKey: resolvedAvatar.statusKey,
      crop: profile.avatarCrop,
      radius: avatarCropRadius(profile.avatarCrop),
      zoom: clampAvatarZoom(bot.avatarZoom ?? 1),
      focusX: clampAvatarFocus(bot.avatarFocusX ?? 0.5),
      focusY: clampAvatarFocus(bot.avatarFocusY ?? 0.5),
      alt: bot.name ? t("avatar.alt", { name: bot.name }) : t("avatar.altFallback"),
      initials: initialsOf(bot.name),
      color: bot.color,
      status: avatarState,
    },
    activityCount,
    activityLabel: activityCount > 0 ? t("task.otherActivity", { count: activityCount }) : null,
    privacy: privacy && privacyLabel ? { kind: privacy.kind, label: privacyLabel } : null,
    open,
    ariaLabel: conversation ? `${baseLabel}, ${conversation}` : baseLabel,
    tooltip: t("chat.openBotPanel"),
    controlsId: open ? BOT_PANEL_ID : null,
  };
}

function sameChatHeadSnapshot(a: ChatHeadSnapshot, b: ChatHeadSnapshot): boolean {
  return (
    a.title === b.title &&
    a.conversation === b.conversation &&
    a.avatar.mode === b.avatar.mode &&
    a.avatar.url === b.avatar.url &&
    a.avatar.fallbackUrl === b.avatar.fallbackUrl &&
    a.avatar.statusKey === b.avatar.statusKey &&
    a.avatar.crop === b.avatar.crop &&
    a.avatar.radius === b.avatar.radius &&
    a.avatar.zoom === b.avatar.zoom &&
    a.avatar.focusX === b.avatar.focusX &&
    a.avatar.focusY === b.avatar.focusY &&
    a.avatar.alt === b.avatar.alt &&
    a.avatar.initials === b.avatar.initials &&
    a.avatar.color === b.avatar.color &&
    a.avatar.status === b.avatar.status &&
    a.activityCount === b.activityCount &&
    a.activityLabel === b.activityLabel &&
    a.privacy?.kind === b.privacy?.kind &&
    a.privacy?.label === b.privacy?.label &&
    a.open === b.open &&
    a.ariaLabel === b.ariaLabel &&
    a.tooltip === b.tooltip &&
    a.controlsId === b.controlsId
  );
}

export interface ChatHeadBridge {
  readonly api: ChatHeadExtensionApi;
  update(snapshot: ChatHeadSnapshot, onToggle: () => void): void;
}

export function createChatHeadBridge(
  initial: ChatHeadSnapshot,
  initialToggle: () => void,
  mountAvatar?: (container: HTMLElement) => UiDispose,
): ChatHeadBridge {
  let current = initial;
  let toggle = initialToggle;
  const listeners = new Set<(snapshot: ChatHeadSnapshot) => void>();

  const api: ChatHeadExtensionApi = {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toggleProfile() {
      toggle();
    },
    ...(mountAvatar ? { mountAvatar } : {}),
  };

  return {
    api,
    update(next, nextToggle) {
      toggle = nextToggle;
      if (sameChatHeadSnapshot(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}
