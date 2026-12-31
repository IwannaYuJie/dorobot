import type { UiDispose } from "../../shared/plugin-api/ui.ts";

export interface ChatBodyBranchVersion {
  readonly id: string;
  readonly index: number;
  readonly total: number;
  readonly active: boolean;
}

export interface ChatBodyMessageItem {
  readonly id: string;
  readonly role: "bot" | "user";
  readonly kind: string;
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

export interface ChatBodyMessageSlotApi {
  readonly slot: "message";
  snapshot(): ChatBodyMessageSnapshot;
  subscribe(listener: (snapshot: ChatBodyMessageSnapshot) => void): () => void;
  switchBranch(messageId: string): void;
  replyTo(messageId: string): void;
  regenerate(): void;
  loadOlder(): void;
  focusMessage(messageId: string): void;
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

export type ChatBodySlotApi = ChatBodyMessageSlotApi | ChatBodyComposerSlotApi;

const EXTENSION_VERSION = "1.0.3";

const MESSAGE_CSS = `
.doro-ext-chat-messages {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
}
.doro-ext-chat-banner {
  border-radius: 10px;
  padding: 6px 12px;
  font-size: 12px;
  border: 1px solid color-mix(in srgb, var(--color-warning) 35%, transparent);
  background: color-mix(in srgb, var(--color-warning) 12%, transparent);
  color: var(--color-warning);
}
.doro-ext-chat-row {
  display: flex;
  flex-direction: column;
  width: 100%;
  gap: 4px;
}
.doro-ext-chat-row[data-role="user"] {
  align-items: flex-end;
}
.doro-ext-chat-row[data-role="bot"] {
  align-items: flex-start;
}
.doro-ext-chat-bubble {
  width: fit-content;
  max-width: min(var(--chat-bubble-max, 42rem), var(--chat-bubble-pct, 88%));
  border-radius: 18px;
  padding: 10px 14px;
  font-size: 15px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--color-ink);
}
.doro-ext-chat-row[data-role="user"] .doro-ext-chat-bubble {
  background: var(--color-bubble-user);
  color: var(--color-bubble-user-ink);
}
.doro-ext-chat-row[data-role="bot"] .doro-ext-chat-bubble {
  background: var(--color-card);
}
.doro-ext-chat-reply {
  margin-bottom: 6px;
  border-left: 2px solid color-mix(in srgb, var(--color-accent) 55%, transparent);
  padding-left: 8px;
  font-size: 12px;
  color: var(--color-ink-secondary);
  cursor: pointer;
}
.doro-ext-chat-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--color-ink-tertiary);
  padding-inline: 4px;
}
.doro-ext-chat-meta button {
  border: 0;
  background: transparent;
  color: var(--color-ink-secondary);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 11px;
}
.doro-ext-chat-meta button:hover:not(:disabled) {
  background: var(--color-raised);
  color: var(--color-ink);
}
.doro-ext-chat-meta button:disabled {
  opacity: 0.35;
  cursor: default;
}
.doro-ext-chat-rich {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
}
.doro-ext-chat-row:has(> .doro-ext-chat-rich:empty) {
  display: none;
}
.doro-ext-chat-rich .chat-code-block > [data-code-plate] {
  position: relative;
  inset: auto;
  width: fit-content;
  margin: 4px 4px 0 auto;
  opacity: 1;
}
.doro-ext-chat-row:has([data-tuck]) {
  margin-block-start: -4px;
}
.doro-ext-chat-progress {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  border-radius: 999px;
  padding: 4px 12px;
  font-size: 12px;
  background: color-mix(in srgb, var(--color-raised) 70%, transparent);
  color: var(--color-ink-secondary);
}
`;

const COMPOSER_CSS = `
.doro-ext-chat-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  border-radius: 20px;
  border: 1px solid color-mix(in srgb, var(--color-hairline) 55%, transparent);
  background: var(--color-composer, var(--color-card));
  padding: 8px 10px;
  box-shadow: 0 2px 10px color-mix(in srgb, var(--color-ink) 6%, transparent);
}
.doro-ext-chat-composer-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-radius: 10px;
  padding: 4px 10px;
  font-size: 12px;
  background: color-mix(in srgb, var(--color-raised) 70%, transparent);
  color: var(--color-ink-secondary);
}
.doro-ext-chat-composer-failed {
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, transparent);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
}
.doro-ext-chat-composer-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.doro-ext-chat-composer-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 12px;
  background: var(--color-raised);
  color: var(--color-ink);
}
.doro-ext-chat-composer-chip img {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  object-fit: cover;
}
.doro-ext-chat-composer-chip button,
.doro-ext-chat-composer-strip button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 4px;
  font-size: 12px;
}
.doro-ext-chat-composer-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.doro-ext-chat-composer-input {
  flex: 1;
  min-width: 0;
  min-height: 28px;
  max-height: 144px;
  resize: none;
  border: 0;
  background: transparent;
  font-size: 14px;
  line-height: 1.5;
  padding: 4px 2px;
  outline: none;
}
.doro-ext-chat-composer-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  min-width: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  background: var(--color-raised);
  color: var(--color-ink);
}
.doro-ext-chat-composer-btn[data-primary="true"] {
  background: var(--color-accent);
  color: var(--color-accent-ink, #fff);
}
.doro-ext-chat-composer-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.doro-ext-chat-composer-info:not([hidden]), .doro-ext-chat-composer-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.doro-ext-chat-composer > :empty,
.doro-ext-chat-composer-info[hidden] {
  display: none;
}
.doro-ext-chat-composer-input {
  width: 100%;
}
.doro-ext-chat-composer-status {
  min-width: 0;
  font-size: 11px;
  color: var(--color-ink-secondary);
  padding-inline: 2px;
}
@media (max-width: 767.98px) {
  .doro-ext-chat-composer {
    gap: 4px;
    border: 0;
    background: transparent;
    box-shadow: none;
    padding: 0;
  }
  .doro-ext-chat-composer-row {
    align-items: center;
    gap: 4px;
    padding: 2px;
    background: var(--color-composer);
    box-shadow: 0 0 0 1px var(--color-composer-ring);
    border-radius: 22px;
  }
  .doro-ext-chat-composer-row:focus-within {
    box-shadow: 0 0 0 1px var(--color-focus);
  }
  .doro-ext-chat-composer-input {
    display: block;
    font-size: 16px;
    line-height: 24px;
    padding-block: 8px;
  }
  .doro-ext-chat-composer-input:placeholder-shown,
  .doro-ext-chat-composer-input::placeholder {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .doro-ext-chat-composer-btn {
    display: block;
    align-self: flex-end;
    flex: none;
    min-width: 40px;
    height: 40px;
    max-width: 30%;
    padding-inline: 8px;
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .doro-ext-chat-composer-btn[data-chat-body-attach] {
    font-size: 20px;
  }
  .doro-ext-chat-composer-status {
    padding-inline: 8px;
    font-size: 12px;
  }
  .doro-ext-chat-composer-chip {
    max-width: 100%;
  }
  .doro-ext-chat-composer-chip span,
  .doro-ext-chat-composer-strip > span:first-child {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
}
`;

interface RowRecord {
  root: HTMLDivElement;
  richHost: HTMLDivElement | null;
  richDispose: (() => void) | null;
  bubble: HTMLDivElement | null;
  textEl: HTMLDivElement | null;
  replyEl: HTMLButtonElement | null;
  metaEl: HTMLDivElement | null;
  isRich: boolean;
}

export function mountMessage(element: HTMLElement, api: ChatBodyMessageSlotApi): UiDispose {
  const style = document.createElement("style");
  style.setAttribute("data-doro-chat-body-style", EXTENSION_VERSION);
  style.textContent = MESSAGE_CSS;

  const root = document.createElement("div");
  root.className = "doro-ext-chat-messages";
  root.setAttribute("data-chat-body-extension", "chat-body");
  root.setAttribute("data-chat-body-slot", "message");
  root.setAttribute("data-chat-body-version", EXTENSION_VERSION);

  const offlineBanner = document.createElement("div");
  offlineBanner.className = "doro-ext-chat-banner";
  offlineBanner.setAttribute("role", "status");
  offlineBanner.setAttribute("data-chat-body-offline", "");
  offlineBanner.style.display = "none";

  const list = document.createElement("div");
  list.className = "doro-ext-chat-messages";
  list.setAttribute("data-chat-body-list", "");

  const progress = document.createElement("div");
  progress.className = "doro-ext-chat-progress";
  progress.setAttribute("role", "status");
  progress.setAttribute("data-chat-body-progress", "");
  progress.style.display = "none";

  root.append(offlineBanner, list, progress);
  element.append(style, root);

  const rows = new Map<string, RowRecord>();

  const updateMeta = (record: RowRecord, item: ChatBodyMessageItem, snap: ChatBodyMessageSnapshot) => {
    if (!record.metaEl) return;
    record.metaEl.replaceChildren();

    const time = document.createElement("span");
    time.textContent = item.timeLabel;
    record.metaEl.append(time);

    if (item.streaming) {
      const streamTag = document.createElement("span");
      streamTag.setAttribute("data-chat-body-streaming", "");
      streamTag.textContent = snap.labels.working;
      record.metaEl.append(streamTag);
    }

    if (item.versions && item.versions.length > 1) {
      const activeIdx = item.versions.findIndex((version) => version.active);
      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.setAttribute("data-branch-prev", item.id);
      prevBtn.title = snap.labels.prevVersion;
      prevBtn.setAttribute("aria-label", snap.labels.prevVersion);
      prevBtn.textContent = "‹";
      prevBtn.disabled = activeIdx <= 0 || snap.busy;
      prevBtn.addEventListener("click", () => {
        const target = item.versions?.[activeIdx - 1];
        if (target) api.switchBranch(target.id);
      });

      const counter = document.createElement("span");
      counter.setAttribute("data-branch-counter", item.id);
      counter.textContent = `${activeIdx + 1}/${item.versions.length}`;

      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.setAttribute("data-branch-next", item.id);
      nextBtn.title = snap.labels.nextVersion;
      nextBtn.setAttribute("aria-label", snap.labels.nextVersion);
      nextBtn.textContent = "›";
      nextBtn.disabled = activeIdx < 0 || activeIdx >= item.versions.length - 1 || snap.busy;
      nextBtn.addEventListener("click", () => {
        const target = item.versions?.[activeIdx + 1];
        if (target) api.switchBranch(target.id);
      });

      record.metaEl.append(prevBtn, counter, nextBtn);
    }

    const replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.setAttribute("data-chat-body-reply", item.id);
    replyBtn.textContent = snap.labels.reply;
    replyBtn.addEventListener("click", () => api.replyTo(item.id));
    record.metaEl.append(replyBtn);

    if (item.canRegenerate && !snap.busy) {
      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.setAttribute("data-chat-body-regen", item.id);
      regenBtn.textContent = snap.labels.regenerate;
      regenBtn.addEventListener("click", () => api.regenerate());
      record.metaEl.append(regenBtn);
    }
  };

  const createRow = (item: ChatBodyMessageItem): RowRecord => {
    const rowEl = document.createElement("div");
    rowEl.className = "doro-ext-chat-row";
    rowEl.setAttribute("data-mid", item.id);
    rowEl.setAttribute("data-role", item.role);
    rowEl.setAttribute("data-kind", item.kind);

    if (item.richHost) {
      const richHost = document.createElement("div");
      richHost.className = "doro-ext-chat-rich";
      richHost.setAttribute("data-chat-body-rich-slot", item.id);
      rowEl.append(richHost);
      const richDispose = api.mountRichRow(item.id, richHost);
      return {
        root: rowEl,
        richHost,
        richDispose,
        bubble: null,
        textEl: null,
        replyEl: null,
        metaEl: null,
        isRich: true,
      };
    }

    rowEl.setAttribute("data-look", item.role === "user" ? "message-user" : "message-bot");
    const bubble = document.createElement("div");
    bubble.className = "doro-ext-chat-bubble";
    bubble.setAttribute("data-chat-bubble", "");
    bubble.setAttribute("data-look", item.role === "user" ? "user-bubble" : "bot-bubble");

    const replyEl = document.createElement("button");
    replyEl.type = "button";
    replyEl.className = "doro-ext-chat-reply";
    replyEl.style.display = "none";

    const textEl = document.createElement("div");
    textEl.setAttribute("data-chat-body-text", item.id);
    bubble.append(replyEl, textEl);

    const metaEl = document.createElement("div");
    metaEl.className = "doro-ext-chat-meta";

    rowEl.append(bubble, metaEl);
    return {
      root: rowEl,
      richHost: null,
      richDispose: null,
      bubble,
      textEl,
      replyEl,
      metaEl,
      isRich: false,
    };
  };

  const render = (snap: ChatBodyMessageSnapshot) => {
    root.setAttribute("data-chat-body-thread", snap.threadId);
    if (!snap.connected) {
      offlineBanner.style.display = "";
      offlineBanner.textContent = snap.labels.offline;
    } else {
      offlineBanner.style.display = "none";
    }

    const nextIds = new Set(snap.messages.map((item) => item.id));
    for (const [id, record] of rows) {
      if (!nextIds.has(id)) {
        record.richDispose?.();
        record.root.remove();
        rows.delete(id);
      }
    }

    let cursor: ChildNode | null = list.firstChild;
    for (const item of snap.messages) {
      let record = rows.get(item.id);
      if (record && record.isRich !== item.richHost) {
        if (cursor === record.root) {
          cursor = cursor.nextSibling;
        }
        record.richDispose?.();
        record.root.remove();
        rows.delete(item.id);
        record = undefined;
      }
      if (!record) {
        record = createRow(item);
        rows.set(item.id, record);
      }
      if (!record.isRich) {
        if (record.textEl && record.textEl.textContent !== item.text) {
          record.textEl.textContent = item.text;
        }
        if (record.replyEl) {
          if (item.replyTo) {
            record.replyEl.style.display = "";
            record.replyEl.textContent = item.replyTo.preview;
            record.replyEl.onclick = () => api.focusMessage(item.replyTo!.id);
          } else {
            record.replyEl.style.display = "none";
            record.replyEl.onclick = null;
          }
        }
        updateMeta(record, item, snap);
      }

      if (record.root !== cursor) {
        list.insertBefore(record.root, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
    }

    if (snap.busy || snap.progressText) {
      progress.style.display = "";
      progress.textContent = snap.progressText || snap.labels.working;
    } else {
      progress.style.display = "none";
    }
  };

  render(api.snapshot());
  const unsubscribe = api.subscribe(render);

  return () => {
    unsubscribe();
    for (const record of rows.values()) {
      record.richDispose?.();
      record.root.remove();
    }
    rows.clear();
    root.remove();
    style.remove();
  };
}

export function mountComposer(element: HTMLElement, api: ChatBodyComposerSlotApi): UiDispose {
  const root = document.createElement("div");
  root.setAttribute("data-chat-body-composer", "chat-body");
  root.setAttribute("data-chat-body-slot", "composer");
  root.setAttribute("data-chat-body-version", EXTENSION_VERSION);
  if (api.mountDesktop) {
    element.append(root);
    const setThread = (snap: ChatBodyComposerSnapshot) => root.setAttribute("data-chat-body-thread", snap.threadId);
    setThread(api.snapshot());
    const unmount = api.mountDesktop(root);
    const unsubscribe = api.subscribe(setThread);
    return () => {
      unsubscribe();
      unmount();
      root.remove();
    };
  }

  const style = document.createElement("style");
  style.setAttribute("data-doro-chat-body-composer-style", EXTENSION_VERSION);
  style.textContent = COMPOSER_CSS;
  root.className = "doro-ext-chat-composer";
  root.setAttribute("data-tour", "composer");
  root.setAttribute("data-look", "composer");

  const failedWrap = document.createElement("div");
  const replyStrip = document.createElement("div");
  replyStrip.className = "doro-ext-chat-composer-strip";
  replyStrip.style.display = "none";

  const chipsWrap = document.createElement("div");
  chipsWrap.className = "doro-ext-chat-composer-chips";
  chipsWrap.style.display = "none";

  const statusLine = document.createElement("div");
  statusLine.className = "doro-ext-chat-composer-status";
  statusLine.setAttribute("data-chat-body-composer-status", "");
  statusLine.style.display = "none";

  const row = document.createElement("div");
  row.className = "doro-ext-chat-composer-row";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.hidden = true;

  const attachBtn = document.createElement("button");
  attachBtn.type = "button";
  attachBtn.className = "doro-ext-chat-composer-btn";
  attachBtn.setAttribute("data-chat-body-attach", "");
  attachBtn.textContent = "+";

  const textarea = document.createElement("textarea");
  textarea.rows = 1;
  textarea.dir = "auto";
  textarea.className = "doro-ext-chat-composer-input";
  textarea.setAttribute("data-chat-body-input", "");

  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "doro-ext-chat-composer-btn";
  stopBtn.setAttribute("data-composer-stop", "extension");
  stopBtn.setAttribute("data-chat-body-stop", "");
  stopBtn.style.display = "none";

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "doro-ext-chat-composer-btn";
  sendBtn.setAttribute("data-primary", "true");
  sendBtn.setAttribute("data-composer-send", "extension");
  sendBtn.setAttribute("data-chat-body-send", "");

  const field = document.createElement("div");
  field.className = "contents";
  const tools = document.createElement("div");
  tools.className = "doro-ext-chat-composer-tools";
  const status = document.createElement("div");
  status.className = "doro-ext-chat-composer-info";
  status.append(statusLine, tools);
  const reply = document.createElement("div");
  const unmountField = api.mountField?.(field, tools, reply, fileInput);
  row.append(fileInput, attachBtn, unmountField ? field : textarea, stopBtn, sendBtn);
  root.append(failedWrap, unmountField ? reply : replyStrip, chipsWrap, status, row);
  element.append(style, root);
  if (!unmountField) api.registerInput?.(textarea);

  let currentSnap = api.snapshot();
  let composing = false;
  let pendingCaret: number | null = null;
  const PASTE_CHARS = 900;
  const PASTE_LINES = 12;
  const isLongPasteText = (text: string): boolean =>
    text.length >= PASTE_CHARS || text.split("\n").length >= PASTE_LINES;
  const shouldSendOnKey = (event: KeyboardEvent, mode: ChatBodyComposerSnapshot["sendKey"]): boolean => {
    if (event.key !== "Enter") return false;
    if (event.ctrlKey || event.metaKey) return true;
    return mode === "enter" ? !event.shiftKey : mode === "shift-enter" && event.shiftKey;
  };
  const isAlternateSend = (event: KeyboardEvent, mode: ChatBodyComposerSnapshot["sendKey"]): boolean => {
    const mod = event.ctrlKey || event.metaKey;
    return mode === "mod-enter" ? mod && event.shiftKey : mod;
  };

  const onAttachClick = () => fileInput.click();
  const onFileChange = () => {
    const picked = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = "";
    if (picked.length > 0) void api.attachFiles(picked);
  };
  const onInput = () => {
    api.setDraft(textarea.value);
  };
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    api.setDraft(textarea.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (shouldSendOnKey(event, currentSnap.sendKey)) {
      event.preventDefault();
      if (!textarea.disabled) {
        api.send({ alternate: isAlternateSend(event, currentSnap.sendKey) });
      }
    }
  };
  const onPaste = (event: ClipboardEvent) => {
    const dt = event.clipboardData;
    if (!dt) return;
    const allFiles = Array.from(dt.files ?? []);
    const images: File[] = [];
    const files: File[] = [];
    for (const file of allFiles) {
      if (file.type.startsWith("image/")) images.push(file);
      else files.push(file);
    }
    if (dt.items) {
      if (allFiles.length === 0) {
        for (const item of Array.from(dt.items)) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (!file) continue;
          if (file.type.startsWith("image/")) images.push(file);
          else files.push(file);
        }
      } else if (images.length === 0) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            const file = item.getAsFile();
            if (file) images.push(file);
          }
        }
      }
    }
    const text = dt.getData("text/plain");
    const longText = files.length === 0 && images.length === 0 && isLongPasteText(text);
    if (files.length > 0 || images.length > 0 || longText) {
      event.preventDefault();
      const selectionStart = textarea.selectionStart ?? undefined;
      const selectionEnd = textarea.selectionEnd ?? undefined;
      if (longText && typeof selectionStart === "number" && typeof selectionEnd === "number" && selectionStart !== selectionEnd) {
        pendingCaret = Math.min(selectionStart, selectionEnd);
      }
      void api.pasteClipboard({
        files,
        images,
        text,
        ...(longText ? { selectionStart, selectionEnd } : {}),
      });
    }
  };
  const onSendClick = (event: MouseEvent) => {
    if (currentSnap.canSend) api.send({ alternate: event.ctrlKey || event.metaKey });
  };
  const onStopClick = () => {
    api.stop();
  };

