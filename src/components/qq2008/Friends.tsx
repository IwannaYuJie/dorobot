import { useRef, useState, type ReactNode } from "react";
import { ChevronRight, CloudSun, MessageCircle, Search, Settings, Star } from "lucide-react";
import type { partitionSidebarBots } from "@/lib/sidebar-layout";
import { t } from "@/lib/i18n";
import { resolveSingleWindowThreadId } from "@/state/thread-navigation";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { Bot } from "@/state/store";
import { useReconnecting } from "../LiveConnectionStrip";
import { SearchResults } from "../SearchResults";
import { SidebarBookmarksButton, SidebarFooterNav } from "../SidebarFooterNav";
import { SidebarProfileMenu } from "../SidebarProfileMenu";
import { SidebarUpdateButton } from "../SidebarUpdateButton";
import { threadRecency } from "../SidebarThreadRow";
import { QQAvatar, useQQName } from "./Profile";

export function qqChief(parts: ReturnType<typeof partitionSidebarBots<Bot>>): Bot | null {
  return (
    parts.unsectionedChief ??
    parts.pinnedBots.find((bot) => bot.chiefOfStaff && !bot.section) ??
    parts.sectionChiefs[0] ??
    parts.pinnedBots.find((bot) => bot.chiefOfStaff) ??
    null
  );
}

export function friendList(parts: ReturnType<typeof partitionSidebarBots<Bot>>, recent: boolean) {
  const bots = [...(parts.unsectionedChief ? [parts.unsectionedChief] : []), ...parts.pinnedBots,
    ...parts.sectionChiefs, ...parts.unsectionedBots, ...parts.sectionedBots];
  if (!recent) return bots;
  return bots.map((bot) => {
    const locked = bot.singleWindowMode ? resolveSingleWindowThreadId(bot) : null;
    const at = (bot.tasks ?? []).reduce((last, task) =>
      task.routineRunId || task.archivedAt != null || (locked && task.threadId !== locked)
        ? last : Math.max(last, threadRecency(task)), 0);
    return { bot, at: at || (!locked || bot.threadId === locked ? bot.messages.at(-1)?.at ?? 0 : 0) };
  }).filter(({ at }) => at > 0).sort((a, b) => b.at - a.at).map(({ bot }) => bot);
}

type Section = "friends" | "rooms" | "recent";
export function QQFriends({ bots, row, query, onQuery, rooms, plus, liveCall, children, onLanded }: {
  bots: ReturnType<typeof partitionSidebarBots<Bot>>;
  row: (bot: Bot) => ReactNode;
  query: string;
  onQuery: (value: string) => void;
  rooms: ReactNode[];
  plus: ReactNode;
  liveCall: ReactNode;
  children: ReactNode;
  onLanded: () => void;
}) {
  const name = useQQName();
  const chatting = useStoreSelector((s) => s.activeView === "chat");
  const connected = useStoreSelector((s) => s.connected);
  const reconnecting = useReconnecting(!connected, true);
  const dispatch = useStoreDispatch();
  const input = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState<Section | null>("friends");
  const searching = Boolean(query.trim());
  const chief = qqChief(bots);
  const list = friendList(bots, false);
  const specialists = chief ? list.filter((bot) => bot.id !== chief.id) : list;
  const settings = () => dispatch({ type: "toggleAppSettings", open: true, section: "appearance" });
  const fold = (id: Section, label: string, content: () => ReactNode) => {
    const open = section === id;
    return <>
      <button type="button" className="qq-fold" aria-expanded={open} onClick={() => setSection(open ? null : id)}>
        <ChevronRight size={16} aria-hidden="true" />{label}
      </button>
      {open && <div className="qq-list" key={id}>{content()}</div>}
    </>;
  };
  return <>
    <div className="qq-sky">
      <div className="qq-caption"><strong>Doro 2008</strong>{plus}</div>
      <div className="qq-owner">
        <QQAvatar size={54} />
        <div className="min-w-0">
          <div className="flex items-center gap-1"><Star size={17} fill="#ffdd56" stroke="#af7100" /><strong className="truncate">{name}</strong></div>
          <div className="flex items-center gap-1"><i className="qq-lamp" data-off={reconnecting || undefined} />{reconnecting ? "连接中" : "在线"}</div>
        </div>
        <CloudSun className="qq-weather" aria-hidden="true" />
      </div>
      <label className="qq-search">
        <Search size={16} /><input type="search" ref={input} value={query} onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onQuery("")} aria-label={t("sidebar.searchAria")} placeholder="搜索好友或记录…" />
      </label>
    </div>
    <div className="qq-body">
      <div className="qq-rail">
        <button type="button" title="好友" aria-current={chatting ? "page" : undefined} onClick={() => {
          onQuery(""); setSection("friends");
          if (!chatting) dispatch({ type: "showChat" });
        }}><MessageCircle />好友</button>
        <SidebarFooterNav density="icons" />
        <SidebarBookmarksButton />
        <button type="button" onClick={settings}><Settings />设置</button>
      </div>
      <div className="qq-roster">
        <strong className="qq-strip">AI 好友</strong>
        {chief && <div className="qq-chief" data-qq-chief="">{row(chief)}</div>}
        {searching ? <div className="qq-list">
          {specialists.map(row)}{rooms}
          <SearchResults query={query} onLanded={() => { onQuery(""); onLanded(); }} />
        </div> : <>
          {fold("friends", "我的专员 (" + specialists.length + ")", () => specialists.map(row))}
          <button type="button" className="qq-strip" onClick={() => dispatch({ type: "showTaskBoard" })}>项目任务看板</button>
          {fold("rooms", "团队群聊 / 房间", () => rooms.length ? rooms : <p>暂无房间</p>)}
          {fold("recent", "最近联系人", () => {
            const recent = friendList(bots, true).filter((bot) => bot.id !== chief?.id);
            return recent.length ? recent.map(row) : <p>暂无最近联系人</p>;
          })}
        </>}
      </div>
    </div>
    <SidebarUpdateButton className="qq-update shrink-0" />
    {liveCall}
    <div className="qq-footer">
      <SidebarProfileMenu classicAvatar={<QQAvatar size={18} />} />
      <span className="qq-divider" aria-hidden />
      {children}
      <button type="button" title="系统设置" aria-label="设置" onClick={settings}><Settings aria-hidden /><span>设置</span></button>
      <button type="button" title="查找" aria-label="查找" onClick={() => input.current?.focus()}><Search aria-hidden /><span>查找</span></button>
    </div>
  </>;
}
