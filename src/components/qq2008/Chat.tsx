import { createContext, type MouseEventHandler, type ReactNode } from "react";
import { Bookmark, ClipboardCheck, FileSearch, FileUp, Gauge, MessagesSquare, Monitor } from "lucide-react";
import { approvalModeFor } from "../../../shared/approval-mode";
import { approvalModeOptionsFor, shownApprovalMode } from "@/lib/approval-mode-options";
import { requestThreadBookmarks } from "@/lib/bookmark-drawer";
import { requestChatFind } from "@/lib/chat-find";
import { engineDisplayName } from "@/lib/engine-name";
import { modelLabel } from "@/lib/model-label";
import { requestTaskBoardDrawer } from "@/lib/task-board-drawer";
import { formatTime, type Bot, type InstanceInfo } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { QQAvatar, useQQName } from "./Profile";

export const QQTranscript = createContext(false);

export function QQSender({ bot, user, at }: { bot?: Bot; user: boolean; at: number }) {
  const name = useQQName();
  return <div className="qq-sender">
    {user ? <QQAvatar size={36} /> : bot && <BotAvatar bot={bot} state="idle" size={36} />}
    <strong>{user ? name : bot?.name}</strong><time>{formatTime(at)}</time>
  </div>;
}

export function QQSignature({ bot, instances, onOpen }: { bot: Bot; instances: InstanceInfo[]; onOpen: () => void }) {
  const selection = bot.modelSelection;
  const instance = instances.find((item) => item.instanceId === selection.instanceId);
  const driver = instance?.driverKind ?? "";
  const mode = shownApprovalMode(driver, approvalModeFor(bot));
  const approval = approvalModeOptionsFor(driver).find((option) => option.mode === mode);
  const model = modelLabel(instance, selection.model);
  const channel = instance && engineDisplayName(instance);
  const summary = [bot.title, model, channel, approval?.chip].filter(Boolean).join(" · ");
  return <button type="button" className="qq-strip qq-signature" title={bot.name + " · " + summary} onClick={onOpen}>
    <BotAvatar bot={bot} state="idle" deriveStatusFromBot size={23} />
    <strong>{bot.name}</strong>
    {bot.title && <span className="qq-role">{bot.title}</span>}
    <span>{model}</span>
    {channel && <span className="qq-channel">{channel}</span>}
    {approval && <span className="qq-mode">{approval.chip}</span>}
  </button>;
}

export function QQTitle({ name, open }: { name: string; open: () => void }) {
  return <button type="button" className="qq-title" onClick={open} title={name}>
    <MessagesSquare fill="#ffde6e" stroke="#90600c" size={21} />
    与 <strong>{name}</strong> 聊天中
  </button>;
}

export function QQTools({ threadId, board, bookmarks, count, computer, onChat, onFile, onComputer, onQuota, children }: {
  threadId: string; board: boolean; bookmarks: boolean; count: number; computer: boolean; onChat: () => void;
  onFile?: () => void; onComputer: MouseEventHandler<HTMLButtonElement>; onQuota?: () => void; children: ReactNode;
}) {
  const tasks = () => requestTaskBoardDrawer(threadId);
  const saved = () => requestThreadBookmarks(threadId);
  const chat = () => { if (board) tasks(); if (bookmarks) saved(); onChat(); };
  const tool = (name: string, icon: ReactNode, click: MouseEventHandler<HTMLButtonElement>) =>
    <button type="button" aria-label={name} title={name} onClick={click}>{icon}<span>{name}</span></button>;
  return <>
    <nav className="qq-tabs" aria-label="私聊">
      <button type="button" onClick={chat} aria-pressed={!board && !bookmarks && !computer}>聊天</button>
      <button type="button" onClick={tasks} aria-pressed={board}>看板</button>
      <button type="button" onClick={saved} aria-pressed={bookmarks}>书签</button>
      {onFile && <button type="button" onClick={onFile}>文件</button>}
      <button type="button" onClick={onComputer} aria-pressed={computer}>工具</button>
    </nav>
    <div className="qq-tools">
      {onFile && tool("传文件", <FileUp />, onFile)}
      {tool("看电脑", <Monitor />, onComputer)}
      {tool("查记录", <FileSearch />, () => requestChatFind(threadId))}
      {tool(count ? "任务看板(" + count + ")" : "任务看板", <ClipboardCheck />, tasks)}
      {tool("书签", <Bookmark />, saved)}
      {onQuota && tool("额度", <Gauge />, onQuota)}
      {children}
    </div>
  </>;
}
