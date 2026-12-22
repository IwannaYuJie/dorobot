import { DatabaseSync } from "node:sqlite";
import type { Message, Store } from "./store.ts";
import type { TurnDigest } from "../shared/digest.ts";
import { firstSentence, renderDigest } from "./digest.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { cjkSearchText } from "./cjk-search.ts";
import { activePaths } from "./thread-cache.ts";
import { forgetTail, notifyRagMessageUpserted, notifyRagMessagesDeleted } from "./message-db.ts";
import { handleMessageDeletedBookmarks } from "./bookmarks-db.ts";

export interface RelinkedChild {
  id: string;
  parentId: string | null;
}

export interface PatchHistoryMessageResult {
  message: Message;
  rewoundTask?: { botId: string; threadId: string };
  updatedDigests: Message[];
  deletedCompactionIds?: string[];
  relinkedChildren?: RelinkedChild[];
  newActiveLeafId?: string | null;
  bookmarksAffected?: number;
}

export interface DeleteHistoryMessageResult {
  deletedMessageId: string;
  relinkedChildren: RelinkedChild[];
  newActiveLeafId: string | null;
  deletedDigestIds: string[];
  pinnedMessageIdCleared?: boolean;
  lastReadMessageIdFallback?: string | null;
  rewoundTask?: { botId: string; threadId: string };
  updatedDigests?: Message[];
  bookmarksAffected?: number;
}

/**
 * Update or strip the reply excerpt from a TurnDigest if it matches oldText.
 */
export function updateDigestReply(digest: TurnDigest, _oldText: string, newText: string | null): TurnDigest {
  const newReply = newText && newText.trim() ? firstSentence(redactSecretsInText(newText)) : "";
  return { ...digest, reply: newReply };
}

export function getThreadState(store: Store, threadId: string): { messages: Message[]; activeLeafId: string | null } {
  if (typeof (store as any).threadState === "function") {
    return (store as any).threadState(threadId);
  }
  if (typeof (store as any).thread === "function") {
    return (store as any).thread(threadId);
  }
  if ((store as any).threads?.get) {
    const t = (store as any).threads.get(threadId);
    if (t) return t;
  }
  // Check main thread of bot ONLY if bot.threadId === threadId (do NOT check tasks to avoid polluting main thread)
  const bot = (store.bots as any[])?.find((b) => b.threadId === threadId);
  if (bot?.messages) {
    return {
      messages: bot.messages,
      get activeLeafId() {
        return (store as any).activeLeaf ? (store as any).activeLeaf(threadId) : (bot.messages.at(-1)?.id ?? null);
      },
      set activeLeafId(val: string | null) {
        if (typeof (store as any).setActiveLeaf === "function" && val) {
          (store as any).setActiveLeaf(threadId, val);
        }
      },
    };
  }
  const group = (store.groups as any[])?.find((g) => g.threadId === threadId);
  if (group?.messages) {
    return {
      messages: group.messages,
      get activeLeafId() {
        return (store as any).activeLeaf ? (store as any).activeLeaf(threadId) : (group.messages.at(-1)?.id ?? null);
      },
      set activeLeafId(val: string | null) {
        if (typeof (store as any).setActiveLeaf === "function" && val) {
          (store as any).setActiveLeaf(threadId, val);
        }
      },
    };
  }
  const messages = store.messagesFor ? store.messagesFor(threadId) : [];
  const activeLeafId = typeof store.activeLeaf === "function" ? store.activeLeaf(threadId) : null;
  return { messages, activeLeafId };
}

/**
 * Traverse parentId upwards to find the closest ancestor that is not in toDeleteSet.
 * Guarded with visited set against cycles (H1).
 */
export function fallbackSurvivingAncestor(
  startId: string | null | undefined,
  toDeleteSet: ReadonlySet<string>,
  byId: ReadonlyMap<string, Message>,
): string | null {
  if (!startId) return null;
  let cur: string | null = startId;
  const visited = new Set<string>();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    if (!toDeleteSet.has(cur)) {
      return cur;
    }
    cur = byId.get(cur)?.parentId ?? null;
  }
  return null;
}

/**
 * Check if a message is an ancestor of or covered by a non-fresh compaction node (M3).
 */