  attachBtn.addEventListener("click", onAttachClick);
  fileInput.addEventListener("change", onFileChange);
  textarea.addEventListener("input", onInput);
  textarea.addEventListener("compositionstart", onCompositionStart);
  textarea.addEventListener("compositionend", onCompositionEnd);
  textarea.addEventListener("keydown", onKeyDown);
  textarea.addEventListener("paste", onPaste);
  sendBtn.addEventListener("click", onSendClick);
  stopBtn.addEventListener("click", onStopClick);

  const render = (snap: ChatBodyComposerSnapshot) => {
    currentSnap = snap;
    root.setAttribute("data-chat-body-thread", snap.threadId);
    if (!unmountField && !composing && textarea.value !== snap.draft) {
      textarea.value = snap.draft;
      if (pendingCaret !== null) {
        const at = Math.max(0, Math.min(pendingCaret, textarea.value.length));
        pendingCaret = null;
        if (document.activeElement === textarea) {
          textarea.setSelectionRange(at, at);
        }
      }
    }
    if (!unmountField) {
      textarea.placeholder = snap.placeholder;
      textarea.setAttribute("aria-label", snap.placeholder);
      textarea.disabled = snap.locked || snap.blockingApproval;
    }

    attachBtn.title = snap.labels.attach;
    attachBtn.setAttribute("aria-label", snap.labels.attach);
    attachBtn.disabled = snap.locked;

    sendBtn.textContent = snap.labels.compactSend ?? snap.labels.send;
    sendBtn.title = snap.labels.send;
    sendBtn.setAttribute("aria-label", snap.labels.send);
    sendBtn.disabled = !snap.canSend;

    stopBtn.textContent = snap.labels.stop;
    stopBtn.setAttribute("aria-label", snap.labels.stop);
    stopBtn.style.display = snap.stoppable && !snap.locked ? "" : "none";

    if (!snap.connected || snap.busy || snap.progressText) {
      statusLine.style.display = "";
      statusLine.textContent = !snap.connected ? snap.labels.offline : (snap.progressText || snap.labels.stop);
    } else {
      statusLine.style.display = "none";
    }

    status.hidden = !snap.busy && snap.connected && !snap.progressText;
    if (unmountField) return;
    replyStrip.replaceChildren();
    if (snap.replyPreview) {
      replyStrip.style.display = "";
      const label = document.createElement("span");
      label.textContent = snap.replyPreview;
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.textContent = "×";
      clearBtn.setAttribute("aria-label", snap.labels.clearReply);
      clearBtn.addEventListener("click", () => api.clearReply());
      replyStrip.append(label, clearBtn);
    } else {
      replyStrip.style.display = "none";
    }

    chipsWrap.replaceChildren();
    if (snap.attachments.length > 0) {
      chipsWrap.style.display = "";
      for (const item of snap.attachments) {
        const chip = document.createElement("span");
        chip.className = "doro-ext-chat-composer-chip";
        chip.setAttribute("data-chat-body-attachment", item.kind);
        if (item.previewUrl) {
          const img = document.createElement("img");
          img.src = item.previewUrl;
          img.alt = item.label;
          chip.append(img);
        }
        const label = document.createElement("span");
        label.textContent = item.label;
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.textContent = "×";
        removeBtn.setAttribute("data-remove-attachment", item.id);
        removeBtn.addEventListener("click", () => api.removeAttachment(item.id));
        chip.append(label, removeBtn);
        chipsWrap.append(chip);
      }
    } else {
      chipsWrap.style.display = "none";
    }

    failedWrap.replaceChildren();
    for (const failed of snap.failedSends) {
      const strip = document.createElement("div");
      strip.className = "doro-ext-chat-composer-strip doro-ext-chat-composer-failed";
      const text = document.createElement("span");
      text.textContent = failed.text;
      const actions = document.createElement("span");
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = snap.labels.retry;
      retry.addEventListener("click", () => api.retryFailed(failed.id));
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.textContent = "×";
      dismiss.setAttribute("aria-label", snap.labels.dismiss);
      dismiss.addEventListener("click", () => api.dismissFailed(failed.id));
      actions.append(retry, dismiss);
      strip.append(text, actions);
      failedWrap.append(strip);
    }
  };

  render(api.snapshot());
  const unsubscribe = api.subscribe(render);

  return () => {
    unsubscribe();
    if (unmountField) unmountField();
    else api.registerInput?.(null);
    attachBtn.removeEventListener("click", onAttachClick);
    fileInput.removeEventListener("change", onFileChange);
    textarea.removeEventListener("input", onInput);
    textarea.removeEventListener("compositionstart", onCompositionStart);
    textarea.removeEventListener("compositionend", onCompositionEnd);
    textarea.removeEventListener("keydown", onKeyDown);
    textarea.removeEventListener("paste", onPaste);
    sendBtn.removeEventListener("click", onSendClick);
    stopBtn.removeEventListener("click", onStopClick);
    root.remove();
    style.remove();
  };
}

export function mount(element: HTMLElement, api: ChatBodySlotApi): UiDispose {
  if (api.slot === "composer") {
    return mountComposer(element, api);
  }
  return mountMessage(element, api);
}
