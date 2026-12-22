import { createHash } from "node:crypto";
import { stripStickerTags } from "../shared/stickers.ts";

export const RAG_CHUNKER_VERSION = 1;

export type RagSourceKind = "memory" | "message";

export interface RagChunkMeta {
  at?: number;
  role?: string;
  kind?: string;
  from?: string;
  peer?: string;
  heading?: string;
}

export interface RagChunkDraft {
  chunkId: string;
  sourceKind: RagSourceKind;
  scopeId: string;
  docKey: string;
  chunkIndex: number;
  chunkHash: string;
  text: string;
  label: string;
  meta: RagChunkMeta;
  docAt: number;
}

const MEMORY_TARGET_CHARS = 380;
const MEMORY_MAX_CHARS = 540;
const MEMORY_OVERLAP_CHARS = 60;

const MESSAGE_TARGET_CHARS = 480;
const MESSAGE_MAX_CHARS = 680;
const MESSAGE_OVERLAP_CHARS = 60;
const MAX_CHUNKS_PER_MESSAGE = 4;
const MAX_CHUNKS_PER_MEMORY_LOG = 24;
const MIN_EFFECTIVE_CHARS = 8;

const CJK_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/gu;

export function effectiveLength(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = trimmed.match(CJK_RE)?.length ?? 0;
  return trimmed.length + cjk;
}

export function normalizeChunkText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export function computeChunkHash(text: string): string {
  return createHash("sha256").update(normalizeChunkText(text)).digest("hex").slice(0, 32);
}

export function makeChunkId(sourceKind: RagSourceKind, scopeId: string, docKey: string, chunkIndex: number): string {
  return `${sourceKind}\0${scopeId}\0${docKey}\0${chunkIndex}`;
}

function splitLongText(text: string, targetChars: number, maxChars: number, overlapChars: number): string[] {
  const normalized = normalizeChunkText(text);
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const blocks = normalized
    .split(/\n{2,}|(?=\n[-*•]\s+)/)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = "";
  };

  for (const block of blocks) {
    if (block.length > maxChars) {
      flush();
      // Split long block on sentence boundaries, then hard window with overlap.
      const sentences = block
        .split(/(?<=[。！？.!?\n])\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      let piece = "";
      for (const sentence of sentences) {
        if (sentence.length > maxChars) {
          if (piece) {
            chunks.push(piece.trim());
            piece = "";
          }
          const step = Math.max(120, targetChars - overlapChars);
          for (let i = 0; i < sentence.length; i += step) {
            const slice = sentence.slice(i, i + maxChars).trim();
            if (slice) chunks.push(slice);
            if (i + maxChars >= sentence.length) break;
          }
          continue;
        }
        if (piece && piece.length + sentence.length + 1 > maxChars) {
          chunks.push(piece.trim());
          const tail = overlapChars > 0 ? piece.slice(-overlapChars).trim() : "";
          piece = tail ? `${tail} ${sentence}` : sentence;
        } else {
          piece = piece ? `${piece} ${sentence}` : sentence;
        }
      }
      if (piece.trim()) chunks.push(piece.trim());
      continue;
    }

    if (current && current.length + block.length + 1 > targetChars) {
      const prev = current.trim();
      chunks.push(prev);
      const tail = overlapChars > 0 && prev.length > overlapChars ? prev.slice(-overlapChars).trim() : "";
      current = tail && tail.length + block.length + 1 <= maxChars ? `${tail}\n${block}` : block;
    } else {
      current = current ? `${current}\n${block}` : block;
    }
  }
  flush();
  return chunks;
}

