import { setImmediate as yieldTick } from "node:timers/promises";
import { forgetTail, prepared, readStoredActiveLeaf, readThread, rowToMessage, type ThreadRows } from "./message-db.ts";
import type { Message } from "./store.ts";

export interface ThreadState {
  messages: Message[];
  activeLeafId: string | null;
}

/** A conversation nobody read or wrote for this long gives its parsed transcript back; the next read reloads it from messages.db. */
export const THREAD_IDLE_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 60_000;

export const activePaths = new WeakMap<ThreadState, { rows: Message[]; size: number; leaf: string | null; path: Message[] }>();

function readMessagesById(threadId: string, ids: readonly string[]): Message[] {
  if (!ids.length) return [];
  const query = prepared("SELECT m.json FROM json_each(?) AS wanted CROSS JOIN messages AS m ON m.thread_id = ? AND m.id = wanted.value ORDER BY m.rowid");
  return (query.all(JSON.stringify([...new Set(ids)]), threadId) as { json: string }[]).map(rowToMessage);
}

function* threadPages(threadId: string, legacyFile: string): Generator<void, ThreadRows> {
  const sql = "SELECT rowid, json FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT 128";
  const statement = prepared(sql);
  const messages: Message[] = [];
  let after = 0;
  for (;;) {
    if (prepared(sql) !== statement) throw new Error("messages.db reopened during transcript read");
    const rows = statement.all(threadId, after) as Array<{ rowid: number; json: string }>;
    for (const row of rows) messages.push(rowToMessage(row));
    if (rows.length < 128) return messages.length ? { messages, activeLeafId: readStoredActiveLeaf(threadId) } : readThread(threadId, legacyFile);
    after = rows.at(-1)!.rowid;
    yield;
  }
}

export class ThreadCache {
  static tail(messages: Message[], activeLeafId: string | null, capped: number): Message[] {
    if (!messages.length) return [];
    if (!activeLeafId) return messages.slice(-capped);
    const byId = new Map(messages.map((m) => [m.id, m]));
    let cur = byId.get(activeLeafId);
    if (!cur) return messages.slice(-capped);
    const path: Message[] = [];
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id) && path.length < capped) {
      seen.add(cur.id);
      path.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    path.reverse();
    return path;
  }

  messagesById(threadId: string, ids: readonly string[]): Message[] {
    if (!ids.length) return [];
    const state = this.get(threadId);
    if (!state) return readMessagesById(threadId, ids);
    const wanted = new Set(ids);
    return state.messages.filter(row => wanted.has(row.id));
  }


  private entries = new Map<string, { state: ThreadState; usedAt: number }>();
  private reading = new Map<string, Promise<void>>();
  private sweptAt = Date.now();
  private readonly busyThreadIds: () => ReadonlySet<string>;

  constructor(busyThreadIds: () => ReadonlySet<string>) {
    this.busyThreadIds = busyThreadIds;
  }

  get(threadId: string): ThreadState | undefined {
    const now = Date.now();
    this.sweep(now);
    const entry = this.entries.get(threadId);
    if (entry) entry.usedAt = now;
    return entry?.state;
  }

  prepare(threadId: string, legacyFile: string, signal: AbortSignal): Promise<void> | undefined {
    if (this.get(threadId)) return;
    const pending = this.reading.get(threadId);
    if (pending) return pending.then(() => this.prepare(threadId, legacyFile, signal));
    const pages = threadPages(threadId, legacyFile);
    const first = pages.next();
    if (first.done) {
      this.load(threadId, first.value);
      return;
    }
    const read = async () => {
      for (;;) {
        await yieldTick();
        if (signal.aborted || this.reading.get(threadId) !== ready || this.get(threadId)) return;
        const next = pages.next();
        if (next.done) {
          this.load(threadId, next.value);
          return;
        }
      }
    };
    const ready = read().finally(() => {
      if (this.reading.get(threadId) === ready) this.reading.delete(threadId);
    });
    this.reading.set(threadId, ready);
    return ready;
  }

  /** Rows stored without a parentId chain onto the row before them. */
  load(threadId: string, rows: ThreadRows): ThreadState {
    forgetTail(threadId);
    const { messages } = rows;
    let prev: string | null = null;
    for (const m of messages) {
      if (m.parentId === undefined) m.parentId = prev;
      prev = m.id;
    }
    const state = { messages, activeLeafId: rows.activeLeafId || (messages.at(-1)?.id ?? null) };
    this.entries.set(threadId, { state, usedAt: Date.now() });
    return state;
  }

  delete(threadId: string): void {
    this.reading.delete(threadId);
    forgetTail(threadId);
    this.entries.delete(threadId);
  }

  get size(): number {
    return this.entries.size;
  }

  private sweep(now: number): void {
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    let busy: ReadonlySet<string> | undefined;
    for (const [threadId, entry] of this.entries) {
      if (now - entry.usedAt < THREAD_IDLE_MS) continue;
      busy ??= this.busyThreadIds();
      if (!busy.has(threadId)) this.entries.delete(threadId);
    }
  }
}
