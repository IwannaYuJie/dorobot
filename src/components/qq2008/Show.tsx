import { useLayoutEffect, useRef, useState } from "react";
import { Star } from "lucide-react";
import { useAppPreview } from "@/lib/app-preview";
import { BOT_STATUS_AVATAR_LABEL_KEY, resolveBotStatusAvatar, useStatusAvatarNow, type BotStatusAvatarMessageLike } from "@/lib/bot-status-avatar";
import { t } from "@/lib/i18n";
import { useMediaQuery } from "@/lib/use-media-query";
import type { Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { QQAvatar, useQQName } from "./Profile";

const key = "doro-qq-show-collapsed";

export function useQQShow(classic: boolean, panel: boolean) {
  const viewRef = useRef<HTMLDivElement>(null);
  const narrow = useMediaQuery("(max-width: 768px)");
  const preview = useAppPreview();
  const available = classic && !panel && !narrow && !preview;
  const [fits, setFits] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  useLayoutEffect(() => {
    const node = viewRef.current;
    if (!node || !available) return;
    const measure = () => setFits(node.clientWidth >= 700 && node.clientHeight >= 360);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [available]);
  function toggle() {
    setCollapsed(!collapsed);
    try { localStorage.setItem(key, collapsed ? "0" : "1"); } catch {}
  }
  return { viewRef, canShow: available && fits, visible: available && fits && !collapsed, toggle };
}

function bounce(event: React.MouseEvent<HTMLButtonElement>) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  event.currentTarget.firstElementChild?.animate([
    { transform: "none" },
    { transform: "scaleY(.94)", offset: .24 },
    { transform: "translateY(-2%) scale(.97, .98)", offset: .55 },
    { transform: "scaleY(.985)", offset: .8 },
    { transform: "none" },
  ], { duration: 560, easing: "ease-in-out" });
}

function Portrait({ sources, bot }: { sources: string[]; bot: Bot }) {
  const [index, setIndex] = useState(0);
  return sources[index] ? <img alt={bot.name} src={sources[index]} onError={() => setIndex(index + 1)} />
    : <BotAvatar bot={{ ...bot, avatarUrl: undefined, statusAvatars: undefined }} state="idle" size={80} />;
}

export function QQShow({ bot, messages = bot.messages, toggle }: {
  bot: Bot;
  messages?: readonly BotStatusAvatarMessageLike[];
  toggle: () => void;
}) {
  const name = useQQName();
  const now = useStatusAvatarNow(true);
  const { statusKey, url } = resolveBotStatusAvatar({ ...bot, messages }, undefined, { now });
  const sources = [...new Set([url, bot.avatarUrl].filter((src): src is string => Boolean(src)))];
  return (
    <aside className="qq-show" aria-label="QQ 秀">
      <section>
        <button type="button" className="qq-strip" onClick={toggle} aria-label="收起 QQ 秀" aria-expanded="true">对方形象<span>»</span></button>
          <button type="button" className="qq-portrait" aria-label={`摸摸 ${bot.name}`} onClick={bounce}>
            <span className="qq-figure"><Portrait bot={bot} sources={sources} key={sources.join()} /></span>
          </button>
        <div className="qq-status" data-status={statusKey}>
          <i className="qq-lamp" data-off={statusKey === "afk" || undefined} />{t(BOT_STATUS_AVATAR_LABEL_KEY[statusKey])}
          <Star fill="#ffdd56" stroke="#ae7700" size={19} aria-hidden="true" />
        </div>
      </section>
      <section>
        <div className="qq-strip">我的形象</div>
        <button type="button" className="qq-self" title={name} aria-label="摸摸我的形象" onClick={bounce}>
          <span className="qq-figure"><QQAvatar size={180} /></span>
        </button>
      </section>
    </aside>
  );
}
