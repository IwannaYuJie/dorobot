import { randomUUID } from "node:crypto";
import {
  QUICK_PHRASES_MAX,
  normalizeQuickPhraseContent,
  normalizeQuickPhraseTitle,
  type QuickPhrase,
} from "../../shared/quick-phrases.ts";

interface StoredPayload {
  version: 1;
  phrases: QuickPhrase[];
}

function sortAndReindex(items: QuickPhrase[]): QuickPhrase[] {
  return [...items]
    .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, QUICK_PHRASES_MAX)
    .map((item, idx) => ({ ...item, order: idx }));
}

export function parsePhraseDocument(raw: unknown): QuickPhrase[] {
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

export function phraseDocument(phrases: QuickPhrase[]): StoredPayload {
  return { version: 1, phrases: sortAndReindex(phrases) };
}

export function check() { return true; }

export function invoke(method: string, input: { document: unknown; id?: string; body?: unknown }) {
  const { body, id } = input;
  const max = QUICK_PHRASES_MAX;
  const failure = (status: number, error: string, code?: string) =>
    ({ status, body: { error, ...(code ? { code } : {}) } });
  const save = (rows: QuickPhrase[], status: number, changed?: string) => {
    const document = phraseDocument(rows);
    const phrases = document.phrases;
    const extra = changed ? { phrase: phrases.find(row => row.id === changed) }
      : method === "DELETE" ? { ok: true } : {};
    return { status, body: { ...extra, phrases, max }, document };
  };
  const rows = parsePhraseDocument(input.document);
  if (method === "GET") return { status: 200, body: { phrases: rows, max } };
  if (method !== "DELETE" && (!body || typeof body !== "object" || Array.isArray(body))) {
    return failure(400, "JSON object required.");
  }
  const fields = body as Record<string, unknown>;
  if (method === "PUT") {
    const ids = fields.ids;
    if (!Array.isArray(ids) || !ids.every(item => typeof item === "string")) {
      return failure(400, "ids must be an array of phrase ids.", "invalid_order");
    }
    const rest = new Map(rows.map(row => [row.id, row]));
    const sorted: QuickPhrase[] = [];
    for (const key of ids) {
      const row = rest.get(key);
      if (row) sorted.push(row);
      rest.delete(key);
    }
    return save([...sorted, ...rest.values()].map((row, order) => ({ ...row, order })), 200);
  }
  const index = rows.findIndex(row => row.id === id);
  if (method !== "POST" && index < 0) return failure(404, "Quick phrase not found.", "not_found");
  if (method === "DELETE") return save(rows.filter(row => row.id !== id), 200);
  const previous = rows[index];
  const content = previous && fields.content === undefined ? previous.content : normalizeQuickPhraseContent(fields.content);
  if (!content) return failure(400, "Phrase content is required.", "empty_content");
  const title = previous && fields.title === undefined ? previous.title : normalizeQuickPhraseTitle(fields.title, content);
  const now = new Date().toISOString();
  if (method === "POST") {
    if (rows.length >= max) return failure(400, `At most ${max} quick phrases are allowed.`, "limit_reached");
    const phrase = { id: randomUUID(), title, content, order: rows.length, createdAt: now, updatedAt: now };
    return save([...rows, phrase], 201, phrase.id);
  }
  if (method !== "PATCH") throw new Error("Unknown phrase operation");
  rows[index] = { ...previous, title, content, updatedAt: now };
  return save(rows, 200, id);
}
