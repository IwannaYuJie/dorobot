import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { TaskBoardAssigneeChip, TaskBoardItemKind, TaskBoardProjectAttachment, TaskBoardProjectIteration } from "../shared/task-board.ts";

export const TASK_BOARD_MAX_TITLE = 200;
export const TASK_BOARD_MAX_NOTE = 4_000;

export interface TaskBoardStoredRow {
  id: string;
  kind: TaskBoardItemKind;
  publisherBotId: string | null;
  originThreadId: string | null;
  groupId: string | null;
  customTitle: string | null;
  manualNote: string;
  pinned: boolean;
  archivedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const ensuredTaskBoardDbs = new WeakSet<DatabaseSync>();

export function ensureTaskBoardTable(db: DatabaseSync): void {
  if (ensuredTaskBoardDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_board_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'thread',
      publisher_bot_id TEXT,
      origin_thread_id TEXT,
      group_id TEXT,
      custom_title TEXT,
      manual_note TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_board_origin_idx ON task_board_items(origin_thread_id);
    CREATE INDEX IF NOT EXISTS task_board_updated_idx ON task_board_items(updated_at DESC);
    CREATE TABLE IF NOT EXISTS task_projects (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      chief_bot_id TEXT,
      chief_main_thread_id TEXT,
      lead_bot_id TEXT NOT NULL,
      lead_thread_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      custom_title TEXT,
      version_tag TEXT,
      verbatim_request TEXT NOT NULL DEFAULT '',
      verbatim_attachments_json TEXT NOT NULL DEFAULT '[]',
      spec_path TEXT,
      task_brief TEXT NOT NULL DEFAULT '',
      verification_summary TEXT NOT NULL DEFAULT '',
      manual_note TEXT NOT NULL DEFAULT '',
      iterations_json TEXT NOT NULL DEFAULT '[]',
      assignees_snapshot_json TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_projects_lead_thread_idx ON task_projects(lead_thread_id);
    CREATE INDEX IF NOT EXISTS task_projects_updated_idx ON task_projects(updated_at DESC);
    CREATE TABLE IF NOT EXISTS task_project_dismissals (lead_thread_id TEXT PRIMARY KEY);
  `);
  const cols = db.prepare("PRAGMA table_info(task_board_items)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "completed_at")) {
    db.exec("ALTER TABLE task_board_items ADD COLUMN completed_at INTEGER");
  }
  ensuredTaskBoardDbs.add(db);
}

interface RawRow {
  id: string;
  kind: string;
  publisher_bot_id: string | null;
  origin_thread_id: string | null;
  group_id: string | null;
  custom_title: string | null;
  manual_note: string;
  pinned: number;
  archived_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
}

function mapRow(row: RawRow): TaskBoardStoredRow {
  return {
    id: row.id,
    kind: row.kind === "manual" ? "manual" : "thread",
    publisherBotId: row.publisher_bot_id ?? null,
    originThreadId: row.origin_thread_id ?? null,
    groupId: row.group_id ?? null,
    customTitle: row.custom_title ?? null,
    manualNote: row.manual_note ?? "",
    pinned: Boolean(row.pinned),
    archivedAt: row.archived_at ?? null,
    completedAt: row.completed_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listTaskBoardRows(db: DatabaseSync): TaskBoardStoredRow[] {
  ensureTaskBoardTable(db);
  const rows = db.prepare(
    "SELECT id, kind, publisher_bot_id, origin_thread_id, group_id, custom_title, manual_note, pinned, archived_at, completed_at, created_at, updated_at FROM task_board_items ORDER BY pinned DESC, updated_at DESC",
  ).all() as unknown as RawRow[];
  return rows.map(mapRow);
}

export function getTaskBoardRow(db: DatabaseSync, id: string): TaskBoardStoredRow | null {
  ensureTaskBoardTable(db);
  const row = db.prepare(
    "SELECT id, kind, publisher_bot_id, origin_thread_id, group_id, custom_title, manual_note, pinned, archived_at, completed_at, created_at, updated_at FROM task_board_items WHERE id = ?",
  ).get(id) as unknown as RawRow | undefined;
  return row ? mapRow(row) : null;
}

export interface UpsertTaskBoardInput {
  id?: string;
  kind?: TaskBoardItemKind;
  publisherBotId?: string | null;
  originThreadId?: string | null;
  groupId?: string | null;
  customTitle?: string | null;
  manualNote?: string;
  pinned?: boolean;
  archivedAt?: number | null;
  completedAt?: number | null;
}

export function upsertTaskBoardRow(db: DatabaseSync, input: UpsertTaskBoardInput): TaskBoardStoredRow {
  ensureTaskBoardTable(db);
  const now = Date.now();
  const id = input.id?.trim() || `tb_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const existing = getTaskBoardRow(db, id);
  const kind: TaskBoardItemKind = input.kind ?? existing?.kind ?? "manual";
  const publisherBotId = input.publisherBotId !== undefined ? input.publisherBotId : (existing?.publisherBotId ?? null);
  const originThreadId = input.originThreadId !== undefined ? input.originThreadId : (existing?.originThreadId ?? null);
  const groupId = input.groupId !== undefined ? input.groupId : (existing?.groupId ?? null);
  const customTitle = input.customTitle !== undefined
    ? (input.customTitle === null ? null : input.customTitle.trim().slice(0, TASK_BOARD_MAX_TITLE) || null)
    : (existing?.customTitle ?? null);
  const manualNote = input.manualNote !== undefined
    ? input.manualNote.slice(0, TASK_BOARD_MAX_NOTE)
    : (existing?.manualNote ?? "");
  const pinned = input.pinned !== undefined ? input.pinned : (existing?.pinned ?? false);
  const archivedAt = input.archivedAt !== undefined ? input.archivedAt : (existing?.archivedAt ?? null);
  const completedAt = input.completedAt !== undefined ? input.completedAt : (existing?.completedAt ?? null);
  const createdAt = existing?.createdAt ?? now;

  db.prepare(`
    INSERT INTO task_board_items (id, kind, publisher_bot_id, origin_thread_id, group_id, custom_title, manual_note, pinned, archived_at, completed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      publisher_bot_id = excluded.publisher_bot_id,
      origin_thread_id = excluded.origin_thread_id,
      group_id = excluded.group_id,
      custom_title = excluded.custom_title,
      manual_note = excluded.manual_note,
      pinned = excluded.pinned,
      archived_at = excluded.archived_at,
      completed_at = excluded.completed_at,
      updated_at = excluded.updated_at
  `).run(
    id,
    kind,
    publisherBotId,
    originThreadId,
    groupId,
    customTitle,
    manualNote,
    pinned ? 1 : 0,
    archivedAt,
    completedAt,
    createdAt,
    now,
  );
  return getTaskBoardRow(db, id)!;
}

export function deleteTaskBoardRow(db: DatabaseSync, id: string): boolean {
  ensureTaskBoardTable(db);
  const result = db.prepare("DELETE FROM task_board_items WHERE id = ?").run(id);
  return Number(result.changes ?? 0) > 0;
}

export interface TaskProjectRow {
  id: string;
  slug: string;
  chiefBotId: string | null;
  chiefMainThreadId: string | null;
  leadBotId: string;
  leadThreadId: string;
  title: string;
  customTitle: string | null;
  versionTag: string | null;
  verbatimRequest: string;
  verbatimAttachments: TaskBoardProjectAttachment[];
  specPath: string | null;
  taskBrief: string;
  verificationSummary: string;
  manualNote: string;
  iterations: (TaskBoardProjectIteration & { assignmentId?: string })[];
  assignees: TaskBoardAssigneeChip[];
  pinned: boolean;
  archivedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const PROJECT_COLUMNS = {
  id: "id",
  slug: "slug",
  chiefBotId: "chief_bot_id",
  chiefMainThreadId: "chief_main_thread_id",
  leadBotId: "lead_bot_id",
  leadThreadId: "lead_thread_id",
  title: "title",
  customTitle: "custom_title",
  versionTag: "version_tag",
  verbatimRequest: "verbatim_request",
  verbatimAttachments: "verbatim_attachments_json",
  specPath: "spec_path",
  taskBrief: "task_brief",
  verificationSummary: "verification_summary",
  manualNote: "manual_note",
  iterations: "iterations_json",
  assignees: "assignees_snapshot_json",
  pinned: "pinned",
  archivedAt: "archived_at",
  completedAt: "completed_at",
  createdAt: "created_at",
  updatedAt: "updated_at",
} as const satisfies Record<keyof TaskProjectRow, string>;
const projectColumns = Object.values(PROJECT_COLUMNS);
const projectKeys = Object.keys(PROJECT_COLUMNS) as (keyof TaskProjectRow)[];
const projectSelect = projectKeys.map(key => `${PROJECT_COLUMNS[key]} AS "${key}"`).join(", ");
const jsonArray = <T>(value: unknown): T[] => {
  try {
    const decoded: unknown = typeof value === "string" ? JSON.parse(value) : undefined;
    return Array.isArray(decoded) ? decoded : [];
  } catch { return []; }
};

function mapProject(row: Record<string, unknown>): TaskProjectRow {
  return {
    ...row,
    pinned: Boolean(row.pinned),
    verbatimAttachments: jsonArray(row.verbatimAttachments),
    iterations: jsonArray(row.iterations),
    assignees: jsonArray(row.assignees),
  } as TaskProjectRow;
}

export function listTaskProjectRows(db: DatabaseSync): TaskProjectRow[] {
  ensureTaskBoardTable(db);
  return db.prepare(`SELECT ${projectSelect} FROM task_projects ORDER BY pinned DESC, updated_at DESC`).all().map(mapProject);
}

function findProject(db: DatabaseSync, field: "id" | "lead_thread_id", value: string): TaskProjectRow | null {
  ensureTaskBoardTable(db);
  const row = db.prepare(`SELECT ${projectSelect} FROM task_projects WHERE ${field} = ?`).get(value);
  return row ? mapProject(row) : null;
}

export function getTaskProjectRow(db: DatabaseSync, id: string): TaskProjectRow | null {
  return findProject(db, "id", id);
}

export function getTaskProjectByLeadThread(db: DatabaseSync, threadId: string): TaskProjectRow | null {
  return findProject(db, "lead_thread_id", threadId);
}

export function upsertTaskProjectRow(db: DatabaseSync, row: TaskProjectRow): TaskProjectRow {
  ensureTaskBoardTable(db);
  const values = projectKeys.map(key => {
    const value = row[key];
    return Array.isArray(value) ? JSON.stringify(value) : typeof value === "boolean" ? Number(value) : value;
  });
  db.prepare(`
    INSERT INTO task_projects (${projectColumns.join(", ")})
    VALUES (${values.map(() => "?").join(", ")})
    ON CONFLICT(id) DO UPDATE SET
      ${projectColumns.filter(col => col !== "id").map(col => `${col} = excluded.${col}`).join(", ")}
  `).run(...values);
  return row;
}

export function dismissedTaskProjectThreads(db: DatabaseSync): Set<string> {
  ensureTaskBoardTable(db);
  return new Set(db.prepare("SELECT lead_thread_id FROM task_project_dismissals").all().map(row => String(row.lead_thread_id)));
}

export function purgeGhostTaskProjectRow(db: DatabaseSync, id: string): boolean {
  ensureTaskBoardTable(db);
  return Number(db.prepare("DELETE FROM task_projects WHERE id = ?").run(id).changes) > 0;
}

export function deleteTaskProjectRow(db: DatabaseSync, id: string): boolean {
  const row = getTaskProjectRow(db, id) ?? getTaskProjectByLeadThread(db, id);
  if (!row) return false;
  db.exec("SAVEPOINT task_project_delete");
  try {
    db.prepare("INSERT OR IGNORE INTO task_project_dismissals (lead_thread_id) VALUES (?)").run(row.leadThreadId);
    db.prepare("DELETE FROM task_projects WHERE id = ?").run(row.id);
    db.exec("RELEASE task_project_delete");
  } catch (error) {
    db.exec("ROLLBACK TO task_project_delete; RELEASE task_project_delete");
    throw error;
  }
  return true;
}
