import { createPortal } from "react-dom";
import { directMessageSent, roomMessageSent } from "@/lib/product-events";
import { TeamAudienceLabel } from "./TeamSideSwitch";
import { SessionStatsBar } from "./SessionStatsBar";
import { useContextAction } from "./ContextWarning";
import { useComposerDictation } from "@/lib/use-composer-dictation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { Mic, Paperclip, Square, X } from "lucide-react";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { useStoreRef } from "@/state/store-ref"; import { sameDrawnBots } from "@/lib/drawn-bots";
import { api, visibleMessages, currentTaskBot, type Bot, type Group, type InstanceInfo, type Message } from "@/state/store";
import { isSingleWindowMainThread } from "@/state/thread-navigation";
import { resetThreadSessionStatsOnFreshStart } from "@/state/session-stats";
import { cn } from "@/lib/cn";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useMenuMotion } from "./MenuMotion";
import { ELEVATED_CARD, ELEVATED_FLOAT } from "./elevated";
import { uploadDraftImage } from "@/lib/composer-uploads";
import { intakeFilesWithNotice } from "@/lib/attach-notice";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { imeComposing, sendKeyLabel, sendsMessage, useSendKey } from "@/lib/send-key";
import { alternateSend, alternateSendLabel, useFollowUpDefault } from "@/lib/follow-up"; import { followUpChoices, resolveFollowUp, type FollowUp } from "../../shared/follow-up";
import {
  draftRevision,
  restoreComposerDraft,
  appendDraftAttachments,
  changeDraftAttachmentPending,
  forgetFailedComposerSend,
  markDraftEdited,
  prependComposerDraft,
  recoverFailedComposerSend,
  rememberFailedComposerSend,
  restoredSendId,
  restoredRequestText,
  useComposerDraft,
  useComposerChannelMode,
  useDraftAttachmentPending,
  useFailedComposerSends,
  type ComposerSendSnapshot,
  type FailedComposerSend,
} from "@/lib/drafts";
import { DEVS_CHOICE, MentionMenu, teammateChoices, type MentionChoice } from "./MentionMenu"; import { useTeammates } from "@/state/team-people"; import { hiddenFromSidebar, useViewerEmail } from "@/lib/default-bot"; import { useMayAct } from "./SharedQueueLine";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { MentionTextarea } from "./MentionTextarea";
import { ComposerAttachments, pathForFile } from "./ComposerAttachments";
import { PointedChips } from "./app/PointedChips"; import { SetupRequestChip, setupRequestPlaceholder } from "./SetupOffer";
import { takePointedChips } from "@/lib/pointed-chips";
import { openPageFor } from "@/lib/open-page";
import type { CitationAttachment } from "@/lib/citations";
import { useOnCall } from "@/lib/call";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import {
  appendPastedText,
  clipboardFilesToAttach,
  clipboardHasImages,
  clipboardImageFiles,
  composeMessage,
  dataContextFor,
  discardUnsentUpload,
  composerShouldRefocus,
  composerTakesFocusOnOpen,
  imageBytesLeft,
  imageSlotsLeft,
  imagesThatFit,
  replyTargetTakesFocus,
  isLongPaste,
  pasteAttachment,
  releaseAttachmentImagePreview,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { goalCoordinatorForComposer, jevRoomRoutingOn, openTaskWorking, roomRouteForComposer } from "@/lib/group-routing";
import { composerPlaceholder, sendLabels, SIMPLE_COMPOSER, SIMPLE_CONTROL, slotColors } from "./composer-simple"; import { ComposerSendButton, FollowUpPicker } from "./ComposerSendButton";
import { PendingApprovalActions, PendingApprovalPanel, blocksComposer, pendingApprovals } from "./PendingApproval";
import { CallButton } from "./CallView";
import { GroupCallButton } from "./GroupCallView";
import { useStackedField, useTallPill } from "./composer-wrap";
import { ComposerReplyStrip } from "./ReplyQuote";
import { escapeCancelsReply } from "@/lib/replies";
import { useThreadRefs } from "./ThreadRefs";
import {
  QueuedComposerMessages,
  applyQueuedEditRestore,
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  doubleEnterSteersQueue,
} from "./ComposerQueuedMessages";
import { skillAuthoringEnabled } from "@/lib/feature-flags";
import { mentionChoicesForQuery, mentionQueryAt } from "@/lib/mentions"; import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { serializeThreadRefs, threadTokenFromPaste, threadTokenSpacing } from "@/lib/thread-refs";
import {
  composerSlashTrigger,
  goalTextFromComposer,
  builtInCommandText,
  replaceComposerSlashTrigger,
  skillSlashCommands,
  slashCommandMatches,
  type ComposerSlashCommand,
} from "@/lib/composer-commands";
import { useSlashSkills } from "@/lib/use-slash-skills";
import { randomUuid } from "@/lib/random-uuid";
import { createStickerPackApi, showStickerToast, uploadStickersApi, useStickers } from "@/state/stickers";
import { dispatchSticker, finishStickerUpload } from "@/state/sticker-send";
import { type StickerRecord } from "../../shared/stickers";
import { StickerSuggestStrip } from "./StickerSuggestStrip";
import { StickerToastHost } from "./StickerToastHost";
import { QuickPhrasePopover, insertPhraseAtSelection } from "./QuickPhrasePopover";
import { BasicChatComposer, BasicChatErrorBoundary } from "@/shell/basic-chat";
import {
  createSlotSnapshotBridge,
  type ChatBodyComposerSlotApi,
  type ChatBodyComposerSnapshot,
  type ChatBodyPasteInput,
} from "@/shell/chat-api";
import { UiSlot, useUiCatalog, useUiSlotEntry } from "@/shell/slots";
import type { UiExtensionContext } from "../../shared/plugin-api/ui";

function readStickerFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

const supportsAgents = (instances: InstanceInfo[], candidate?: Bot) =>
  Boolean(candidate && instances.find((instance) => instance.instanceId === candidate.modelSelection.instanceId)?.capabilities?.agentsMcp);

interface ComposerDraftSnapshot extends ComposerSendSnapshot {
  reply: Message | null;
}

export function Composer({
  fileInputRef, quotaRef,
  bot: profile,
  group,
  members,
  onEditLast,
  replyTo,
  onClearReply,
  onConsumeReply,
  onRestoreReply,
  locked: setupLocked = false,
  inForkPanel = false,
}: {
  fileInputRef?: React.RefObject<HTMLInputElement | null>;
  quotaRef?: React.Ref<HTMLButtonElement>;
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void;
  replyTo?: Message | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  onRestoreReply?: (message: Message, threadId: string) => void;
  locked?: boolean;
  inForkPanel?: boolean;
}) {
  const bot = profile ? currentTaskBot(profile) : undefined;
  const locked = setupLocked || Boolean(bot?.awaitingThreadSnapshot);
  const state = useStoreSelector((s) => ({ instances: s.instances, config: s.config, queued: s.pendingQueued[group?.threadId ?? bot?.threadId ?? ""] }), sameFields), dispatch = useStoreDispatch(), store = useStoreRef(), bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const compactAction = useContextAction(dispatch);
  const { threads, currentBotId } = useThreadRefs();
  const advanced = useAdvancedMode();
  // On a phone the composer is a dock: a round + (attach and every other tool), then one pill with the field, the mic and the voice button.
  const singleRow = useMediaQuery(PHONE_LAYOUT);
  // Simple mode on a wider screen: one pill holding a round +, the field, the mic and one round button in the bot's colour.
  const simpleDock = !advanced && !singleRow;
  const classicDesktop = Boolean(fileInputRef) && !singleRow;
  const sendKey = useSendKey(); const followUpDefault = useFollowUpDefault();
  const sendLabel = sendKeyLabel(sendKey);
  const threadId = group?.threadId ?? bot?.threadId ?? "";
  const currentGroupTask = group?.tasks?.find((task) => task.threadId === threadId);
  const groupBusyBotId = currentGroupTask?.busyBotId ?? (currentGroupTask?.working ? group?.busyBotId : (group?.threadId === threadId ? group?.busyBotId : null));
  const groupWorking = group ? openTaskWorking(group) : false;
  const busy = group ? Boolean(groupWorking || groupBusyBotId) : Boolean(bot?.busy);
  const statsActiveBot = group
    ? (members?.find((member) => member.id === groupBusyBotId)
      ?? (group.defaultResponder && group.defaultResponder.kind === "member"
        ? members?.find((member) => member.id === (group.defaultResponder as { kind: "member"; botId: string }).botId)
        : members?.[0]))
    : bot;
  const statsModel = statsActiveBot?.modelSelection?.model ?? null;
  const statsInstanceId = statsActiveBot?.modelSelection?.instanceId ?? null;
  const statsInstance = statsInstanceId
    ? state.instances.find((instance) => instance.instanceId === statsInstanceId)
    : null;
  const hideTurnsSteps = !group && isSingleWindowMainThread(bot, threadId, inForkPanel);
  const steerInstanceId = group
    ? members?.find((member) => member.id === groupBusyBotId)?.modelSelection.instanceId
    : bot?.modelSelection.instanceId;
  const canSteer =
    state.instances.find((i) => i.instanceId === steerInstanceId)?.capabilities?.queueing === true;
  // Visible branch only: an approval left on an abandoned branch must not block the composer.
  const approvals = pendingApprovals(group ? group.messages : bot ? visibleMessages(bot) : []);
  const required = approvals.find(blocksComposer);
  const approval = required ?? approvals[0];
  const blocking = Boolean(required);
  const asker = useStoreSelector((s) => s.bots.find((one) => one.id === approval?.message.inbox?.from.botId)), approvalBot = group
    ? members?.find((member) => member.id === approval?.message.from?.botId) ??
      members?.find((member) => member.id === groupBusyBotId)
    : asker ?? bot;
  const busyName = group
    ? (members?.find((b) => b.id === groupBusyBotId)?.name ??
      (groupWorking ? t("composer.busy.team") : t("composer.busy.aBot")))
    : (bot?.name ?? t("composer.busy.theBot"));
  const draftId = group
    ? `group:${group.id}:${group.threadId}`
    : `bot:${bot?.id ?? ""}:${bot?.threadId ?? ""}`;
  const [text, setText, attachments, setAttachments] = useComposerDraft(
    draftId,
    !group && bot && !state.config?.team ? `bot:${bot.id}` : undefined,
  );
  const attachmentPending = useDraftAttachmentPending(draftId);
  const failedSends = useFailedComposerSends(draftId); const picks = mentionPicksFor(draftId);
  const [channelMode, setChannelMode] = useComposerChannelMode(draftId);
  const editText = useCallback(
    (next: string) => {
      markDraftEdited(draftId);
      setText(next);
    },
    [draftId, setText],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      markDraftEdited(draftId);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  const restoreDraft = useCallback(
    (sent: ComposerDraftSnapshot) => {
      if (recoverFailedComposerSend(sent) === "restored") {
        restoreMentionPicks(sent.draftId, sent.mentions); if (sent.reply) onRestoreReply?.(sent.reply, sent.threadId);
      }
    },
    [onRestoreReply],
  );
  const addAttachments = useCallback(
    (next: Attachment[]) => appendDraftAttachments(draftId, next),
    [draftId],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      const removed = attachments.find((attachment) => attachment.id === id);
      if (removed?.kind === "image") releaseAttachmentImagePreview(removed);
      if (removed) discardUnsentUpload(removed);
      editAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    },
    [attachments, editAttachments],
  );
  const displayPasteInChatBox = useCallback(
    function displayPasteInChatBox(attachment: PasteAttachment) {
      const nextText = appendPastedText(text, attachment.text);
      editText(nextText);
      editAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setCaret(nextText.length);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextText.length, nextText.length);
      });
    },
    [text, editText, editAttachments],
  );
  const { recording, ready: micReady, speechError, toggle: toggleMic, stop: stopDictation } = useComposerDictation({ draftId, text, onText: editText });
  const [caret, setCaret] = useState(0);
  const imeComposingRef = useRef(false);
  const { enabled: stickersStoreEnabled, packs: stickerPacks } = useStickers();
  const stickersEnabled = state.config?.stickersEnabled !== false && stickersStoreEnabled;
  const [pasteSticker, setPasteSticker] = useState<{ file: File; previewUrl: string } | null>(null);
  const [pasteStickerBusy, setPasteStickerBusy] = useState(false);

  useEffect(() => {
    return () => {
      if (pasteSticker?.previewUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(pasteSticker.previewUrl);
      }
    };
  }, [pasteSticker]);
  const shellRef = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const slotInputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const caretRef = useRef(0);
  caretRef.current = caret;
  const focusOnOpen = useCallback(() => {
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const input = inputRef.current ?? slotInputRef.current;
    if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  const refocusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current ?? slotInputRef.current;
      if (!input || input.disabled || !composerShouldRefocus(document.activeElement, input)) return;
      const at = inputRef.current
        ? Math.min(caretRef.current, input.value.length)
        : Math.min(input.selectionStart ?? input.value.length, input.value.length);
      input.focus();
      input.setSelectionRange(at, at);
    });
  }, []);
  // Touch screens are skipped: focusing there pops the on-screen keyboard over the conversation.
  useEffect(() => {
    const frame = requestAnimationFrame(focusOnOpen);
    return () => cancelAnimationFrame(frame);
  }, [focusOnOpen]);
  const replyToId = replyTo?.id ?? null;
  const focusedReplyRef = useRef(replyToId);
  useEffect(() => {
    const previous = focusedReplyRef.current;
    focusedReplyRef.current = replyToId;
    if (!replyTargetTakesFocus(previous, replyToId)) return;
    const frame = requestAnimationFrame(focusOnOpen);
    return () => cancelAnimationFrame(frame);
  }, [replyToId, focusOnOpen]);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const commandListRef = useRef<HTMLDivElement>(null);

  const botSupportsImages = (candidate?: Bot) =>
    Boolean(
      candidate &&
        state.instances.find((i) => i.instanceId === candidate.modelSelection.instanceId)?.capabilities?.images,
    );
  const imageTargetsSupport = (message: string, mode: "chat" | "goal") => {
    if (!group) return botSupportsImages(bot);
    if (mode === "goal") {
      return botSupportsImages(goalCoordinatorForComposer(message, members ?? [], group, picks.ids(message)) ?? undefined);
    }
    const route = roomRouteForComposer(message, members ?? [], group, picks.ids(message));
    return route.ambiguous || (route.responders.length > 0 && route.responders.every(botSupportsImages));
  };
  const typedGoalText = !group?.dm ? goalTextFromComposer(text) : null;
  const effectiveText = typedGoalText ?? text;
  const effectiveChannelMode = typedGoalText !== null ? "goal" : channelMode;
  const engineSupportsImages = imageTargetsSupport(effectiveText, effectiveChannelMode);

  const slash = composerSlashTrigger(text, caret);
  const locale = activeLocale();
  const slashSkills = useSlashSkills(group ? undefined : bot?.id, threadId, Boolean(slash) && slash?.start !== dismissedSlashAt);
  const canLearn = skillAuthoringEnabled(state.config) &&
    (group ? (members ?? []).some((member) => supportsAgents(state.instances, member)) : supportsAgents(state.instances, bot));
  const commandCandidates = useMemo(() => {
    if (!slash || slash.start === dismissedSlashAt) return [];
    const available: ComposerSlashCommand[] = [];
    const builtIns = slash.start === 0; // Built-in commands only work at the start of a message; skills can be named anywhere.
    if (builtIns && !group?.dm) available.push({
      kind: "command",
      id: "goal",
      label: "/goal",
      description: t(group ? "composer.command.goalDesc" : "composer.command.goalBotDesc"),
    });
    if (builtIns && canLearn) {
      available.push({
        kind: "command",
        id: "learn",
        label: "/learn",
        description: t("composer.command.learnDesc"),
      });
    }
    if (builtIns && !group && supportsAgents(state.instances, bot)) available.push({
      kind: "command",
      id: "setup",
      label: "/setup",
      description: t("composer.command.setupDesc"),
    });
    if (builtIns && !group && bot) {
      available.push({
        kind: "command",
        id: "compact",
        label: "/compact",
        description: t("composer.command.compactDesc"),
      });
    }
    if (builtIns && !group && bot?.singleWindowMode === true) {
      available.push({
        kind: "command",
        id: "new",
        label: "/new",
        description: t("composer.command.newDesc"),
      });
    }
    available.push(...skillSlashCommands(slashSkills));
    return available.filter((command) => slashCommandMatches(command, slash.query));
  }, [slash, dismissedSlashAt, group, bot, canLearn, state.instances, locale, slashSkills]);
  const commandPickerOpen = commandCandidates.length > 0;

  const mention = mentionQueryAt(text, caret); const teammates = useTeammates(); const viewer = useViewerEmail();
  const candidates = useMemo(() => {
    if (!mention || mention.start === dismissedAt) return [];
    const pool: MentionChoice[] = group
      ? [
          ...(!group.dm ? [{ id: "__everyone__", name: "everyone" }] : []),
          ...(members ?? []).map((member) => ({ id: member.id, name: member.name, bot: member })),
        ]
      : bots
          .filter((member) => member.id !== bot?.id && !member.hidden && !hiddenFromSidebar(member, viewer))
          .map((member) => ({ id: member.id, name: member.name, bot: member }));
    return mentionChoicesForQuery([...pool, ...teammateChoices(teammates.people), DEVS_CHOICE], mention.query);
  }, [mention, dismissedAt, bots, bot?.id, group, members, teammates, viewer]);
  const mentionEveryoneCount = (members ?? []).filter((member) => !member.hidden).length;
  const mentionPickerOpen = candidates.length > 0;
  const commandMotion = useMenuMotion(commandPickerOpen);
  const mentionMotion = useMenuMotion(mentionPickerOpen);

  useEffect(
    () => setHighlight(0),
    [mention?.start, mention?.query, slash?.start, slash?.query],
  );

  useEffect(() => {
    if (!commandPickerOpen) return;
    setHighlight((current) => Math.min(current, commandCandidates.length - 1));
  }, [commandCandidates.length, commandPickerOpen]);

  useEffect(() => {
    if (!commandPickerOpen) return;
    commandListRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, commandPickerOpen]);

  useEffect(() => {
    if (!mentionPickerOpen) return;
    mentionListRef.current
      ?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, mentionPickerOpen]);

  const pickMention = (peer: MentionChoice) => {
    if (!mention) return;
    const after = text.slice(caret);
    const next = `${text.slice(0, mention.start)}@${peer.name} ${after}`;
    picks.pick(peer); editText(next);
    const newCaret = mention.start + peer.name.length + 2;
    setCaret(newCaret);
    setDismissedAt(mention.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(newCaret, newCaret);
    });
  };

  const pickCommand = (command: ComposerSlashCommand | undefined) => {
    if (!slash || !command) return;
    const spaceAfter = /^\s/.test(text.slice(slash.end)) ? "" : " ";
    const replacement = command.kind === "skill" ? `${command.label}${spaceAfter}`
      : builtInCommandText(command.id);
    const next = replaceComposerSlashTrigger(text, slash, replacement);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    setChannelMode(command.kind === "command" && command.id === "goal" ? "goal" : "chat");
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const sharedChat = Boolean(state.config?.team && !group && profile?.tasks?.some((task) => task.threadId === threadId && !task.private));
  const queuedMessages = sharedChat ? [] : state.queued ?? [];
  const pendingCount = queuedMessages.length;
  const canSteerQueued = composerCanSteerQueuedMessages(
    busy,
    locked,
    pendingCount,
    blocking,
  );
  const [steering, setSteering] = useState(false);
  const interruptTurn = () => {
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId });
  };
  const queueHeadId = queuedMessages[0]?.queueId;
  const steerQueued = () => {
    if (!queueHeadId) return;
    setSteering(true);
    const settle = () => setSteering(false);
    if (group && canSteer) {
      dispatch({ type: "steerGroupQueued", groupId: group.id, threadId, queueId: queueHeadId, onError: settle, onSettled: settle });
    } else if (group) {
      dispatch({ type: "interruptGroup", groupId: group.id, threadId, onError: settle });
    } else if (bot && canSteer) {
      dispatch({ type: "steerQueued", botId: bot.id, threadId, queueId: queueHeadId, onError: settle, onSettled: settle });
    } else if (bot) {
      dispatch({ type: "interrupt", botId: bot.id, threadId, onError: settle });
    }
  };
  useEffect(() => setSteering(false), [threadId, queueHeadId]);
  // Only a confirmed removal hands the words back, so a message that already drained into a turn is never resent.
  const editQueued = (queueId: string) => {
    const queued = queuedMessages.find((item) => item.queueId === queueId);
    if (!queued) return;
    const targetDraftId = draftId;
    const targetThreadId = threadId;
    const targetBotId = bot?.id;
    const targetGroupId = group?.id;
    const onCancelled = () => {
      const currentState = store.state();
      const threadMessages = inForkPanel && currentState.forkPanel?.threadId === targetThreadId
        ? currentState.forkPanel.messages
        : targetGroupId
          ? currentState.groups.find((g) => g.id === targetGroupId && g.threadId === targetThreadId)?.messages
          : targetBotId
            ? currentState.bots.find((b) => b.id === targetBotId && b.threadId === targetThreadId)?.messages
            : undefined;
      const { display } = applyQueuedEditRestore(queued, threadMessages, {
        prependText: (text) => prependComposerDraft(targetDraftId, text),
        appendAttachments: (citations) => appendDraftAttachments(targetDraftId, citations),
        restoreReply: onRestoreReply
          ? (message) => {
              if (targetDraftId === draftIdRef.current) focusedReplyRef.current = message.id;
              onRestoreReply(message, targetThreadId);
            }
          : undefined,
      });
      if (targetDraftId !== draftIdRef.current) return;
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(display.length, display.length);
      });
    };
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId, onCancelled });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId, onCancelled });
  };
  const steerAgainUntilRef = useRef(0);
  const prevPendingCountRef = useRef(pendingCount);
  useEffect(() => {
    const expiresAt = doubleEnterSteerWindowExpiresAt(
      prevPendingCountRef.current,
      pendingCount,
      busy,
      canSteer,
    );
    if (expiresAt !== null) steerAgainUntilRef.current = expiresAt;
    prevPendingCountRef.current = pendingCount;
  }, [pendingCount, busy, canSteer]);
  useEffect(() => {
    if (!busy || pendingCount === 0) {
      setSteering(false);
      return;
    }
    if (!steering) return;
    const timeout = window.setTimeout(() => setSteering(false), 20_000);
    return () => window.clearTimeout(timeout);
  }, [busy, pendingCount, steering]);
  const localInput = useRef<HTMLInputElement>(null);
  const fileInput = fileInputRef ?? localInput;
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const uploadImage = useCallback((file: File) => uploadDraftImage(draftId, file), [draftId]);
  const pickFiles = async (picked: FileList | readonly File[] | null) => {
    if (!picked?.length) return;
    changeDraftAttachmentPending(draftId, true);
    try {
      const { attachments: added, notice } = await intakeFilesWithNotice(Array.from(picked), {
        allowImages: engineSupportsImages,
        getPath: pathForFile,
        uploadImage,
        imageSlots: imageSlotsLeft(attachments),
        imageBytes: imageBytesLeft(attachments),
      });
      if (added.length) addAttachments(added);
      if (notice) setAttachmentNotice(notice);
    } finally {
      changeDraftAttachmentPending(draftId, false);
    }
    refocusInput();
  };

  const hasContent = Boolean(effectiveText.trim()) || attachments.length > 0;
  const onCall = useOnCall();
  const media = useLiveMedia();
  const callTarget = group?.id ?? bot?.id;
  const calling = callTarget !== undefined && (onCall === callTarget || (isLiveCallRunning(media.phase) && media.botId === callTarget));
  const mayAct = useMayAct(), mayStop = !sharedChat || mayAct(profile?.tasks?.find((task) => task.threadId === threadId)?.askedBy);
  const stoppable = (busy || Boolean(!group && bot?.waitingForTeammates)) && mayStop;
  // Simple mode's round button is the call, Send while there is text, and Stop while the bot works.
  const stopInSlot = simpleDock && stoppable && !locked && !hasContent && !calling;
  const callShown = !simpleDock || (!hasContent && !stopInSlot);
  const slot = slotColors(bot?.color, Boolean(group));
  // A one-to-one bot at work: Enter does the chosen follow-up and Ctrl/⌘ with it the other one. Rooms keep their own queue.
  const followUpFor = (alternate: boolean) => resolveFollowUp({ running: busy && !group && Boolean(bot), alternate, preferred: followUpDefault, canSteer }) ?? undefined;
  const steersNow = group ? canSteer : followUpFor(false) === "steer";
  const sendNames = sendLabels({ simple: !advanced, busy, canSteer: steersNow, name: busyName, sendLabel });
  const retryFailedSend = (failed: FailedComposerSend) => {
    if (failed.stickerId) {
      if (locked || !stickersEnabled || failed.threadId !== threadId || !stickerTarget) return;
      forgetFailedComposerSend(draftId, failed.id);
      dispatchSticker(dispatch, stickerTarget, failed.threadId, failed.stickerId, failed);
      return;
    }
    const failedMode = failed.channelMode ?? "chat";
    if (failed.requestText.includes("<attached-image ") && !imageTargetsSupport(failed.requestText, failedMode)) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    forgetFailedComposerSend(draftId, failed.id);
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId, mentions: failed.mentions,
      onError: () => {
        rememberFailedComposerSend(draftId, {
          sendId: failed.sendId,
          text: failed.text,
          requestText: failed.requestText,
          replyToId: failed.replyToId,
          threadId: failed.threadId, mentions: failed.mentions,
          channelMode: failed.channelMode,
          followUp: failed.followUp,
        });
      },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, mode: failedMode, ...retry });
    } else if (bot) {
      dispatch({ type: "send", botId: bot.id, mode: failedMode, followUp: failed.followUp, ...retry });
    }
  };
  const send = (followUp: FollowUp | undefined = followUpFor(false)) => {
    if (locked || attachmentPending) return;
    if (
      attachments.some((attachment) => attachment.kind === "image") &&
      !imageTargetsSupport(effectiveText, effectiveChannelMode)
    ) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    if (!group && bot && attachments.length === 0 && /^\/compact$/i.test(effectiveText.trim())) {
      if (busy || compactAction.pending || compactAction.isPending()) {
        dispatch({ type: "error", message: t("contextWarning.busy") });
        return;
      }
      stopDictation();
      const prevText = text;
      const revision = draftRevision(draftId);
      setText("");
      setAttachments([]);
      picks.clear();
      onConsumeReply?.();
      setChannelMode("chat");
      void compactAction.run(`/api/bots/${bot.id}/compact`, { threadId }).then((res) => {
        if (res.status === "error" && draftRevision(draftId) === revision) restoreComposerDraft(draftId, { text: prevText, attachments: [] });
      });
      return;
    }
    if (!group && bot?.singleWindowMode === true && !busy && attachments.length === 0 && /^\/(?:new|reset)$/i.test(effectiveText.trim())) {
      stopDictation();
      const prevText = text;
      const revision = draftRevision(draftId);
      setText("");
      setAttachments([]);
      picks.clear();
      onConsumeReply?.();
      setChannelMode("chat");
      void api<{ ok?: boolean; message?: Message | null; threadId?: string }>(`/api/bots/${bot.id}/start-fresh`, {
        method: "POST",
        body: JSON.stringify({ threadId }),
      })
        .then((res) => {
          const targetThreadId = res?.threadId ?? threadId;
          if (res?.message) {
            dispatch({ type: "messageAdded", threadId: targetThreadId, message: res.message });
          }
          resetThreadSessionStatsOnFreshStart(targetThreadId, { botId: bot.id });
        })
        .catch((cause) => {
          if (draftRevision(draftId) === revision) restoreComposerDraft(draftId, { text: prevText, attachments: [] });
          dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
        });
      return;
    }
    const composed = composeMessage(serializeThreadRefs(effectiveText, threads, currentBotId), attachments);
    if (!composed) return;
    stopDictation();
    const body = restoredRequestText(draftId) ?? composed;
    const dataContext = dataContextFor(body, store.state().computerOpen ? store.state().dataView : null, !group && bot ? { botId: bot.id, threadId } : undefined);
    const sentDraft: ComposerDraftSnapshot = {
      draftId,
      revision: draftRevision(draftId),
      sendId: restoredSendId(draftId) ?? randomUuid(),
      text,
      requestText: body,
      attachments: [...attachments],
      reply: replyTo ?? null,
      replyToId: replyTo?.id,
      threadId,
      channelMode: effectiveChannelMode, mentions: picks.ids(body), followUp,
    };
    if (group) {
      const points = effectiveChannelMode === "goal" ? null : takePointedChips(threadId);
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: body,
        sendId: sentDraft.sendId,
        replyToId: replyTo?.id,
        threadId,
        mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(points ? { pointed: points.pointed } : {}),
        onError: () => { points?.restore(); restoreDraft(sentDraft); },
      });
      roomMessageSent(effectiveChannelMode, busy);
    } else if (bot) {
      const points = effectiveChannelMode === "goal" ? null : takePointedChips(threadId);
      const page = effectiveChannelMode === "goal" ? undefined : openPageFor(threadId);
      dispatch({
        type: "send", botId: bot.id, text: body, sendId: sentDraft.sendId, replyToId: replyTo?.id, threadId, dataContext, mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(points ? { pointed: points.pointed } : {}), ...(page ? { openPage: page } : {}), ...(followUp ? { followUp } : {}),
        onError: () => { points?.restore(); restoreDraft(sentDraft); },
      });
      directMessageSent(state.instances, bot.modelSelection?.instanceId, busy && followUp !== "steer");
    }
    setText("");
    setAttachments([]); picks.clear();
    onConsumeReply?.();
    setChannelMode("chat");
  };

  const stickerTarget = group ? { type: "sendGroup" as const, groupId: group.id }
    : bot ? { type: "send" as const, botId: bot.id } : null;
  const sendSticker = (sticker: StickerRecord, clearText: boolean) => {
    if (locked || !stickersEnabled || !stickerTarget) return;
    const revision = draftRevision(draftId);
    const mentions = picks.ids(text);
    stopDictation();
    if (clearText) {
      setText("");
      picks.clear();
      setDismissedAt(null);
      setDismissedSlashAt(null);
    }
    onConsumeReply?.();
    setChannelMode("chat");
    dispatchSticker(dispatch, stickerTarget, threadId, sticker.id, {
      replyToId: replyTo?.id,
      saved: !clearText,
      restore: () => {
        if (draftRevision(draftId) !== revision) return;
        if (clearText) {
          restoreComposerDraft(draftId, { text, attachments, channelMode });
          restoreMentionPicks(draftId, mentions);
        }
        if (replyTo) onRestoreReply?.(replyTo, threadId);
      },
    });
    if (group) roomMessageSent("chat", busy);
    else if (bot) directMessageSent(state.instances, bot.modelSelection?.instanceId, busy);
  };

  const uploadTarget = useRef<typeof sendSticker | null>(null);
  useLayoutEffect(() => {
    uploadTarget.current = locked || !stickersEnabled || !stickerTarget ? null : sendSticker;
    return () => { uploadTarget.current = null; };
  });
  const uploadEpoch = useRef(0);
  useLayoutEffect(() => {
    setPasteSticker(null);
    setPasteStickerBusy(false);
    return () => { uploadEpoch.current++; };
  }, [draftId]);
  const confirmPasteSticker = async () => {
    if (!pasteSticker || pasteStickerBusy || !uploadTarget.current) return;
    const epoch = uploadEpoch.current;
    const revision = draftRevision(draftId);
    setPasteStickerBusy(true);
    try {
      let packId = stickerPacks[0]?.id;
      if (!packId) {
        const created = await createStickerPackApi(t("stickers.library.defaultPackName"));
        packId = created.id;
      }
      const dataBase64 = await readStickerFileAsBase64(pasteSticker.file);
      const res = await uploadStickersApi(packId, [
        { filename: pasteSticker.file.name || "pasted-sticker.png", dataBase64 },
      ]);
      const current = epoch === uploadEpoch.current;
      const send = current && draftRevision(draftId) === revision ? uploadTarget.current : null;
      finishStickerUpload(res, send ? (sticker) => send(sticker, false) : undefined);
      if (current && (res.imported.length || res.duplicates)) setPasteSticker(null);
    } catch (err) {
      showStickerToast(err instanceof Error ? err.message : t("stickers.saveFailed"));
    } finally {
      if (epoch === uploadEpoch.current) setPasteStickerBusy(false);
    }
  };

  const pasteCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pasteCaret.current;
    if (at === null) return;
    pasteCaret.current = null;
    inputRef.current?.setSelectionRange(at, at);
  }, [text]);

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = clipboardFilesToAttach(e.clipboardData);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void pickFiles(pastedFiles);
      return;
    }
    const imageFiles = clipboardImageFiles(e.clipboardData);
    if (imageFiles.length > 0 || clipboardHasImages(e.clipboardData)) {
      e.preventDefault();
      if (stickersEnabled && imageFiles.length > 0 && !engineSupportsImages) {
        if (pasteStickerBusy) return;
        const file = imageFiles[0]!;
        const previewUrl = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : "";
        setPasteSticker({ file, previewUrl });
        return;
      }
      if (!engineSupportsImages) {
        dispatch({
          type: "error",
          message: t("composer.error.noImages"),
        });
        return;
      }
      if (!imageFiles.length) {
        dispatch({ type: "error", message: t("composer.error.clipboardImage") });
        return;
      }
      const kept = imagesThatFit(imageFiles, imageSlotsLeft(attachments), setAttachmentNotice, imageBytesLeft(attachments));
      changeDraftAttachmentPending(draftId, true);
      void (async () => {
        try {
          const results = await Promise.allSettled(kept.map(uploadImage));
          for (const result of results) {
            if (result.status === "rejected") {
              dispatch({
                type: "error",
                message: result.reason instanceof Error ? result.reason.message : "image upload failed",
              });
            }
          }
        } finally {
          changeDraftAttachmentPending(draftId, false);
        }
      })();
      return;
    }
    const pasted = e.clipboardData.getData("text/plain");
    const reference = threadTokenFromPaste(pasted, threads, currentBotId);
    if (reference) {
      e.preventDefault();
      const start = e.currentTarget.selectionStart ?? text.length;
      const end = e.currentTarget.selectionEnd ?? start;
      const { lead, trail } = threadTokenSpacing(text, start, end);
      const token = lead + reference.token + trail;
      editText(text.slice(0, start) + token + text.slice(end));
      const at = start + token.length;
      setCaret(at);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(at, at);
      });
      return;
    }
    if (!isLongPaste(pasted)) return;
    e.preventDefault();
    const start = e.currentTarget.selectionStart;
    const end = e.currentTarget.selectionEnd;
    if (start !== end) {
      editText(`${text.slice(0, start)}${text.slice(end)}`);
      setCaret(start);
      pasteCaret.current = start;
    }
    editAttachments((prev) => [...prev, pasteAttachment(pasted)]);
  };

  const slotContext = useMemo<UiExtensionContext>(
    () => ({
      mode: advanced ? "advanced" : "simple",
      surface: window.ogb?.remoteClient?.active ? "paired" : window.ogb ? "desktop" : "web",
    }),
    [advanced],
  );
  const catalog = useUiCatalog();
  const composerSlotEntry = useUiSlotEntry("composer", slotContext);
  const composerSlotHasIssue = catalog.issues.some((issue) => issue.slot === "composer");
  const connected = useStoreSelector((s) => composerSlotEntry || composerSlotHasIssue ? s.connected : true);
  const composerSlotKey = composerSlotEntry
    ? `${composerSlotEntry.id}@${composerSlotEntry.version}:${composerSlotEntry.entry}`
    : null;
  const composerSlotKeyRef = useRef(composerSlotKey);
  composerSlotKeyRef.current = composerSlotKey;
  const [composerSlotFaultKey, setComposerSlotFaultKey] = useState<string | null>(null);
  const composerSlotFaulted = Boolean(composerSlotKey && composerSlotFaultKey === composerSlotKey);
  const ownerName = group ? group.name : (bot?.name ?? "");
  const composerSlotPlaceholder = composerPlaceholder({
    simple: !advanced,
    locked: setupLocked,
    approval: blocking,
    attaching: attachmentPending,
    listening: recording,
    replying: Boolean(replyTo),
    busy,
    canSteer: steersNow,
    queued: pendingCount > 0,
    busyName,
    sendLabel,
    group,
    members: members ?? [],
    jevOn: jevRoomRoutingOn(state.config),
    goal: channelMode === "goal",
    botName: bot?.name ?? "",
    setupHint: group ? null : setupRequestPlaceholder(bot, threadId),
  });

  const useSlot = Boolean(composerSlotEntry || composerSlotHasIssue);
  const [desktopHost, setDesktopHost] = useState<HTMLElement | null>(null);
  const mountDesktop = (container: HTMLElement) => {
    setDesktopHost(container);
    return () => setDesktopHost((current) => current === container ? null : current);
  };
  const nativeLayout = !useSlot || Boolean(desktopHost);
  const tall = useTallPill(shellRef, nativeLayout && simpleDock);
  const multiline = simpleDock && (tall || text.includes("\n"));
  const stacked = useStackedField(inputRef, nativeLayout && advanced && !singleRow, text);
  const [fieldHosts, setFieldHosts] = useState<{ field: HTMLElement; tools: HTMLElement; reply: HTMLElement } | null>(null);
  const composerSnapshot = useMemo<ChatBodyComposerSnapshot>(() => {
    const zh = locale.startsWith("zh");
    return {
      slot: "composer",
      ownerId: group?.id ?? bot?.id ?? "",
      ownerName,
      threadId,
      draft: text,
      placeholder: composerSlotPlaceholder,
      sendKey,
      busy,
      stoppable,
      locked,
      blockingApproval: blocking,
      attachmentPending,
      canSend: hasContent && !locked && !blocking && !attachmentPending,
      connected,
      progressText: busy ? t("sidebar.preview.working") : null,
      replyPreview: replyTo ? (replyTo.text ?? "").slice(0, 120) : null,
      attachments: attachments.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.kind === "image"
          ? item.name
          : item.kind === "file"
            ? item.name
            : item.kind === "paste"
              ? `${item.text.length} chars`
              : item.quote.slice(0, 40),
        previewUrl: item.kind === "image" ? item.previewUrl : undefined,
      })),
      failedSends: failedSends.map((failed) => ({
        id: failed.id,
        text: t("composer.failed.notSent", { text: failed.text.trim() || t("composer.failed.attachment") }),
      })),
      labels: {
        send: sendNames.label || (zh ? "发送" : "Send"),
        compactSend: singleRow ? t(!busy ? "chat.send" : steersNow ? "composer.followUp.steer" : "composer.followUp.queue") : undefined,
        stop: t("chat.stop"),
        attach: t("composer.attach"),
        clearReply: t("common.cancel"),
        retry: t("chat.retry"),
        dismiss: t("composer.failed.dismiss"),
        offline: zh ? "连接暂时中断…" : "Reconnecting…",
      },
    };
  }, [
    locale,
    group?.id,
    bot?.id,
    ownerName,
    threadId,
    text,
    composerSlotPlaceholder,
    sendKey,
    busy,
    stoppable,
    locked,
    blocking,
    attachmentPending,
    hasContent,
    connected,
    replyTo,
    attachments,
    failedSends,
    sendNames.label,
    singleRow,
    steersNow,
  ]);

  const submit = (alternate = false) => {
    if (canSteer && doubleEnterSteersQueue(steerAgainUntilRef.current, Date.now(), pendingCount, hasContent)) {
      steerAgainUntilRef.current = 0;
      steerQueued();
      return;
    }
    send(followUpFor(alternate));
  };

  const composerHandlers = {
    setDraft: (next: string) => editText(next),
    send: (options?: { readonly alternate?: boolean }) => submit(options?.alternate),
    stop: () => interruptTurn(),
    attachFiles: async (files: readonly File[]) => {
      await pickFiles(files);
    },
    pasteClipboard: async (input: ChatBodyPasteInput): Promise<boolean> => {
      const files = input.files ?? [];
      const images = input.images ?? [];
      if (files.length > 0) {
        await pickFiles(images.length > 0 ? [...files, ...images] : files);
        return true;
      }
      if (images.length > 0) {
        if (!engineSupportsImages) {
          dispatch({ type: "error", message: t("composer.error.noImages") });
          return true;
        }
        const kept = imagesThatFit(
          [...images],
          imageSlotsLeft(attachments),
          setAttachmentNotice,
          imageBytesLeft(attachments),
        );
        changeDraftAttachmentPending(draftId, true);
        try {
          const results = await Promise.allSettled(kept.map(uploadImage));
          for (const result of results) {
            if (result.status === "rejected") {
              dispatch({
                type: "error",
                message: result.reason instanceof Error ? result.reason.message : "image upload failed",
              });
            }
          }
        } finally {
          changeDraftAttachmentPending(draftId, false);
        }
        refocusInput();
        return true;
      }
      if (input.text && isLongPaste(input.text)) {
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (typeof start === "number" && typeof end === "number" && start !== end) {
          const from = Math.max(0, Math.min(start, end, text.length));
          const to = Math.max(from, Math.min(Math.max(start, end), text.length));
          editText(`${text.slice(0, from)}${text.slice(to)}`);
          setCaret(from);
        }
        editAttachments((prev) => [...prev, pasteAttachment(input.text!)]);
        return true;
      }
      return false;
    },
    removeAttachment: (id: string) => removeAttachment(id),
    clearReply: () => onClearReply?.(),
    retryFailed: (id: string) => {
      const target = failedSends.find((item) => item.id === id);
      if (target) retryFailedSend(target);
    },
    dismissFailed: (id: string) => forgetFailedComposerSend(draftId, id),
    registerInput: (input: HTMLTextAreaElement | null) => {
      slotInputRef.current = input;
    },
  };
  const composerHandlersRef = useRef(composerHandlers);
  composerHandlersRef.current = composerHandlers;

  const composerBridgeRef = useRef<{
    bridge: ReturnType<typeof createSlotSnapshotBridge<ChatBodyComposerSnapshot>>;
    api: ChatBodyComposerSlotApi;
  } | null>(null);
  if (!composerBridgeRef.current) {
    const bridge = createSlotSnapshotBridge(composerSnapshot);
    const api: ChatBodyComposerSlotApi = {
      slot: "composer",
      snapshot: () => bridge.snapshot(),
      subscribe: (listener) => bridge.subscribe(listener),
      setDraft: (next) => composerHandlersRef.current.setDraft(next),
      send: (options) => composerHandlersRef.current.send(options),
      stop: () => composerHandlersRef.current.stop(),
      attachFiles: (files) => composerHandlersRef.current.attachFiles(files),
      pasteClipboard: (input) => composerHandlersRef.current.pasteClipboard(input),
      removeAttachment: (id) => composerHandlersRef.current.removeAttachment(id),
      clearReply: () => composerHandlersRef.current.clearReply(),
      retryFailed: (id) => composerHandlersRef.current.retryFailed(id),
      dismissFailed: (id) => composerHandlersRef.current.dismissFailed(id),
      registerInput: (input) => composerHandlersRef.current.registerInput(input),
      mountField: (field, tools, reply, file) => {
        fileInput.current = file;
        setFieldHosts({ field, tools, reply });
        return () => {
          if (fileInput.current === file) fileInput.current = null;
          setFieldHosts((current) => current?.field === field ? null : current);
        };
      },
    };
    composerBridgeRef.current = { bridge, api };
  }
  composerBridgeRef.current.bridge.setErrorHandler(() => {
    slotInputRef.current = null;
    setComposerSlotFaultKey(composerSlotKeyRef.current);
  });
  useLayoutEffect(() => {
    composerBridgeRef.current?.bridge.update(composerSnapshot);
  }, [composerSnapshot]);

  const phraseButton = (
    <QuickPhrasePopover disabled={locked || blocking} simpleDock={simpleDock} singleRow={singleRow}
      isComposing={() => imeComposingRef.current}
      onInsert={(content) => {
        const input = inputRef.current ?? slotInputRef.current;
        const next = insertPhraseAtSelection(text, content, input?.selectionStart, input?.selectionEnd);
        editText(next.text);
        setCaret(next.caret);
        requestAnimationFrame(() => {
          input?.focus();
          input?.setSelectionRange(next.caret, next.caret);
        });
      }} />
  );

  useLayoutEffect(() => {
    if (desktopHost || fieldHosts) focusOnOpen();
  }, [desktopHost, fieldHosts, focusOnOpen]);

  const basicComposerFallback = (
    <BasicChatComposer
      ownerName={ownerName}
      draft={text}
      sendKey={sendKey}
      busy={busy}
      stoppable={stoppable}
      locked={locked || blocking}
      connected={connected}
      progressText={busy ? t("sidebar.preview.working") : null}
      onDraftChange={editText}
      onSend={submit}
      onStop={interruptTurn}
    />
  );

  const textField = (
    <MentionTextarea
      data-chat-body-input={desktopHost || fieldHosts ? "" : undefined}
      wrapperClassName={fieldHosts || singleRow || simpleDock ? undefined : cn("@max-[30rem]/composer:order-first @max-[30rem]/composer:basis-full", stacked && "order-first basis-full")}
      inputRef={inputRef}
      peers={[...(group ? members ?? [] : bots.filter((member) => member.id !== bot?.id)), ...teammates.peers]}
      everyone={Boolean(group && !group.dm)}
      dir="auto"
      rows={1}
      value={text}
      onInput={(e) => {
        if (recording) stopDictation();
        editText(e.currentTarget.value);
        setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
        setDismissedAt(null);
        setDismissedSlashAt(null);
      }}
      onCompositionStart={() => { imeComposingRef.current = true; }}
      onCompositionEnd={() => { imeComposingRef.current = false; }}
      onPaste={handlePaste}
      onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
      onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
      onKeyDown={(e) => {
        // An input method's confirming Enter and arrows pick its own candidates, not a mention or command.
        if (imeComposingRef.current || imeComposing(e.nativeEvent)) return;
        if (
          !group
          && bot
          && attachments.length === 0
          && /^\/compact$/i.test(effectiveText.trim())
          && sendsMessage(e.nativeEvent, sendKey)
        ) {
          e.preventDefault();
          send();
          return;
        }
        if (
          !group
          && bot?.singleWindowMode === true
          && !busy
          && attachments.length === 0
          && /^\/(?:new|reset)$/i.test(effectiveText.trim())
          && sendsMessage(e.nativeEvent, sendKey)
        ) {
          e.preventDefault();
          send();
          return;
        }
        if (commandPickerOpen) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const delta = e.key === "ArrowDown" ? 1 : -1;
            setHighlight((current) =>
              (current + delta + commandCandidates.length) % commandCandidates.length,
            );
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            pickCommand(commandCandidates[highlight]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            setDismissedSlashAt(slash?.start ?? null);
            return;
          }
        }
        if (mentionPickerOpen) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const delta = e.key === "ArrowDown" ? 1 : -1;
            setHighlight((h) => (h + delta + candidates.length) % candidates.length);
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            pickMention(candidates[highlight]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            setDismissedAt(mention?.start ?? null);
            return;
          }
        }
        if (onClearReply && escapeCancelsReply(e.nativeEvent, { replying: Boolean(replyTo), recording })) {
          e.preventDefault();
          onClearReply();
          return;
        }
        if (e.key === "ArrowUp" && !hasContent && onEditLast) {
          e.preventDefault();
          onEditLast();
          return;
        }
        if (sendsMessage(e.nativeEvent, sendKey)) {
          e.preventDefault();
          submit(alternateSend(e.nativeEvent, sendKey));
        }
        if (e.key === "Escape" && recording) stopDictation();
      }}
      disabled={blocking || locked}
      aria-busy={bot?.awaitingThreadSnapshot || undefined}
      placeholder={composerSlotPlaceholder}
      aria-label={t("composer.placeholder.bot", { name: group ? group.name : (bot?.name ?? "") })}
      className={fieldHosts ? "doro-ext-chat-composer-input block placeholder:text-ink-tertiary" : cn(
        "block max-h-[9rem] w-full resize-none overflow-y-auto bg-transparent placeholder:text-ink-tertiary focus:outline-none",
        !simpleDock && "px-1 text-[15px]",
        simpleDock ? "min-h-7 px-0.5 py-1 text-[14px] leading-5" : "min-h-6 py-1 leading-6",
      )}
    />
  );
  const voiceControls = (
    <>
      {!locked && !busy && micReady && (
        <button
          onClick={toggleMic}
          aria-label={recording ? t("composer.dictation.stop") : t("composer.dictation.start")}
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full",
            simpleDock ? "size-7" : "size-8",
            recording
              ? "animate-pulse bg-danger/20 text-danger"
              : advanced || singleRow ? "text-ink-secondary hover:bg-raised hover:text-ink" : SIMPLE_CONTROL,
          )}
          title={recording ? t("composer.dictation.stopHint") : t("composer.dictation.hint")}
        >
          <Mic size={16} strokeWidth={1.75} absoluteStrokeWidth className="[&_rect]:fill-current" />
        </button>
      )}
      {callShown && bot && !group && <CallButton bot={bot} placement="composer" fill={advanced || singleRow ? undefined : slot.fill} ink={slot.ink} inverse={singleRow} />}
      {callShown && group && !advanced && <GroupCallButton group={group} members={members ?? []} placement="composer" fill={slot.fill} ink={slot.ink} />}
    </>
  );
  const followUpMenu = followUpFor(false) && hasContent
    ? { choices: followUpChoices(followUpDefault, canSteer), name: busyName, sendKey: sendLabel, alternateKey: alternateSendLabel(sendKey) }
    : undefined;
  const composerLayout = nativeLayout && (
    <BasicChatErrorBoundary resetKey={draftId} fallback={basicComposerFallback}>
      <div ref={shellRef} data-tour="composer" data-look="composer" data-multiline={multiline ? "" : undefined} className={cn("@container/composer relative z-[1]", singleRow ? "flex items-end gap-2" : simpleDock ? cn(SIMPLE_COMPOSER, multiline ? "rounded-[18px]" : "rounded-[22px]") : cn("rounded-2xl px-2 py-1.5", ELEVATED_FLOAT))}>
        {singleRow && !locked && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              aria-label={t("composer.attach")}
              title={t("composer.attach")}
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-composer text-ink ring-1 ring-composer-ring transition-colors hover:bg-ink/[0.1]"
            >
              <Paperclip size={18} strokeWidth={1.75} absoluteStrokeWidth />
            </button>
          </div>
        )}
        <div className={singleRow ? cn("min-w-0 flex-1 rounded-[26px] px-3 py-1.5", ELEVATED_FLOAT) : "contents"}>
          {replyTo && <ComposerReplyStrip message={replyTo} fallbackName={bot?.name} onClear={onClearReply} />}
          <div data-composer-row className={cn("flex items-end", simpleDock ? "gap-1.5" : "gap-1", !singleRow && !simpleDock && "@max-[30rem]/composer:flex-wrap", stacked && "flex-wrap")}>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                void pickFiles(e.target.files);
                e.target.value = "";
              }}
            />
            {!locked && !singleRow && (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-chat-body-attach={desktopHost ? "" : undefined}
                  onClick={() => fileInput.current?.click()}
                  aria-label={t("composer.attach")}
                  title={t("composer.attach")}
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-full transition-colors",
                    simpleDock
                      ? SIMPLE_CONTROL
                      : "size-8 text-ink-secondary hover:bg-control hover:text-ink",
                  )}
                >
                  <Paperclip size={simpleDock ? 15 : 16} strokeWidth={1.75} absoluteStrokeWidth />
                </button>
              </div>
            )}
            {phraseButton}
            {textField}
            <div data-composer-actions className={cn("flex items-center", simpleDock ? "gap-2" : "gap-1", !singleRow && !simpleDock && "@max-[30rem]/composer:ml-auto", stacked && "ml-auto")}>
              {(simpleDock ? stoppable : busy && mayStop) && !locked && (
                <button
                  onClick={interruptTurn}
                  aria-label={t("chat.stopTurn")}
                  data-chat-body-stop={desktopHost ? "" : undefined}
                  data-composer-stop={simpleDock ? (stopInSlot ? "slot" : "beside") : undefined}
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-full",
                    !simpleDock ? "size-8 text-ink-secondary hover:bg-raised hover:text-ink"
                      : stopInSlot ? cn("size-7", slot.button.className)
                      : SIMPLE_CONTROL,
                  )}
                  style={stopInSlot ? slot.button.style : undefined}
                  title={t("chat.stop")}
                >
                  <Square size={simpleDock ? 10 : 14} className="fill-current" />
                </button>
              )}
              {voiceControls}
              {(hasContent || classicDesktop) && !locked && (
                <ComposerSendButton inSlot={Boolean(desktopHost)} classic={classicDesktop} compact={simpleDock} waits={busy && !steersNow} label={sendNames.label} title={sendNames.title} look={slot.button}
                  disabled={desktopHost ? !composerSnapshot.canSend : !hasContent || attachmentPending} onSend={(alternate) => send(followUpFor(alternate))} onChoose={send}
                  menu={followUpMenu} />
              )}
            </div>
          </div>
        </div>
      </div>
    </BasicChatErrorBoundary>
  );
  return (
    <div data-qq-composer={fileInputRef ? (singleRow ? "phone" : "desktop") : undefined} className={cn("pointer-events-none relative px-5 pb-2.5", useSlot && "max-md:px-3")}>
      {speechError && (
        <div className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {speechError}
        </div>
      )}
      <div className="pointer-events-auto relative w-full">
        {(nativeLayout || fieldHosts) && failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              {t("composer.failed.notSent", {
                text: failed.text.trim() || t("composer.failed.attachment"),
              })}
            </span>
            <button
              type="button"
              onClick={() => retryFailedSend(failed)}
              className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
            >
              {t("chat.retry")}
            </button>
            <button
              type="button"
              onClick={() => forgetFailedComposerSend(draftId, failed.id)}
              aria-label={t("composer.failed.dismissAria")}
              title={t("composer.failed.dismiss")}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        <SlashCommandMenu listRef={commandListRef} motion={commandMotion} commands={commandCandidates} highlight={highlight}
          onPick={pickCommand} onHighlight={setHighlight} />
        <MentionMenu listRef={mentionListRef} motion={mentionMotion} choices={candidates} highlight={highlight}
          everyoneCount={mentionEveryoneCount} onPick={pickMention} onHighlight={setHighlight} />
        {approval && (
          <div className={cn("mb-2 overflow-hidden rounded-[18px]", ELEVATED_CARD)}>
            <PendingApprovalPanel
              key={approval.requestId}
              pending={approval}
              botName={approvalBot?.name} asker={approvalBot}
              count={approvals.length}
              index={0}
              locale={activeLocale()}
              actions={<PendingApprovalActions part="primary" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
              more={approval.message.inbox ? undefined : <PendingApprovalActions part="more" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
            />
          </div>
        )}
        <PointedChips threadId={threadId} />{!group && bot && <SetupRequestChip bot={bot} threadId={threadId} />}
        {(nativeLayout || fieldHosts) && <ComposerAttachments
          items={attachments}
          onAdd={addAttachments}
          onRemove={removeAttachment}
          onChangeCitation={(citation: CitationAttachment) => editAttachments((current) => current.map((attachment) => attachment.id === citation.id ? citation : attachment))}
          onDisplayInChatBox={displayPasteInChatBox}
          allowImages={engineSupportsImages}
          notice={attachmentNotice}
          onNotice={setAttachmentNotice}
          onPendingChange={(pending) => changeDraftAttachmentPending(draftId, pending)}
          uploadImage={uploadImage}
        />}
        <QueuedComposerMessages
          items={queuedMessages}
          oneThreadPerBot={state.config?.cloudStarter === true}
          onSeePlans={() => dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" })}
          onSteer={canSteerQueued ? steerQueued : undefined}
          steerInterrupts={!canSteer}
          waitingForTeammates={Boolean(!group && bot?.waitingForTeammates)}
          steerMode={group ? "next" : "all"}
          steering={steering}
          onCancel={(queueId) => {
            if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId });
            else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId });
          }}
          onEdit={locked ? undefined : editQueued}
/><TeamAudienceLabel bot={bot} group={group} />
        {!locked && stickersEnabled && (
          <StickerSuggestStrip
            query={text}
            visible={!mentionPickerOpen && !commandPickerOpen && attachments.length === 0}
            onSelectSticker={(sticker) => sendSticker(sticker, true)}
          />
        )}
        {pasteSticker && (
          <div data-testid="sticker-paste-banner" className="doro-sticker-paste-banner">
            <div className="doro-sticker-paste-left">
              {pasteSticker.previewUrl && (
                <img src={pasteSticker.previewUrl} alt="" className="doro-sticker-paste-thumb" />
              )}
              <span className="truncate">
                {t("stickers.paste.prompt", { name: pasteSticker.file.name || t("stickers.paste.clipboardImage") })}
              </span>
            </div>
            <div className="doro-sticker-paste-actions">
              <button
                type="button"
                disabled={pasteStickerBusy || locked || !stickersEnabled}
                data-testid="sticker-paste-confirm"
                className="doro-sticker-btn doro-sticker-btn-primary"
                onClick={() => void confirmPasteSticker()}
              >
                {pasteStickerBusy ? t("stickers.panel.uploading") : t("stickers.paste.saveAndSend")}
              </button>
              <button
                type="button"
                disabled={pasteStickerBusy}
                data-testid="sticker-paste-cancel"
                className="doro-sticker-btn"
                onClick={() => setPasteSticker(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}
        <div className="relative">
          {/* Plain canvas behind the composer and the strip below it, so the transcript ends at the composer
              with no fade. Simple mode starts it at the composer's top edge, Advanced at its middle. */}
          <div
            aria-hidden
            data-composer-backdrop
            className={cn("pointer-events-none absolute bg-app", useSlot ? "-inset-x-5 max-md:-inset-x-3" : "-left-5 -right-5", advanced ? "-bottom-2.5 top-1/2" : "top-0 -bottom-2.5")}
          />
        {useSlot ? (
          <div className="relative flex items-end gap-1 max-md:gap-2">
            {!desktopHost && phraseButton}
            <div className="min-w-0 flex-1">
              {composerSlotEntry && !composerSlotFaulted ? (
                <>
                  <UiSlot
                    key={singleRow ? "phone" : "desktop"}
                    slot="composer"
                    context={slotContext}
                    api={singleRow ? composerBridgeRef.current.api : { ...composerBridgeRef.current.api, mountDesktop }}
                    fallback={basicComposerFallback}
                    className="relative z-[1]"
                    onStatusChange={(status) => {
                      if (status === "mounted") focusOnOpen();
                    }}
                  />
                  {desktopHost && createPortal(composerLayout, desktopHost)}
                  {fieldHosts && (
                    <>
                      {createPortal(<>{textField}{!busy && voiceControls}</>, fieldHosts.field)}
                      {busy && createPortal(<>
                        {voiceControls}
                        {followUpMenu && !locked && (
                          <FollowUpPicker menu={followUpMenu} compact={simpleDock} disabled={attachmentPending} onChoose={send} />
                        )}
                      </>, fieldHosts.tools)}
                      {replyTo && createPortal(
                        <div className="doro-ext-chat-composer-strip">
                          <ComposerReplyStrip message={replyTo} fallbackName={bot?.name} onClear={onClearReply} />
                        </div>, fieldHosts.reply)}
                    </>
                  )}
                </>
              ) : basicComposerFallback}
            </div>
          </div>
        ) : composerLayout}
        {threadId && (
          <SessionStatsBar
            className={useSlot ? "max-md:flex-wrap max-md:gap-y-1" : undefined}
            quotaRef={quotaRef}
            threadId={threadId}
            botId={bot?.id ?? null}
            groupId={group?.id ?? null}
            model={statsModel}
            instanceId={statsInstanceId}
            driverKind={statsInstance?.driverKind}
            instance={statsInstance}
            speakerId={statsActiveBot?.id}
            busy={busy}
            hideTurnsSteps={hideTurnsSteps}
          />
        )}
        </div>
      </div>
      <div className="pointer-events-auto">
      <StickerToastHost />
      </div>
    </div>
  );
}
