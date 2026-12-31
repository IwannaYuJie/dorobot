import { Component, useRef, type ReactNode } from "react";
import { Square, Send } from "lucide-react";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { alternateSend } from "@/lib/follow-up";
import { imeComposing, sendsMessage, type SendKey } from "@/lib/send-key";
import type { ChatBodyBranchVersion } from "./chat-api";

export interface BasicChatMessageView {
  readonly id: string;
  readonly role: "bot" | "user";
  readonly text: string;
  readonly timeLabel: string;
  readonly streaming?: boolean;
  readonly versions?: readonly ChatBodyBranchVersion[];
}

/**
 * Built-in minimal transcript fallback used when the `message` UI extension is unavailable or fails.
 * Keeps text reading, branch switching, offline notice and live progress working with zero extension dependencies.
 */
export function BasicChatMessages({
  botName,
  messages,
  busy,
  connected,
  progressText,
  onSwitchBranch,
}: {
  botName: string;
  messages: readonly BasicChatMessageView[];
  busy: boolean;
  connected: boolean;
  progressText: string | null;
  onSwitchBranch?: (messageId: string) => void;
}) {
  const zh = activeLocale().startsWith("zh");
  return (
    <div data-basic-chat="messages" className="flex w-full flex-col gap-3">
      {!connected && (
        <div
          role="status"
          data-basic-chat-offline=""
          className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-1.5 text-[12px] text-warning"
        >
          {zh ? "连接暂时中断，正在恢复…" : "Connection interrupted, reconnecting…"}
        </div>
      )}
      {messages.map((message) => {
        const user = message.role === "user";
        const versions = message.versions;
        const activeIdx = versions ? versions.findIndex((item) => item.active) : -1;
        return (
          <div
            key={message.id}
            data-mid={message.id}
            data-look={user ? "message-user" : "message-bot"}
            data-basic-chat-row={message.role}
            className={cn("flex w-full flex-col", user ? "items-end" : "items-start")}
          >
            <div
              data-chat-bubble=""
              className={cn(
                "w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed text-ink",
                user ? "bg-bubble-user" : "bg-card",
              )}
            >
              <div className="mb-0.5 flex items-center gap-2 text-[11px] text-ink-tertiary">
                <span>{user ? (zh ? "你" : "You") : botName}</span>
                <span className="tabular-nums">{message.timeLabel}</span>
                {message.streaming && <span>{zh ? "输入中…" : "Streaming…"}</span>}
              </div>
              <div>{message.text}</div>
            </div>
            {versions && versions.length > 1 && activeIdx >= 0 && onSwitchBranch && (
              <div className="mt-1 flex items-center gap-1 text-[12px] text-ink-secondary">
                <button
                  type="button"
                  disabled={activeIdx <= 0 || busy}
                  onClick={() => versions[activeIdx - 1] && onSwitchBranch(versions[activeIdx - 1]!.id)}
                  className="rounded px-1.5 py-0.5 hover:bg-raised disabled:opacity-30"
                  aria-label={t("chat.previousVersion")}
                >
                  ‹
                </button>
                <span className="tabular-nums">
                  {activeIdx + 1}/{versions.length}
                </span>
                <button
                  type="button"
                  disabled={activeIdx >= versions.length - 1 || busy}
                  onClick={() => versions[activeIdx + 1] && onSwitchBranch(versions[activeIdx + 1]!.id)}
                  className="rounded px-1.5 py-0.5 hover:bg-raised disabled:opacity-30"
                  aria-label={t("chat.nextVersion")}
                >
                  ›
                </button>
              </div>
            )}
          </div>
        );
      })}
      {(busy || progressText) && (
        <div
          role="status"
          data-basic-chat-progress=""
          className="inline-flex w-fit items-center gap-2 rounded-full border border-hairline/40 bg-raised/60 px-3 py-1 text-[12px] text-ink-secondary"
        >
          <span>{progressText || t("sidebar.preview.working")}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Built-in minimal composer fallback used when the `composer` UI extension is unavailable or fails.
 * Preserves IME-safe text input, draft persistence, sending, stopping and progress visibility.
 */
export function BasicChatComposer({
  ownerName,
  draft,
  sendKey,
  busy,
  stoppable,
  locked,
  connected,
  progressText,
  onDraftChange,
  onSend,
  onStop,
}: {
  ownerName: string;
  draft: string;
  sendKey: SendKey;
  busy: boolean;
  stoppable: boolean;
  locked: boolean;
  connected: boolean;
  progressText: string | null;
  onDraftChange: (text: string) => void;
  onSend: (alternate?: boolean) => void;
  onStop: () => void;
}) {
  const composingRef = useRef(false);
  const zh = activeLocale().startsWith("zh");
  const canSend = !locked && draft.trim().length > 0;

  return (
    <div
      data-basic-chat="composer"
      data-look="composer"
      className="relative z-[1] flex flex-col gap-1.5 rounded-2xl border border-hairline/50 bg-composer px-3 py-2 shadow-sm"
    >
      {(busy || !connected || progressText) && (
        <div data-basic-chat-status="" className="flex items-center justify-between text-[11px] text-ink-secondary">
          <span>
            {!connected
              ? (zh ? "连接暂时中断…" : "Reconnecting…")
              : (progressText || t("sidebar.preview.working"))}
          </span>
        </div>
      )}
      <div className="flex items-end gap-2">
        <textarea
          data-basic-chat-input=""
          rows={1}
          value={draft}
          disabled={locked}
          placeholder={t("composer.placeholder.bot", { name: ownerName })}
          aria-label={t("composer.placeholder.bot", { name: ownerName })}
          onChange={(event) => onDraftChange(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(event) => {
            if (composingRef.current || imeComposing(event.nativeEvent)) return;
            if (sendsMessage(event.nativeEvent, sendKey)) {
              event.preventDefault();
              if (!locked) onSend(alternateSend(event.nativeEvent, sendKey));
            }
          }}
          className="block max-h-36 min-h-7 w-full resize-none bg-transparent py-1 text-[14px] leading-5 text-ink placeholder:text-ink-tertiary focus:outline-none"
        />
        {stoppable && !locked && (
          <button
            type="button"
            data-composer-stop="basic"
            data-basic-chat-stop=""
            aria-label={t("chat.stopTurn")}
            title={t("chat.stop")}
            onClick={onStop}
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-raised text-ink-secondary hover:text-ink"
          >
            <Square size={12} className="fill-current" />
          </button>
        )}
        <button
          type="button"
          data-composer-send="basic"
          data-basic-chat-send=""
          disabled={!canSend}
          aria-label={zh ? "发送" : "Send"}
          title={zh ? "发送" : "Send"}
          onClick={(event) => onSend(event.ctrlKey || event.metaKey)}
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink disabled:opacity-40"
        >
          <Send size={14} />
        </button>
      </div>
    </div>
  );
}

interface BoundaryProps {
  resetKey: string;
  fallback: ReactNode;
  children: ReactNode;
}

interface BoundaryState {
  failed: boolean;
  key: string;
}

export class BasicChatErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, key: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): BoundaryState | null {
    if (props.resetKey !== state.key) {
      return { failed: false, key: props.resetKey };
    }
    return null;
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
