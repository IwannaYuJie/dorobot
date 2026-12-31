import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  draftRevision,
  getDraft,
  markDraftEdited,
  recoverFailedComposerSend,
  restoredSendId,
  setDraft,
  type ComposerSendSnapshot,
} from "@/lib/drafts";
import { randomUuid } from "@/lib/random-uuid";
import { visibleMessages, type AppState, type Bot, type Group, type Message } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import { sameFields, sameItems } from "@/state/store-select";
import {
  readThreadAnchor,
  resolveThreadAnchor,
  saveThreadAnchor,
  type ChatThreadAnchor,
  type ResolvedThreadAnchor,
} from "./chat-position";

export interface ChatMessageSlice {
  readonly id: string;
  readonly role: "bot" | "user";
  readonly kind: Message["kind"];
  readonly text?: string;
  readonly at: number;
  readonly parentId?: string | null;
  readonly replyToId?: string;
  readonly sendId?: string;
  readonly turnId?: string;
  readonly turnTerminal?: boolean;
  readonly queued?: boolean;
  readonly queueId?: string;
}

export interface ChatThreadSlice {
  readonly threadId: string;
  readonly title: string;
  readonly unread: boolean;
  readonly busy: boolean;
  readonly active: boolean;
}

export interface ChatShellSnapshot {
  readonly connected: boolean;
  readonly hydrated: boolean;
  readonly ownerKind: "bot" | "group" | null;
  readonly ownerId: string | null;
  readonly threadId: string | null;
  readonly activeLeafId: string | null;
  readonly awaitingSnapshot: boolean;
  readonly busy: boolean;
  readonly hasMore: boolean;
  readonly messages: readonly ChatMessageSlice[];
  readonly threads: readonly ChatThreadSlice[];
  readonly queuedCount: number;
  readonly draft: string;
  readonly anchor: ChatThreadAnchor | null;
}

export interface ChatSendInput {
  text: string;
  sendId?: string;
  replyToId?: string;
  threadId?: string;
  mode?: "chat" | "goal";
}

export interface ChatShellApi {
  snapshot(): ChatShellSnapshot;
  subscribe(listener: (snapshot: ChatShellSnapshot) => void): () => void;
  send(input: ChatSendInput): { sendId: string } | null;
  stop(): void;
  switchThread(threadId: string): void;
  switchBranch(messageId: string): void;
  loadOlder(): void;
  getDraft(threadId?: string): string;
  setDraft(text: string, threadId?: string): void;
  saveAnchor(anchor: ChatThreadAnchor, threadId?: string): void;
  getAnchor(threadId?: string): ChatThreadAnchor | null;
  resolveAnchor(threadId?: string): ResolvedThreadAnchor;
  dispose(): void;
}

