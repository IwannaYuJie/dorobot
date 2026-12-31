import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { StickerRecord } from "../../shared/stickers.ts";
import * as bookmarks from "../bookmarks-db.ts";
import type { createExtensionHost } from "../boot/extensions.ts";
import type { AppConfig } from "../config.ts";
import { importPresetStickerPack } from "../preset-stickers.ts";
import type { RequestAuth } from "../request-auth.ts";
import { autoTagStickersBatch, importStickersFromZipBuffer } from "../sticker-import.ts";
import {
  pickSticker, queueStickerEmbeddingIndex, searchStickers, stickerCandidates, type StickerSearchOptions,
} from "../sticker-search.ts";
import * as stickers from "../stickers-db.ts";
import type { Store } from "../store.ts";
import { readTaskBoard, type TaskBoardReadDeps } from "../task-board.ts";
import * as board from "../task-board-db.ts";

type Database = () => DatabaseSync;
type StickerExecutor = Pick<ReturnType<typeof createExtensionHost>, "current" | "invoke">;

export function createStickerData(db: Database, dataDir: string, extensions?: StickerExecutor) {
  return {
    readFile: stickers.readStickerBuffer.bind(null, dataDir),
    queueIndex: () => queueStickerEmbeddingIndex(db()),
    async search(eligible: readonly StickerRecord[], options: StickerSearchOptions) {
      if (!extensions) return searchStickers(db(), eligible, options);
      if (!extensions.current("sticker-search")) return undefined;
      const input = stickerCandidates(db(), eligible, options);
      if (!input.length) return undefined;
      const pool = await extensions.invoke("sticker-search", "search", input);
      if (!Array.isArray(pool)) throw new Error("Invalid sticker search result");
      return pickSticker(eligible, pool, options.random);
    },
    open() {
      const database = db();
      return {
        packs: stickers.listStickerPacks.bind(null, database),
        pack: stickers.getStickerPack.bind(null, database),
        createPack: stickers.createStickerPack.bind(null, database),
        updatePack: stickers.updateStickerPack.bind(null, database),
        deletePack: stickers.deleteStickerPack.bind(null, database, dataDir),
        list: stickers.listStickers.bind(null, database),
        get: stickers.getSticker.bind(null, database),
        create: stickers.createStickerFromBuffer.bind(null, database, dataDir),
        update: stickers.updateSticker.bind(null, database, dataDir),
        delete: stickers.deleteSticker.bind(null, database, dataDir),
        favorite: stickers.setStickerFavorite.bind(null, database),
        recordUsage: stickers.recordStickerUsage.bind(null, database),
        remember: stickers.rememberStickerSha256.bind(null, database),
        importPreset: importPresetStickerPack.bind(null, database, dataDir),
        importZip: importStickersFromZipBuffer.bind(null, database, dataDir),
        autoTag: (config: AppConfig, batch: readonly StickerRecord[]) =>
          autoTagStickersBatch(database, dataDir, config, batch, (sticker) => {
            const file = stickers.stickerFilePath(dataDir, sticker.packId, sticker.id, sticker.ext);
            return existsSync(file) ? readFileSync(file) : null;
          }),
      };
    },
  };
}

export function createBookmarkData(db: Database) {
  return () => {
    const database = db();
    return {
      list: bookmarks.listBookmarksByThread.bind(null, database),
      query: bookmarks.queryBookmarks.bind(null, database),
      get: bookmarks.getBookmark.bind(null, database),
      create: bookmarks.createBookmark.bind(null, database),
      update: bookmarks.updateBookmark.bind(null, database),
      delete: bookmarks.deleteBookmark.bind(null, database),
      messageExists(store: Store, threadId: string, messageId: string) {
        return messageExistsInThread(database, store, threadId, messageId);
      },
    };
  };
}

function messageExistsInThread(database: DatabaseSync, store: Store, threadId: string, messageId: string): boolean {
  const hasMessages = Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get(),
  );
  if (hasMessages) {
    const row = database.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND id = ?").get(threadId, messageId);
    if (row) return true;
  }
  const maybeMessagesFor = (store as { messagesFor?: (tid: string) => Array<{ id: string }> }).messagesFor;
  if (typeof maybeMessagesFor === "function" && maybeMessagesFor.call(store, threadId).some((m) => m.id === messageId)) {
    return true;
  }
  const maybeThreadState = (store as { threadState?: (tid: string) => { messages?: Array<{ id: string }> } }).threadState;
  const thread = typeof maybeThreadState === "function" ? maybeThreadState.call(store, threadId) : undefined;
  if (thread?.messages?.some((m) => m.id === messageId)) return true;
  return false;
}

export function createTaskBoardData(db: Database) {
  return {
    read(deps: Omit<TaskBoardReadDeps, "db">, auth: RequestAuth, now?: number, options?: Parameters<typeof readTaskBoard>[3]) {
      return readTaskBoard({ ...deps, db }, auth, now, options);
    },
    open() {
      const database = db();
      return {
        get: board.getTaskBoardRow.bind(null, database),
        upsert: board.upsertTaskBoardRow.bind(null, database),
        delete: board.deleteTaskBoardRow.bind(null, database),
        project: (id: string) => board.getTaskProjectRow(database, id) ?? board.getTaskProjectByLeadThread(database, id),
        upsertProject: board.upsertTaskProjectRow.bind(null, database),
        deleteProject: board.deleteTaskProjectRow.bind(null, database),
        archiveCompleted: (current: Awaited<ReturnType<typeof readTaskBoard>>, now: number) =>
          archiveCompleted(database, current, now),
      };
    },
  };
}

function archiveCompleted(database: DatabaseSync, current: Awaited<ReturnType<typeof readTaskBoard>>, now: number) {
  const targets = current.items.filter(item => item.status === "completed" && !item.pinned);
  const archivedIds: string[] = [];
  if (targets.length) {
    database.exec("SAVEPOINT archive_completed_tasks");
    try {
      for (const target of targets) {
        const archivedAt = Math.max(now, target.lastActivityAt);
        if (target.kind === "project") {
          const project = board.getTaskProjectRow(database, target.id);
          if (!project) continue;
          board.upsertTaskProjectRow(database, { ...project, archivedAt, updatedAt: Math.max(project.updatedAt, now) });
        } else {
          const existing = board.getTaskBoardRow(database, target.id);
          board.upsertTaskBoardRow(database, existing ? { id: existing.id, archivedAt } : {
            id: target.id, kind: target.kind, publisherBotId: target.publisherBotId,
            originThreadId: target.originThreadId ?? target.id, groupId: target.groupId, archivedAt,
          });
        }
        archivedIds.push(target.id);
      }
      database.exec("RELEASE archive_completed_tasks");
    } catch (error) {
      database.exec("ROLLBACK TO archive_completed_tasks; RELEASE archive_completed_tasks");
      throw error;
    }
  }
  return archivedIds;
}