export function isMessageCoveredByCompaction(
  msgId: string,
  c: Message,
  byId: ReadonlyMap<string, Message>,
): boolean {
  if (c.kind !== "compaction" || c.compaction?.fresh === true) return false;
  // Check if msgId is an ancestor of c
  let cur: string | null = c.parentId ?? null;
  const visited = new Set<string>();
  while (cur && !visited.has(cur)) {
    if (cur === msgId) return true;
    visited.add(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  // Check if msgId is foldedThroughId or an ancestor of foldedThroughId
  if (c.compaction?.foldedThroughId) {
    cur = c.compaction.foldedThroughId;
    visited.clear();
    while (cur && !visited.has(cur)) {
      if (cur === msgId) return true;
      visited.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
  }
  return false;
}

function findCoveringCompactions(
  msgId: string,
  messages: readonly Message[],
  byId: ReadonlyMap<string, Message>,
): Message[] {
  return messages.filter((m) => isMessageCoveredByCompaction(msgId, m, byId));
}

/**
 * In-place patch for a message's text in SQLite and in-memory store.
 */
export function patchHistoryMessage(
  store: Store,
  db: DatabaseSync,
  threadId: string,
  messageId: string,
  newText: string,
  editedAt: number = Date.now(),
): PatchHistoryMessageResult | null {
  const thread = getThreadState(store, threadId);
  const target = thread.messages.find((m: Message) => m.id === messageId);
  if (!target || target.kind !== "text") {
    return null;
  }

  const trimmedNewText = newText.trim();
  const updatedMessage: Message = {
    ...target,
    text: trimmedNewText,
    editedAt,
  };
  // Clear textCode and textParams so modified text is rendered directly
  delete (updatedMessage as any).textCode;
  delete (updatedMessage as any).textParams;

  const byId = new Map(thread.messages.map((m: Message) => [m.id, m]));
  // If this target message was folded into any non-fresh compactions, invalidate them (M3)
  const compactionsToInvalidate = findCoveringCompactions(messageId, thread.messages, byId);
  const toDeleteSet = new Set<string>(compactionsToInvalidate.map((c) => c.id));
  const relinkedChildren: RelinkedChild[] = [];

  if (toDeleteSet.size > 0) {
    for (const m of thread.messages) {
      if (!toDeleteSet.has(m.id) && m.parentId && toDeleteSet.has(m.parentId)) {
        const next = fallbackSurvivingAncestor(m.parentId, toDeleteSet, byId);
        relinkedChildren.push({ id: m.id, parentId: next });
      }
    }
  }

  // Recalculate leaf if activeLeafId is one of the invalidated compactions
  let newActiveLeafId = thread.activeLeafId;
  if (newActiveLeafId && toDeleteSet.has(newActiveLeafId)) {
    const fallback = fallbackSurvivingAncestor(newActiveLeafId, toDeleteSet, byId);
    if (fallback) {
      let cur: string | null = fallback;
      const visited = new Set<string>([cur]);
      for (;;) {
        const nextChildren = thread.messages.filter(
          (m: Message) =>
            !toDeleteSet.has(m.id) &&
            !visited.has(m.id) &&
            ((relinkedChildren.find((rc) => rc.id === m.id)?.parentId ?? m.parentId) === cur),
        );
        if (!nextChildren.length) break;
        cur = nextChildren.reduce((a: Message, b: Message) => (b.at >= a.at ? b : a)).id;
        if (visited.has(cur)) break;
        visited.add(cur);
      }
      newActiveLeafId = cur;
    } else {
      const remaining = thread.messages.filter((m: Message) => !toDeleteSet.has(m.id));
      newActiveLeafId = remaining.length ? remaining.reduce((a, b) => (b.at >= a.at ? b : a)).id : null;
    }
  }

  const updatedDigests: Message[] = [];
  let bookmarksAffected = 0;

  db.exec("BEGIN");
  try {
    // 1. Update the message itself in SQLite (triggers on messages update FTS index)
    const searchText = cjkSearchText(trimmedNewText);
    db.prepare(
      "UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?",
    ).run(
      trimmedNewText,
      JSON.stringify(updatedMessage),
      searchText,
      threadId,
      messageId,
    );

    // 2. Invalidate non-fresh compactions in DB if any
    if (toDeleteSet.size > 0) {
      const delStmt = db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?");
      for (const cid of toDeleteSet) {
        delStmt.run(threadId, cid);
      }
      bookmarksAffected = handleMessageDeletedBookmarks(db, threadId, [...toDeleteSet], "detach", editedAt);
      for (const child of relinkedChildren) {
        const childMsg = thread.messages.find((m) => m.id === child.id);
        if (childMsg) {
          const updatedChild = { ...childMsg, parentId: child.parentId };
          db.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(
            JSON.stringify(updatedChild),
            threadId,
            child.id,
          );
        }
      }
      if (newActiveLeafId !== thread.activeLeafId) {
        db.prepare(
          "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
        ).run(threadId, newActiveLeafId);
      }
    }

    // 3. Digest sync (H3):
    // Bot reply editing: only match turnId (or !turnId && !dm.turnId && parentId === target.id),
    // and only if target is the last surviving bot text of this turn (or parentId === target.id).
    if (target.role === "bot") {
      let isLastBotTextOfTurn = false;
      if (target.turnId) {
        const botTexts = thread.messages.filter((m: Message) => m.turnId === target.turnId && m.role === "bot" && m.kind === "text");
        isLastBotTextOfTurn = botTexts.length === 0 || botTexts[botTexts.length - 1].id === target.id;
      }
      const digests = thread.messages.filter((m: Message) => m.kind === "digest" && m.digest);
      for (const dm of digests) {
        if (!dm.digest) continue;
        const matchesTurn = Boolean(target.turnId && dm.turnId === target.turnId);
        const matchesParent = !target.turnId && !dm.turnId && dm.parentId === target.id;

        if ((matchesTurn && isLastBotTextOfTurn) || matchesParent) {
          const newReply = trimmedNewText.trim() ? firstSentence(redactSecretsInText(trimmedNewText)) : "";
          const newDigest: TurnDigest = {
            ...dm.digest,
            reply: newReply,
          };
          const nextDigestMessage: Message = {
            ...dm,
            digest: newDigest,
            text: renderDigest(newDigest),
          };
          const digestSearchText = cjkSearchText(nextDigestMessage.text);
          db.prepare(
            "UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?",
          ).run(
            nextDigestMessage.text ?? null,
            JSON.stringify(nextDigestMessage),
            digestSearchText,
            threadId,
            dm.id,
          );
          updatedDigests.push(nextDigestMessage);
        }
      }
    } else if (target.role === "user") {
      // User message editing: if digest has asked, update asked
      const digests = thread.messages.filter((m: Message) => m.kind === "digest" && m.digest);
      for (const dm of digests) {
        if (!dm.digest) continue;
        const matchesTurn = Boolean(target.turnId && dm.turnId === target.turnId);
        const matchesParent = !target.turnId && dm.parentId === target.id;
        if ((matchesTurn || matchesParent) && (dm.digest as any).asked !== undefined) {
          const newDigest = { ...dm.digest, asked: redactSecretsInText(trimmedNewText) } as TurnDigest;
          const nextDigestMessage: Message = {
            ...dm,
            digest: newDigest,
            text: renderDigest(newDigest),
          };
          const digestSearchText = cjkSearchText(nextDigestMessage.text);
          db.prepare(
            "UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?",
          ).run(
            nextDigestMessage.text ?? null,
            JSON.stringify(nextDigestMessage),
            digestSearchText,
            threadId,
            dm.id,
          );
          updatedDigests.push(nextDigestMessage);
        }
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  forgetTail(threadId);
  activePaths.delete(thread);
  notifyRagMessageUpserted(threadId, updatedMessage);
  for (const ud of updatedDigests) notifyRagMessageUpserted(threadId, ud);
  if (toDeleteSet.size > 0) notifyRagMessagesDeleted(threadId, [...toDeleteSet]);

  // Update in-memory cache
  if (toDeleteSet.size > 0) {
    const remaining = thread.messages
      .filter((m: Message) => !toDeleteSet.has(m.id))
      .map((m: Message) => {
        const relink = relinkedChildren.find((rc) => rc.id === m.id);
        return relink ? { ...m, parentId: relink.parentId } : m;
      });
    thread.messages.length = 0;
    thread.messages.push(...remaining);
    thread.activeLeafId = newActiveLeafId;
  }

  const targetIdx = thread.messages.findIndex((m: Message) => m.id === messageId);
  if (targetIdx !== -1) {
    thread.messages[targetIdx] = updatedMessage;
  }
  for (const ud of updatedDigests) {
    const dIdx = thread.messages.findIndex((m: Message) => m.id === ud.id);
    if (dIdx !== -1) {
      thread.messages[dIdx] = ud;
    }
  }

  // Mark task rewound & clear resumeCursors, lastInstanceId, handedMessages, appliedCompactionId
  let rewoundTask: { botId: string; threadId: string } | undefined;
  const bot = typeof store.botByThread === "function"
    ? store.botByThread(threadId)
    : store.bots?.find((b) => b.threadId === threadId || b.tasks?.some((t) => t.threadId === threadId));

  if (bot) {
    const task = typeof store.taskByThread === "function"
      ? store.taskByThread(bot.id, threadId)
      : bot.tasks?.find((t) => t.threadId === threadId);

    const taskPatch: any = {
      rewound: true,
      resumeCursors: {},
      lastInstanceId: undefined,
      handedMessages: {},
      ...(toDeleteSet.size > 0 ? { appliedCompactionId: undefined, contextFloor: undefined, lastContextModel: undefined } : {}),
    };

    if (task) {
      delete (task as any).handedMessages;
      if (typeof store.patchTask === "function") {
        store.patchTask(bot.id, threadId, taskPatch);
      } else {
        Object.assign(task, taskPatch);
      }
      delete (task as any).handedMessages;
      if (toDeleteSet.size > 0) {
        delete (task as any).appliedCompactionId;
        delete (task as any).contextFloor;
        delete (task as any).lastContextModel;
      }
      rewoundTask = { botId: bot.id, threadId };
    }
  }

  return {
    message: updatedMessage,
    rewoundTask,
    updatedDigests,
    deletedCompactionIds: Array.from(toDeleteSet),
    relinkedChildren,
    newActiveLeafId,
    bookmarksAffected,
  };
}

/**
 * Execute single message deletion with tree relinking and cleanup.
 */
export function deleteHistoryMessage(
  store: Store,
  db: DatabaseSync,
  threadId: string,
  messageId: string,
  options?: { bookmarkMode?: "detach" | "delete" },
): DeleteHistoryMessageResult | null {
  const thread = getThreadState(store, threadId);
  const target = thread.messages.find((m: Message) => m.id === messageId);
  if (!target || target.kind !== "text") {
    return null;
  }

  const byId = new Map<string, Message>(thread.messages.map((m: Message) => [m.id, m]));
  const toDeleteSet = new Set<string>([messageId]);
  const deletedDigestIds: string[] = [];
  const updatedDigests: Message[] = [];

  // H1 & H2: If target is bot message, check if there are other bot texts in the same turn
  if (target.role === "bot") {
    if (target.turnId) {
      const remainingBotTexts = thread.messages.filter(
        (m: Message) => m.turnId === target.turnId && m.role === "bot" && m.kind === "text" && m.id !== messageId,
      );
      if (remainingBotTexts.length === 0) {
        // No other bot text in this turn! Delete associated turn digest(s)
        for (const m of thread.messages) {
          if (m.kind === "digest" && Boolean(target.turnId && m.turnId === target.turnId)) {
            deletedDigestIds.push(m.id);
            toDeleteSet.add(m.id);
          }
        }
      } else {
        // Still has remaining bot text! Do NOT delete digest.
        // If target was the last bot text of the turn, update digest reply to new last bot text!
        const lastBotText = remainingBotTexts[remainingBotTexts.length - 1];
        const digests = thread.messages.filter(
          (m: Message) => m.kind === "digest" && Boolean(target.turnId && m.turnId === target.turnId) && m.digest,
        );
        for (const dm of digests) {
          if (!dm.digest) continue;
          const newReply = firstSentence(redactSecretsInText(lastBotText.text ?? ""));
          const newDigest = { ...dm.digest, reply: newReply };
          const nextDigestMsg: Message = { ...dm, digest: newDigest, text: renderDigest(newDigest) };
          updatedDigests.push(nextDigestMsg);
        }
      }
    } else {
      // Legacy / no turnId: only delete directly attached child digest
      for (const m of thread.messages) {
        if (m.kind === "digest" && !m.turnId && m.parentId === target.id) {
          deletedDigestIds.push(m.id);
          toDeleteSet.add(m.id);
        }
      }
    }
  }

  // M3: Check for non-fresh compactions covering target.id
  const compactionsToInvalidate = findCoveringCompactions(messageId, thread.messages, byId);
  for (const c of compactionsToInvalidate) {
    deletedDigestIds.push(c.id);
    toDeleteSet.add(c.id);
  }

  // H1: Relink children skipping toDeleteSet along byId
  const relinkedChildren: RelinkedChild[] = [];
  for (const m of thread.messages) {
    if (!toDeleteSet.has(m.id) && m.parentId && toDeleteSet.has(m.parentId)) {
      const next = fallbackSurvivingAncestor(m.parentId, toDeleteSet, byId);
      relinkedChildren.push({ id: m.id, parentId: next });
    }
  }

  // H1: Compute new activeLeafId if activeLeafId is in toDeleteSet
  let newActiveLeafId = thread.activeLeafId;
  const isLeafDeleted = Boolean(newActiveLeafId && toDeleteSet.has(newActiveLeafId));
  if (isLeafDeleted) {
    const fallback = fallbackSurvivingAncestor(target.parentId, toDeleteSet, byId);
    if (fallback) {
      let cur: string | null = fallback;
      const visited = new Set<string>([cur]);
      for (;;) {
        const nextChildren = thread.messages.filter(
          (m: Message) =>
            !toDeleteSet.has(m.id) &&
            !visited.has(m.id) &&
            ((relinkedChildren.find((rc) => rc.id === m.id)?.parentId ?? m.parentId) === cur),
        );
        if (!nextChildren.length) break;
        cur = nextChildren.reduce((a: Message, b: Message) => (b.at >= a.at ? b : a)).id;
        if (visited.has(cur)) break;
        visited.add(cur);
      }
      newActiveLeafId = cur;
    } else {
      const remaining = thread.messages.filter((m: Message) => !toDeleteSet.has(m.id));
      newActiveLeafId = remaining.length ? remaining.reduce((a: Message, b: Message) => (b.at >= a.at ? b : a)).id : null;
    }
  }

  let bookmarksAffected = 0;
  db.exec("BEGIN");
  try {
    // 1. Delete target, associated digests, and invalidated compactions from messages table
    const delStmt = db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?");
    for (const did of toDeleteSet) {
      delStmt.run(threadId, did);
    }

    // 2. Relink children in DB
    for (const child of relinkedChildren) {
      const childMsg = thread.messages.find((m) => m.id === child.id);
      if (childMsg) {
        const updatedChild = { ...childMsg, parentId: child.parentId };
        db.prepare(
          "UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?",
        ).run(JSON.stringify(updatedChild), threadId, child.id);
      }
    }

    // 3. Update digests whose reply excerpt changed (H2)
    for (const ud of updatedDigests) {
      const digestSearchText = cjkSearchText(ud.text);
      db.prepare(
        "UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?",
      ).run(ud.text ?? null, JSON.stringify(ud), digestSearchText, threadId, ud.id);
    }

    // 3b. Detach or cascade-delete bookmarks referencing deleted messages
    bookmarksAffected = handleMessageDeletedBookmarks(
      db,
      threadId,
      [...toDeleteSet],
      options?.bookmarkMode === "delete" ? "delete" : "detach",
    );

    // 4. Update thread_state if activeLeafId changed
    if (newActiveLeafId !== thread.activeLeafId) {
      db.prepare(
        "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
      ).run(threadId, newActiveLeafId);
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  forgetTail(threadId);
  activePaths.delete(thread);
  notifyRagMessagesDeleted(threadId, [...toDeleteSet]);
  for (const ud of updatedDigests) notifyRagMessageUpserted(threadId, ud);

  // Update in-memory thread cache
  const remaining = thread.messages
    .filter((m: Message) => !toDeleteSet.has(m.id))
    .map((m: Message) => {
      const updatedD = updatedDigests.find((ud) => ud.id === m.id);
      const base = updatedD ?? m;
      const relink = relinkedChildren.find((rc) => rc.id === base.id);
      return relink ? { ...base, parentId: relink.parentId } : base;
    });
  thread.messages.length = 0;
  thread.messages.push(...remaining);
  thread.activeLeafId = newActiveLeafId;

  // Handle task & group metadata: pinnedMessageId, lastReadMessageId (M6), rewound, appliedCompactionId (M3)
  // NOTE: (bot/task/group as any).activeLeafId assignments are REMOVED per M2!
  let pinnedMessageIdCleared = false;
  let lastReadMessageIdFallback: string | null | undefined;
  let rewoundTask: { botId: string; threadId: string } | undefined;

  const bot = typeof store.botByThread === "function"
    ? store.botByThread(threadId)
    : store.bots?.find((b) => b.threadId === threadId || b.tasks?.some((t) => t.threadId === threadId));

  if (bot) {
    if (bot.pinnedMessageId && toDeleteSet.has(bot.pinnedMessageId)) {
      bot.pinnedMessageId = undefined;
      pinnedMessageIdCleared = true;
    }
    const task = typeof store.taskByThread === "function"
      ? store.taskByThread(bot.id, threadId)
      : bot.tasks?.find((t) => t.threadId === threadId);

    if (task) {
      delete (task as any).handedMessages;
      const patch: any = {
        rewound: true,
        resumeCursors: {},
        lastInstanceId: undefined,
        handedMessages: {},
        ...(compactionsToInvalidate.length > 0 ? { appliedCompactionId: undefined, contextFloor: undefined, lastContextModel: undefined } : {}),
      };
      if (task.pinnedMessageId && toDeleteSet.has(task.pinnedMessageId)) {
        patch.pinnedMessageId = undefined;
        pinnedMessageIdCleared = true;
      }
      if (task.lastReadMessageId && toDeleteSet.has(task.lastReadMessageId)) {
        const fallback = fallbackSurvivingAncestor(task.lastReadMessageId, toDeleteSet, byId);
        patch.lastReadMessageId = fallback ?? undefined;
        lastReadMessageIdFallback = fallback;
      }
      if (typeof store.patchTask === "function") {
        store.patchTask(bot.id, threadId, patch);
      } else {
        Object.assign(task, patch);
      }
      delete (task as any).handedMessages;
      if (compactionsToInvalidate.length > 0) {
        delete (task as any).appliedCompactionId;
        delete (task as any).contextFloor;
        delete (task as any).lastContextModel;
      }
      rewoundTask = { botId: bot.id, threadId };
    }
  }

  const group = typeof store.groupByThread === "function"
    ? store.groupByThread(threadId)
    : store.groups?.find((g) => g.threadId === threadId || store.groupTasks?.(g.id)?.some((t) => t.threadId === threadId));

  if (group) {
    const groupPatch: any = {};
    if (group.pinnedMessageId && toDeleteSet.has(group.pinnedMessageId)) {
      groupPatch.pinnedMessageId = "";
      pinnedMessageIdCleared = true;
    }
    if (group.lastReadMessageId && toDeleteSet.has(group.lastReadMessageId)) {
      const fallback = fallbackSurvivingAncestor(group.lastReadMessageId, toDeleteSet, byId);
      groupPatch.lastReadMessageId = fallback ?? undefined;
      lastReadMessageIdFallback = fallback;
    }
    if (Object.keys(groupPatch).length > 0) {
      if (typeof store.patchGroup === "function") {
        store.patchGroup(group.id, groupPatch);
      } else {
        Object.assign(group, groupPatch);
      }
    }
    // Also check group tasks and lastReadByMember if present
    if (Array.isArray(group.tasks)) {
      for (const gt of group.tasks) {
        if (gt.lastReadMessageId && toDeleteSet.has(gt.lastReadMessageId)) {
          gt.lastReadMessageId = fallbackSurvivingAncestor(gt.lastReadMessageId, toDeleteSet, byId) ?? undefined;
        }
      }
    }
    if ((group as any).lastReadByMember) {
      for (const [member, mid] of Object.entries((group as any).lastReadByMember)) {
        if (typeof mid === "string" && toDeleteSet.has(mid)) {
          const fallback = fallbackSurvivingAncestor(mid, toDeleteSet, byId);
          if (fallback) {
            (group as any).lastReadByMember[member] = fallback;
          } else {
            delete (group as any).lastReadByMember[member];
          }
        }
      }
    }
  }

  return {
    deletedMessageId: messageId,
    relinkedChildren,
    newActiveLeafId,
    deletedDigestIds,
    pinnedMessageIdCleared,
    lastReadMessageIdFallback,
    rewoundTask,
    updatedDigests,
    bookmarksAffected,
  };
}