export interface ChatShellApiOptions {
  ownerKind?: "bot" | "group";
  ownerId?: string;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function chatDraftKey(ownerKind: "bot" | "group", ownerId: string, threadId: string): string {
  return `${ownerKind}:${ownerId}:${threadId}`;
}

function projectMessage(message: Message): ChatMessageSlice {
  return {
    id: message.id,
    role: message.role,
    kind: message.kind,
    ...(message.text !== undefined ? { text: message.text } : {}),
    at: message.at,
    ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
    ...(message.replyToId !== undefined ? { replyToId: message.replyToId } : {}),
    ...(message.sendId !== undefined ? { sendId: message.sendId } : {}),
    ...(message.turnId !== undefined ? { turnId: message.turnId } : {}),
    ...(message.turnTerminal !== undefined ? { turnTerminal: message.turnTerminal } : {}),
    ...(message.queued !== undefined ? { queued: message.queued } : {}),
    ...(message.queueId !== undefined ? { queueId: message.queueId } : {}),
  };
}

function resolveOwner(
  state: AppState,
  options: ChatShellApiOptions,
): { kind: "bot"; owner: Bot } | { kind: "group"; owner: Group } | null {
  if (options.ownerId) {
    if (options.ownerKind === "group") {
      const group = state.groups.find((g) => g.id === options.ownerId);
      return group ? { kind: "group", owner: group } : null;
    }
    const bot = state.bots.find((b) => b.id === options.ownerId);
    if (bot) return { kind: "bot", owner: bot };
    if (!options.ownerKind) {
      const group = state.groups.find((g) => g.id === options.ownerId);
      if (group) return { kind: "group", owner: group };
    }
    return null;
  }
  const group = state.groups.find((g) => g.id === state.selectedId);
  if (group) return { kind: "group", owner: group };
  const bot = state.bots.find((b) => b.id === state.selectedId) ?? state.bots[0];
  return bot ? { kind: "bot", owner: bot } : null;
}

export function selectChatSnapshot(
  state: AppState,
  options: ChatShellApiOptions = {},
): ChatShellSnapshot {
  const storage = options.storage ?? defaultStorage();
  const resolved = resolveOwner(state, options);
  if (!resolved) {
    return {
      connected: state.connected,
      hydrated: state.hydrated === true,
      ownerKind: null,
      ownerId: null,
      threadId: null,
      activeLeafId: null,
      awaitingSnapshot: false,
      busy: false,
      hasMore: false,
      messages: [],
      threads: [],
      queuedCount: 0,
      draft: "",
      anchor: null,
    };
  }
  if (resolved.kind === "bot") {
    const bot = resolved.owner;
    const threadId = bot.threadId;
    const messages = visibleMessages(bot).map(projectMessage);
    const threads: ChatThreadSlice[] = (bot.tasks ?? []).map((task) => ({
      threadId: task.threadId,
      title: task.title,
      unread: Boolean(task.unread),
      busy: Boolean(task.busy || task.activity === "working"),
      active: task.threadId === threadId,
    }));
    const draft = threadId ? getDraft(storage, chatDraftKey("bot", bot.id, threadId)) : "";
    const anchor = threadId ? readThreadAnchor(bot.id, threadId) : null;
    return {
      connected: state.connected,
      hydrated: state.hydrated === true,
      ownerKind: "bot",
      ownerId: bot.id,
      threadId,
      activeLeafId: bot.activeLeafId ?? null,
      awaitingSnapshot: Boolean(bot.awaitingThreadSnapshot || bot.switchingTo),
      busy: Boolean(bot.busy),
      hasMore: Boolean(bot.hasMore),
      messages,
      threads,
      queuedCount: state.pendingQueued[threadId]?.length ?? 0,
      draft,
      anchor,
    };
  }
  const group = resolved.owner;
  const threadId = group.threadId;
  const messages = group.messages.map(projectMessage);
  const threads: ChatThreadSlice[] = (group.tasks ?? []).map((task) => ({
    threadId: task.threadId,
    title: task.title,
    unread: Boolean(task.unread),
    busy: Boolean(task.working),
    active: task.threadId === threadId,
  }));
  const draft = threadId ? getDraft(storage, chatDraftKey("group", group.id, threadId)) : "";
  const anchor = threadId ? readThreadAnchor(group.id, threadId) : null;
  return {
    connected: state.connected,
    hydrated: state.hydrated === true,
    ownerKind: "group",
    ownerId: group.id,
    threadId,
    activeLeafId: null,
    awaitingSnapshot: false,
    busy: Boolean(group.working),
    hasMore: Boolean(group.hasMore),
    messages,
    threads,
    queuedCount: state.pendingQueued[threadId]?.length ?? 0,
    draft,
    anchor,
  };
}

function sameChatSnapshot(a: ChatShellSnapshot, b: ChatShellSnapshot): boolean {
  if (
    a.connected !== b.connected ||
    a.hydrated !== b.hydrated ||
    a.ownerKind !== b.ownerKind ||
    a.ownerId !== b.ownerId ||
    a.threadId !== b.threadId ||
    a.activeLeafId !== b.activeLeafId ||
    a.awaitingSnapshot !== b.awaitingSnapshot ||
    a.busy !== b.busy ||
    a.hasMore !== b.hasMore ||
    a.queuedCount !== b.queuedCount ||
    a.draft !== b.draft ||
    a.messages.length !== b.messages.length ||
    a.threads.length !== b.threads.length
  ) {
    return false;
  }
  if (a.anchor !== b.anchor) {
    if (!a.anchor || !b.anchor || !sameFields(a.anchor, b.anchor)) return false;
  }
  for (let i = 0; i < a.messages.length; i++) {
    if (!sameFields(a.messages[i]!, b.messages[i]!)) return false;
  }
  for (let i = 0; i < a.threads.length; i++) {
    if (!sameFields(a.threads[i]!, b.threads[i]!)) return false;
  }
  return sameItems(
    a.messages.map((m) => m.id),
    b.messages.map((m) => m.id),
  );
}

/**
 * Narrow chat command and projection facade over the single host `StoreSource`.
 * Never exposes full `AppState`, raw `dispatch`, or secondary message stores.
 */
export function createChatShellApi(
  source: Pick<StoreSource, "getState" | "subscribe" | "dispatch">,
  options: ChatShellApiOptions = {},
): ChatShellApi {
  const storage = options.storage ?? defaultStorage();
  const listeners = new Set<(snapshot: ChatShellSnapshot) => void>();
  let disposed = false;
  let lastSnapshot = selectChatSnapshot(source.getState(), { ...options, storage });
  let unsubscribeStore: (() => void) | null = null;

  const emitIfChanged = () => {
    if (disposed) return;
    const next = selectChatSnapshot(source.getState(), { ...options, storage });
    if (sameChatSnapshot(lastSnapshot, next)) return;
    lastSnapshot = next;
    for (const listener of [...listeners]) listener(next);
  };

  const ensureSubscribed = () => {
    if (unsubscribeStore || disposed) return;
    unsubscribeStore = source.subscribe(emitIfChanged);
  };

  const stopIfIdle = () => {
    if (listeners.size > 0 || !unsubscribeStore) return;
    unsubscribeStore();
    unsubscribeStore = null;
  };

  const currentOwner = () => resolveOwner(source.getState(), options);

  return {
    snapshot() {
      const next = selectChatSnapshot(source.getState(), { ...options, storage });
      if (!sameChatSnapshot(lastSnapshot, next)) lastSnapshot = next;
      return lastSnapshot;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
        stopIfIdle();
      };
    },
    send(input) {
      if (disposed) return null;
      const resolved = currentOwner();
      if (!resolved) return null;
      const threadId = input.threadId ?? resolved.owner.threadId;
      if (!threadId) return null;
      const draftKey = chatDraftKey(resolved.kind, resolved.owner.id, threadId);
      const sendId = input.sendId ?? restoredSendId(draftKey) ?? randomUuid();
      // Idempotency across page refresh: never resend a sendId already present in the thread transcript.
      const existingMessages = resolved.kind === "bot" ? resolved.owner.messages : resolved.owner.messages;
      if (existingMessages.some((message) => message.sendId === sendId)) {
        return null;
      }
      setDraft(storage, draftKey, "");
      markDraftEdited(draftKey);
      const sentSnapshot: ComposerSendSnapshot = {
        draftId: draftKey,
        revision: draftRevision(draftKey),
        sendId,
        text: input.text,
        requestText: input.text,
        attachments: [],
        replyToId: input.replyToId,
        threadId,
        channelMode: input.mode,
      };
      const onError = () => {
        const outcome = recoverFailedComposerSend(sentSnapshot);
        if (outcome === "restored" && storage && storage !== defaultStorage()) {
          setDraft(storage, draftKey, sentSnapshot.text);
        }
        emitIfChanged();
      };
      if (resolved.kind === "bot") {
        source.dispatch({
          type: "send",
          botId: resolved.owner.id,
          threadId,
          text: input.text,
          sendId,
          replyToId: input.replyToId,
          mode: input.mode,
          onError,
        });
      } else {
        source.dispatch({
          type: "sendGroup",
          groupId: resolved.owner.id,
          threadId,
          text: input.text,
          sendId,
          replyToId: input.replyToId,
          mode: input.mode,
          onError,
        });
      }
      emitIfChanged();
      return { sendId };
    },
    stop() {
      if (disposed) return;
      const resolved = currentOwner();
      if (!resolved) return;
      if (resolved.kind === "bot") {
        source.dispatch({ type: "interrupt", botId: resolved.owner.id, threadId: resolved.owner.threadId });
      } else {
        source.dispatch({ type: "interruptGroup", groupId: resolved.owner.id, threadId: resolved.owner.threadId });
      }
    },
    switchThread(threadId) {
      if (disposed || !threadId) return;
      const resolved = currentOwner();
      if (!resolved) return;
      if (resolved.kind === "bot") {
        source.dispatch({ type: "switchTask", botId: resolved.owner.id, threadId });
      } else {
        source.dispatch({ type: "switchGroupTask", groupId: resolved.owner.id, threadId });
      }
    },
    switchBranch(messageId) {
      if (disposed || !messageId) return;
      const resolved = currentOwner();
      if (!resolved || resolved.kind !== "bot") return;
      source.dispatch({ type: "switchBranch", botId: resolved.owner.id, threadId: resolved.owner.threadId, messageId });
    },
    loadOlder() {
      if (disposed) return;
      const resolved = currentOwner();
      if (!resolved?.owner.threadId) return;
      source.dispatch({ type: "loadOlderMessages", threadId: resolved.owner.threadId });
    },
    getDraft(threadId) {
      const resolved = currentOwner();
      if (!resolved) return "";
      const targetThread = threadId ?? resolved.owner.threadId;
      if (!targetThread) return "";
      return getDraft(storage, chatDraftKey(resolved.kind, resolved.owner.id, targetThread));
    },
    setDraft(text, threadId) {
      if (disposed) return;
      const resolved = currentOwner();
      if (!resolved) return;
      const targetThread = threadId ?? resolved.owner.threadId;
      if (!targetThread) return;
      const key = chatDraftKey(resolved.kind, resolved.owner.id, targetThread);
      setDraft(storage, key, text);
      markDraftEdited(key);
      emitIfChanged();
    },
    saveAnchor(anchor, threadId) {
      if (disposed) return;
      const resolved = currentOwner();
      if (!resolved) return;
      const targetThread = threadId ?? resolved.owner.threadId;
      if (!targetThread) return;
      saveThreadAnchor(resolved.owner.id, targetThread, anchor);
      emitIfChanged();
    },
    getAnchor(threadId) {
      const resolved = currentOwner();
      if (!resolved) return null;
      const targetThread = threadId ?? resolved.owner.threadId;
      if (!targetThread) return null;
      return readThreadAnchor(resolved.owner.id, targetThread);
    },
    resolveAnchor(threadId) {
      const resolved = currentOwner();
      if (!resolved) return { atEnd: true, messageId: null, offsetWithinRow: 0 };
      const targetThread = threadId ?? resolved.owner.threadId;
      if (!targetThread) return { atEnd: true, messageId: null, offsetWithinRow: 0 };
      const messages = resolved.kind === "bot" ? visibleMessages(resolved.owner) : resolved.owner.messages;
      return resolveThreadAnchor(resolved.owner.id, targetThread, messages);
    },
    dispose() {
      disposed = true;
      listeners.clear();
      if (unsubscribeStore) {
        unsubscribeStore();
        unsubscribeStore = null;
      }
    },
  };
}

