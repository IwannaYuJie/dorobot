export const QUICK_PHRASES_MAX = 50;
export const QUICK_PHRASE_TITLE_MAX = 60;
export const QUICK_PHRASE_CONTENT_MAX = 4_000;

export interface QuickPhrase {
  id: string;
  title: string;
  content: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface QuickPhrasesResponse {
  phrases: QuickPhrase[];
  max: number;
}

export function normalizeQuickPhraseTitle(raw: unknown, contentFallback = ""): string {
  const cleaned = typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").trim() : "";
  if (cleaned) return cleaned.slice(0, QUICK_PHRASE_TITLE_MAX);
  const firstLine = contentFallback
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  return firstLine.slice(0, QUICK_PHRASE_TITLE_MAX);
}

export function normalizeQuickPhraseContent(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\r\n/g, "\n").trim().slice(0, QUICK_PHRASE_CONTENT_MAX);
}
