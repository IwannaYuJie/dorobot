import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  QUICK_PHRASES_MAX,
  normalizeQuickPhraseContent,
  normalizeQuickPhraseTitle,
  type QuickPhrase,
} from "../shared/quick-phrases.ts";

const FILE_NAME = "quick-phrases.json";

export class QuickPhraseError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface StoredPayload {
  version: 1;
  phrases: QuickPhrase[];
}

const queues = new Map<string, Promise<unknown>>();

function serialize<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(dataDir) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(() => undefined, () => undefined);
  queues.set(dataDir, tail);
  void tail.finally(() => {
    if (queues.get(dataDir) === tail) queues.delete(dataDir);
  });
  return next;
}

function filePath(dataDir: string): string {
  return join(dataDir, FILE_NAME);
}

function sortAndReindex(items: QuickPhrase[]): QuickPhrase[] {
  return [...items]
    .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, QUICK_PHRASES_MAX)
    .map((item, idx) => ({ ...item, order: idx }));
}

function parseStored(raw: unknown): QuickPhrase[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { phrases?: unknown }).phrases)
      ? (raw as { phrases: unknown[] }).phrases
      : [];
  const valid: QuickPhrase[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
    const content = normalizeQuickPhraseContent(rec.content);
    if (!id || !content || seen.has(id)) continue;
    seen.add(id);
    const title = normalizeQuickPhraseTitle(rec.title, content);
    const order = typeof rec.order === "number" && Number.isFinite(rec.order) ? rec.order : i;
    const now = new Date().toISOString();
    valid.push({
      id,
      title,
      content,
      order,
      createdAt: typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : now,
      updatedAt: typeof rec.updatedAt === "string" && rec.updatedAt ? rec.updatedAt : now,
    });
  }
  return sortAndReindex(valid);
}

async function readUnsafe(dataDir: string): Promise<QuickPhrase[]> {
  try {
    const text = await readFile(filePath(dataDir), "utf8");
    return parseStored(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    return [];
  }
}

async function writeUnsafe(dataDir: string, phrases: QuickPhrase[]): Promise<QuickPhrase[]> {
  const normalized = sortAndReindex(phrases);
  const target = filePath(dataDir);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const payload: StoredPayload = { version: 1, phrases: normalized };
  await writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, target);
  return normalized;
}

export function listQuickPhrases(dataDir: string): Promise<QuickPhrase[]> {
  return serialize(dataDir, () => readUnsafe(dataDir));
}

export function createQuickPhrase(
  dataDir: string,
  input: { title?: unknown; content?: unknown },
): Promise<{ phrase: QuickPhrase; phrases: QuickPhrase[] }> {
  return serialize(dataDir, async () => {
    const content = normalizeQuickPhraseContent(input.content);
    if (!content) {
      throw new QuickPhraseError(400, "empty_content", "Phrase content is required.");
    }
    const existing = await readUnsafe(dataDir);
    if (existing.length >= QUICK_PHRASES_MAX) {
      throw new QuickPhraseError(400, "limit_reached", `At most ${QUICK_PHRASES_MAX} quick phrases are allowed.`);
    }
    const now = new Date().toISOString();
    const phrase: QuickPhrase = {
      id: randomUUID(),
      title: normalizeQuickPhraseTitle(input.title, content),
      content,
      order: existing.length,
      createdAt: now,
      updatedAt: now,
    };
    const phrases = await writeUnsafe(dataDir, [...existing, phrase]);
    return { phrase: phrases.find((p) => p.id === phrase.id) ?? phrase, phrases };
  });
}

export function updateQuickPhrase(
  dataDir: string,
  id: string,
  input: { title?: unknown; content?: unknown },
): Promise<{ phrase: QuickPhrase; phrases: QuickPhrase[] }> {
  return serialize(dataDir, async () => {
    const existing = await readUnsafe(dataDir);
    const index = existing.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new QuickPhraseError(404, "not_found", "Quick phrase not found.");
    }
    const current = existing[index]!;
    const nextContent =
      input.content !== undefined ? normalizeQuickPhraseContent(input.content) : current.content;
    if (!nextContent) {
      throw new QuickPhraseError(400, "empty_content", "Phrase content is required.");
    }
    const nextTitle =
      input.title !== undefined
        ? normalizeQuickPhraseTitle(input.title, nextContent)
        : current.title || normalizeQuickPhraseTitle("", nextContent);
    const updated: QuickPhrase = {
      ...current,
      title: nextTitle,
      content: nextContent,
      updatedAt: new Date().toISOString(),
    };
    const next = [...existing];
    next[index] = updated;
    const phrases = await writeUnsafe(dataDir, next);
    return { phrase: phrases.find((p) => p.id === id) ?? updated, phrases };
  });
}

export function deleteQuickPhrase(dataDir: string, id: string): Promise<QuickPhrase[]> {
  return serialize(dataDir, async () => {
    const existing = await readUnsafe(dataDir);
    const next = existing.filter((item) => item.id !== id);
    if (next.length === existing.length) {
      throw new QuickPhraseError(404, "not_found", "Quick phrase not found.");
    }
    return writeUnsafe(dataDir, next);
  });
}

export function reorderQuickPhrases(dataDir: string, ids: unknown): Promise<QuickPhrase[]> {
  return serialize(dataDir, async () => {
    if (!Array.isArray(ids) || !ids.every((item) => typeof item === "string")) {
      throw new QuickPhraseError(400, "invalid_order", "ids must be an array of phrase ids.");
    }
    const existing = await readUnsafe(dataDir);
    const byId = new Map(existing.map((item) => [item.id, item]));
    const ordered: QuickPhrase[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        seen.add(id);
        ordered.push(found);
      }
    }
    for (const item of existing) {
      if (!seen.has(item.id)) ordered.push(item);
    }
    const withOrder = ordered.map((item, idx) => ({ ...item, order: idx }));
    return writeUnsafe(dataDir, withOrder);
  });
}