/** React hook binding a `ChatShellApi` to the active `StoreSource` and disposing subscriptions on unmount. */
export function useChatShellApi(options: ChatShellApiOptions = {}): ChatShellApi | null {
  const source = useContext(StoreSourceContext);
  const { ownerKind, ownerId, storage } = options;
  const [remountKey, setRemountKey] = useState(0);
  const disposedApiRef = useRef<ChatShellApi | null>(null);
  const api = useMemo(
    () => (source ? createChatShellApi(source, { ownerKind, ownerId, storage }) : null),
    [source, ownerKind, ownerId, storage, remountKey],
  );

  useEffect(() => {
    if (!api) return;
    if (disposedApiRef.current === api) {
      setRemountKey((count) => count + 1);
      return;
    }
    return () => {
      disposedApiRef.current = api;
      api.dispose();
    };
  }, [api]);

  return api;
}

export interface ChatBodyBranchVersion {
  readonly id: string;
  readonly index: number;
  readonly total: number;
  readonly active: boolean;
}

export interface ChatBodyMessageItem {
  readonly id: string;
  readonly role: "bot" | "user";
  readonly kind: Message["kind"];
  readonly text: string;
  readonly at: number;
  readonly timeLabel: string;
  readonly streaming: boolean;
  readonly richHost: boolean;
  readonly replyTo?: { readonly id: string; readonly preview: string };
  readonly versions?: readonly ChatBodyBranchVersion[];
  readonly canRegenerate: boolean;
}

