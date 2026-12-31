import { ChevronRight, Lock, UserRound, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";
import { createChatHeadBridge, projectChatHeadSnapshot, type ChatHeadBridge, type ChatHeadPrivacy } from "@/shell/chat-head";
import { UiSlot } from "@/shell/slots";
import type { Bot } from "@/state/store"; import { useStoreSelector } from "@/state/store-select";
import type { UiExtensionContext } from "../../shared/plugin-api/ui";
import { BotAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";

export type { ChatHeadPrivacy };

const CHEVRON_MOTION = "duration-[140ms] ease-[cubic-bezier(.22,1,.36,1)]";

const PRIVACY_ICONS = { private: Lock, ownHelper: UserRound, shared: Users } as const;

/** Simple mode's whole chat header: the bot's face and name in one pill, which opens and closes the bot panel. Away from
 * the bot's main conversation it also names the one on screen. A dot says another of the bot's conversations needs a
 * look; a team chat says who can read it with one quiet glyph. */
export function ChatHeadPill({ bot, avatar, privacy, onToggle, slotContext }: {
  bot: Bot;
  avatar: Pick<ComponentProps<typeof BotAvatar>, "state" | "motion" | "motionKey" | "animated">;
  privacy: ChatHeadPrivacy;
  onToggle: () => void;
  slotContext?: UiExtensionContext;
}) {
  const open = useStoreSelector((state) => state.settingsOpen), pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const [avatarHost, setAvatarHost] = useState<HTMLElement | null>(null);
  const projected = useMemo(
    () => projectChatHeadSnapshot({ bot, avatarState: String(avatar.state ?? "idle"), privacy, open, pendingQueued }),
    [bot, avatar.state, privacy, open, pendingQueued],
  );
  const bridgeRef = useRef<ChatHeadBridge | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = createChatHeadBridge(projected, onToggle, (container) => {
      setAvatarHost(container);
      return () => {
        setAvatarHost((current) => (current === container ? null : current));
      };
    });
  }
  useEffect(() => {
    bridgeRef.current?.update(projected, onToggle);
  }, [projected, onToggle]);

  const PrivacyIcon = projected.privacy ? PRIVACY_ICONS[projected.privacy.kind] : Users;
  const fallback = (
    <button
      type="button"
      data-chathead-pill
      data-tour="bot-pill"
      onClick={onToggle}
      title={projected.tooltip}
      aria-label={projected.ariaLabel}
      aria-expanded={projected.open}
      aria-controls={projected.controlsId ?? undefined}
      className={cn("group flex min-w-0 max-w-full items-center gap-2 rounded-full py-[7.5px] pl-[7.5px] pr-[13.5px] text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
    >
      <BotAvatar bot={bot} size={24} {...avatar} />
      <span dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{projected.title}</span>
      {projected.conversation && (
        <>
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
          <span data-chathead-conversation dir="auto" className="min-w-0 max-w-[180px] truncate text-[14px] font-medium leading-5 text-ink-secondary">{projected.conversation}</span>
        </>
      )}
      {projected.privacy && (
        <span data-chathead-privacy={projected.privacy.kind} title={projected.privacy.label} className="flex shrink-0 text-ink-tertiary">
          <PrivacyIcon size={13} aria-hidden="true" />
          <span className="sr-only">{projected.privacy.label}</span>
        </span>
      )}
      {projected.activityCount > 0 && projected.activityLabel && (
        <span role="img" data-chathead-elsewhere aria-label={projected.activityLabel} className="size-1.5 shrink-0 rounded-full bg-accent" />
      )}
      {!projected.open && !projected.conversation && (
        // Hidden at rest and folded into the gap, so the pill stays tight; it slides in on hover or keyboard focus.
        <span aria-hidden="true" data-chathead-chevron className={cn("-ml-2 flex w-0 shrink-0 overflow-hidden opacity-0 transition-[width,margin,opacity] group-hover:-ml-0.5 group-hover:w-3 group-hover:opacity-100 group-focus-visible:-ml-0.5 group-focus-visible:w-3 group-focus-visible:opacity-100", CHEVRON_MOTION)}>
          <ChevronRight size={12} className="shrink-0 text-ink-tertiary" />
        </span>
      )}
    </button>
  );

  return (
    <>
      <UiSlot
        slot="chat-head"
        extensionId="chat-head"
        context={slotContext}
        api={bridgeRef.current.api}
        fallback={fallback}
        className="min-w-0 max-w-full"
      />
      {avatarHost && createPortal(<BotAvatar bot={bot} size={24} {...avatar} />, avatarHost)}
    </>
  );
}
