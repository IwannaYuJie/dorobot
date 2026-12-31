import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import type { userBubbleStyle } from "@/lib/user-bubble-tone";
import { SIMPLE_BUBBLE_MAX, SIMPLE_USER_BUBBLE, SIMPLE_BOT_BUBBLE } from "./chat-bubble";

export interface MessageInlineEditorProps {
  initial: string;
  role: "user" | "bot";
  bubbleStyle?: ReturnType<typeof userBubbleStyle>;
  canForkAndResend?: boolean;
  onCancel: () => void;
  onSaveDirect: (text: string) => void;
  onForkAndResend?: (text: string) => void;
}

/**
 * Universal inline editor for history messages:
 * - User: "保存修改" (Direct in-place PATCH), "保存并重发" (Fork & rerun, 1v1 only), "取消"
 * - Bot: Multi-line Markdown editor with "保存修改", "取消"
 * - Keyboard shortcuts: Ctrl/Cmd + Enter (Save direct), Esc (Cancel)
 */
export function MessageInlineEditor({
  initial,
  role,
  bubbleStyle,
  canForkAndResend,
  onCancel,
  onSaveDirect,
  onForkAndResend,
}: MessageInlineEditorProps) {
  const simple = !useAdvancedMode();
  const [draft, setDraft] = useState(initial);
  const sendKey = useSendKey();
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const handleSaveDirect = () => {
    if (draft.trim()) {
      onSaveDirect(draft.trim());
    }
  };

  const handleForkAndResend = () => {
    if (draft.trim() && onForkAndResend) {
      onForkAndResend(draft.trim());
    }
  };

  const isUser = role === "user";

  return (
    <div
      data-message-inline-editor=""
      data-look={isUser ? "user-bubble" : "bot-bubble"}
      data-chat-bubble={simple ? "simple" : ""}
      className={cn(
        "w-full scroll-my-2",
        simple
          ? cn(
              SIMPLE_BUBBLE_MAX,
              isUser ? SIMPLE_USER_BUBBLE : SIMPLE_BOT_BUBBLE,
              "py-2",
            )
          : isUser
            ? "max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl border border-hairline/40 bg-bubble-user px-4 py-3"
            : "w-full max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl border border-hairline/40 bg-card px-4 py-3",
        isUser && "bg-bubble-user user-bubble-colored",
      )}
      style={isUser ? bubbleStyle : undefined}
    >
      <textarea
        ref={ref}
        dir="auto"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          // Ctrl/Cmd + Enter: Save direct edit
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            handleSaveDirect();
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
            return;
          }
          if (isUser && sendsMessage(e.nativeEvent, sendKey)) {
            e.preventDefault();
            handleSaveDirect();
          }
        }}
        rows={Math.min(14, Math.max(3, draft.split("\n").length))}
        className={cn(
          "w-full resize-y bg-transparent text-ink focus:outline-none font-normal",
          simple ? "leading-[22px]" : "text-[15px] leading-relaxed",
        )}
      />
      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2 border-t border-hairline/25 pt-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink transition-colors"
        >
          {t("common.cancel")}
        </button>
        {isUser && canForkAndResend && onForkAndResend && (
          <button
            type="button"
            data-save-resend=""
            onClick={handleForkAndResend}
            disabled={!draft.trim()}
            className="rounded-full border border-hairline/40 bg-raised/80 hover:bg-raised px-3 py-1 text-[13px] font-medium text-ink hover:text-accent disabled:opacity-40 transition-colors"
            title={t("chat.saveAndResendHint")}
          >
            {t("chat.saveAndResend")}
          </button>
        )}
        <button
          type="button"
          data-save-direct=""
          onClick={handleSaveDirect}
          disabled={!draft.trim()}
          className="rounded-full bg-accent px-3.5 py-1 text-[13px] font-medium text-white hover:brightness-105 disabled:opacity-40 transition-all shadow-sm"
        >
          {t("chat.saveChanges")}
        </button>
      </div>
    </div>
  );
}