export interface ChatBodyMessageSnapshot {
  readonly slot: "message";
  readonly botId: string;
  readonly botName: string;
  readonly threadId: string;
  readonly connected: boolean;
  readonly busy: boolean;
  readonly progressText: string | null;
  readonly hasMore: boolean;
  readonly messages: readonly ChatBodyMessageItem[];
  readonly anchor: ChatThreadAnchor | null;
  readonly labels: {
    readonly empty: string;
    readonly offline: string;
    readonly working: string;
    readonly reply: string;
    readonly regenerate: string;
    readonly prevVersion: string;
    readonly nextVersion: string;
  };
}

/** Narrow shell contract passed to the `message` slot of the standalone `chat-body` extension. */
export interface ChatBodyMessageSlotApi {
  readonly slot: "message";
  snapshot(): ChatBodyMessageSnapshot;
  subscribe(listener: (snapshot: ChatBodyMessageSnapshot) => void): () => void;
  switchBranch(messageId: string): void;
  replyTo(messageId: string): void;
  regenerate(): void;
  loadOlder(): void;
  focusMessage(messageId: string): void;
  saveAnchor(anchor: ChatThreadAnchor): void;
  resolveAnchor(): ResolvedThreadAnchor;
  mountRichRow(messageId: string, container: HTMLElement): () => void;
}