function stripFrontmatter(markdown: string): { title?: string; aliases?: string[]; body: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { body: markdown };
  const head = match[1] ?? "";
  let title: string | undefined;
  let aliases: string[] | undefined;
  for (const line of head.split(/\r?\n/)) {
    const t = line.match(/^title:\s*(.+)$/i);
    if (t) title = t[1]!.trim().replace(/^["']|["']$/g, "");
    const a = line.match(/^aliases:\s*(.+)$/i);
    if (a) {
      aliases = a[1]!
        .replace(/^\[|\]$/g, "")
        .split(/[,，]/)
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  }
  return { title, aliases, body: markdown.slice(match[0].length) };
}

/**
 * Semantically chunks a pre-filtered memory markdown document (expired/superseded already removed).
 */
export function chunkMemoryDocument(
  botId: string,
  relPath: string,
  searchableText: string,
  mtimeMs: number,
): RagChunkDraft[] {
  const cleaned = normalizeChunkText(searchableText);
  if (!cleaned || effectiveLength(cleaned) < MIN_EFFECTIVE_CHARS) return [];

  const { title, aliases, body } = stripFrontmatter(cleaned);
  const sections: Array<{ heading: string; content: string }> = [];
  const lines = body.split("\n");
  let currentHeading = title ?? "";
  let buffer: string[] = [];

  const pushSection = () => {
    const text = buffer.join("\n").trim();
    if (text) sections.push({ heading: currentHeading, content: text });
    buffer = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      pushSection();
      const h = headingMatch[1]!.trim();
      currentHeading = title && h !== title ? `${title} / ${h}` : h;
    } else {
      buffer.push(line);
    }
  }
  pushSection();

  const headerTag = title && aliases?.length ? `${title} (${aliases.join(", ")})` : title;
  const out: RagChunkDraft[] = [];
  let idx = 0;
  for (const sec of sections) {
    const parts = splitLongText(sec.content, MEMORY_TARGET_CHARS, MEMORY_MAX_CHARS, MEMORY_OVERLAP_CHARS);
    for (const part of parts) {
      const prefix = sec.heading ? `[${sec.heading}] ` : headerTag ? `[${headerTag}] ` : "";
      const fullText = normalizeChunkText(`${prefix}${part}`);
      if (effectiveLength(fullText) < MIN_EFFECTIVE_CHARS) continue;
      out.push({
        chunkId: makeChunkId("memory", botId, relPath, idx),
        sourceKind: "memory",
        scopeId: botId,
        docKey: relPath,
        chunkIndex: idx,
        chunkHash: computeChunkHash(fullText),
        text: fullText,
        label: relPath,
        meta: {
          at: Math.trunc(mtimeMs),
          ...(sec.heading ? { heading: sec.heading } : {}),
        },
        docAt: Math.trunc(mtimeMs),
      });
      idx += 1;
    }
  }
  if (relPath.startsWith("memory/log/") && out.length > MAX_CHUNKS_PER_MEMORY_LOG) {
    return out.slice(-MAX_CHUNKS_PER_MEMORY_LOG).map((chunk, i) => ({
      ...chunk,
      chunkIndex: i,
      chunkId: makeChunkId("memory", botId, relPath, i),
    }));
  }
  return out;
}

export interface IndexableMessageInput {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  text: string;
  from?: string;
  peer?: string;
}

export function chunkMessageRecord(input: IndexableMessageInput): RagChunkDraft[] {
  if (input.kind !== "text" && input.kind !== "digest") return [];
  const stripped = normalizeChunkText(stripStickerTags(input.text));
  if (!stripped || effectiveLength(stripped) < MIN_EFFECTIVE_CHARS) return [];

  const rawParts = splitLongText(stripped, MESSAGE_TARGET_CHARS, MESSAGE_MAX_CHARS, MESSAGE_OVERLAP_CHARS);
  const parts = rawParts.length > MAX_CHUNKS_PER_MESSAGE
    ? [...rawParts.slice(0, MAX_CHUNKS_PER_MESSAGE - 1), rawParts[rawParts.length - 1]!]
    : rawParts;
  const out: RagChunkDraft[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const text = parts[idx]!;
    if (effectiveLength(text) < MIN_EFFECTIVE_CHARS) continue;
    out.push({
      chunkId: makeChunkId("message", input.threadId, input.messageId, idx),
      sourceKind: "message",
      scopeId: input.threadId,
      docKey: input.messageId,
      chunkIndex: idx,
      chunkHash: computeChunkHash(text),
      text,
      label: input.kind === "digest" ? "digest" : input.role,
      meta: {
        at: Math.trunc(input.at),
        role: input.role,
        kind: input.kind,
        ...(input.from ? { from: input.from } : {}),
        ...(input.peer ? { peer: input.peer } : {}),
      },
      docAt: Math.trunc(input.at),
    });
  }
  return out;
}