export interface ChatBodyAttachmentItem {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly previewUrl?: string;
}

export interface ChatBodyFailedSendItem {
  readonly id: string;
  readonly text: string;
}

export interface ChatBodyComposerSnapshot {
  readonly slot: "composer";
  readonly ownerId: string;
  readonly ownerName: string;
  readonly threadId: string;
  readonly draft: string;
  readonly placeholder: string;
  readonly sendKey: "enter" | "shift-enter" | "mod-enter";
  readonly busy: boolean;
  readonly stoppable: boolean;
  readonly locked: boolean;
  readonly blockingApproval: boolean;
  readonly attachmentPending: boolean;
  readonly canSend: boolean;
  readonly connected: boolean;
  readonly progressText: string | null;
  readonly replyPreview: string | null;
  readonly attachments: readonly ChatBodyAttachmentItem[];
  readonly failedSends: readonly ChatBodyFailedSendItem[];
  readonly labels: {
    readonly send: string;
    readonly compactSend?: string;
    readonly stop: string;
    readonly attach: string;
    readonly clearReply: string;
    readonly retry: string;
    readonly dismiss: string;
    readonly offline: string;
  };
}

export interface ChatBodyPasteInput {
  readonly files?: readonly File[];
  readonly images?: readonly File[];
  readonly text?: string;
  readonly selectionStart?: number;
  readonly selectionEnd?: number;
}

/** Narrow shell contract passed to the `composer` slot of the standalone `chat-body` extension. */
export interface ChatBodyComposerSlotApi {
  readonly slot: "composer";
  snapshot(): ChatBodyComposerSnapshot;
  subscribe(listener: (snapshot: ChatBodyComposerSnapshot) => void): () => void;
  setDraft(text: string): void;
  send(options?: { readonly alternate?: boolean }): void;
  stop(): void;
  attachFiles(files: readonly File[]): Promise<void>;
  pasteClipboard(input: ChatBodyPasteInput): Promise<boolean>;
  removeAttachment(id: string): void;
  clearReply(): void;
  retryFailed(id: string): void;
  dismissFailed(id: string): void;
  registerInput?(input: HTMLTextAreaElement | null): void;
  mountDesktop?(container: HTMLElement): () => void;
  mountField?(field: HTMLElement, tools: HTMLElement, reply: HTMLElement, file: HTMLInputElement): () => void;
}

export interface SlotSnapshotBridge<Snapshot> {
  snapshot(): Snapshot;
  subscribe(listener: (snapshot: Snapshot) => void): () => void;
  update(next: Snapshot): void;
  setErrorHandler(handler: ((error: unknown) => void) | null): void;
}

export function createSlotSnapshotBridge<Snapshot>(
  initial: Snapshot,
  onError?: (error: unknown) => void,
): SlotSnapshotBridge<Snapshot> {
  let current = initial;
  let errorHandler: ((error: unknown) => void) | null = onError ?? null;
  const listeners = new Set<(snapshot: Snapshot) => void>();
  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setErrorHandler(handler) {
      errorHandler = handler;
    },
    update(next) {
      current = next;
      for (const listener of [...listeners]) {
        try {
          listener(current);
        } catch (error) {
          errorHandler?.(error);
        }
      }
    },
  };
}
