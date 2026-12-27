import { hasCjk } from "./cjk-search.ts";
import { recallTerms, type MemoryHit, type RecallHit } from "./message-db.ts";
import type { RagDenseHit } from "./rag-store.ts";
import { stripStickerTags } from "../shared/stickers.ts";

export interface HybridThresholds {
  /** Minimum cosine similarity for a dense-only hit (zero specific FTS5 corroboration). */
  minSimilarity: number;
  /** Minimum cosine similarity when corroborated by both Dense and specific FTS5 terms. */
  corroboratedSimilarity: number;
  /** Minimum cosine similarity floor for an FTS5-only hit whose vector is known (unless exact literal token matched). */
  ftsVectorFloor: number;
}

export const DEFAULT_HYBRID_THRESHOLDS: HybridThresholds = {
  minSimilarity: 0.64,
  corroboratedSimilarity: 0.46,
  ftsVectorFloor: 0.40,
};

const RRF_K = 40;
const W_DENSE = 1.0;
const W_FTS = 0.85;
const RECENCY_HALF_LIFE_DAYS = 30;
const RECENCY_MAX_BOOST = 0.08;
const LIVE_EXCERPT_MAX_CHARS = 600;

/**
 * Low-information conversational boilerplate and ultra-broad terms that should NOT by themselves
 * authorize FTS5-only recall or lower the dense similarity bar without a specific domain term.
 */
const LOW_SPECIFICITY_TERMS = new Set([
  "那种", "这种", "改成", "不能", "能不", "也有", "东西", "什么", "怎么", "如何", "优化",
  "系统", "模型", "免费", "现在", "一下", "一个", "一些", "问题", "方法", "方式", "方案",
  "功能", "使用", "进行", "需要", "可能", "觉得", "感觉", "或者", "其实", "应该", "还是",
  "就是", "不是", "没有", "已经", "可以", "如果", "然后", "因为", "所以", "还有", "这个",
  "那个", "这里", "那里", "自己", "大家", "一样", "有点", "比较", "较好", "非常", "真的",
  "确实", "肯定", "好像", "大概", "之类", "搞个", "弄个", "用个", "看看", "试试", "试下",
  "的话", "是不是", "有没有", "行不行", "好不好", "能不能", "帮我", "请问", "记得", "告诉",
  "今天", "明天", "昨天", "点什", "怎么样", "好吃",
  "system", "model", "models", "free", "change", "update", "optimize", "thing", "stuff", "way",
]);

/**
 * High-specificity structural technical patterns ONLY:
 * - IPv4 / IPv4:port (`192.0.2.44`, `127.0.0.1:8080`)
 * - Unix-style file paths (`scripts/sample-deploy.sh`, `/srv/agent-data`)
 * - Hyphenated / underscored / dotted technical identifiers, filenames, domains (`sample-deploy.sh`, `catalog-east`, `bge-small-zh-v1.5`)
 * - CLI long flags (`--check`, `--rollback`)
 * - Alphanumeric codes/versions (`gpt4`, `arm64`, `doro26`)
 * - Multi-hump CamelCase/PascalCase symbols (`OpenMausBot`, `RagService`, `buildRecallHybrid`)
 *
 * Intentionally excludes bare numbers (years like `2026`, amounts like `500`) and plain
 * single-capitalized words (`Claude`, `Google`, `Gemini`) to avoid high-noise exact bypasses.
 */
const STRUCTURAL_EXACT_TOKEN_RE =
  /(?:(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?(?![\d.])|[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+|\b[a-zA-Z][a-zA-Z0-9_-]*[._-][a-zA-Z0-9_.-]+\b|(?:^|[\s(`"'（【])(--[a-zA-Z0-9][a-zA-Z0-9-]*)|\b[a-zA-Z]{2,}[0-9]+[a-zA-Z0-9._-]*\b|\b(?:[a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z]+[A-Z][a-zA-Z0-9]*)\b)/g;

/** Contextual port numbers: `8080 端口`, `端口 8080`, `port 18080`, `:8080`, `localhost:8080`. */
const PORT_PREFIX_RE = /(?:(?:\bport\b|端口|监听|\blisten\b|\blocalhost\b|127\.0\.0\.1|0\.0\.0\.0)\s*:?\s*|(?<=[:]))(\d{2,5})(?!\d)/gi;
const PORT_SUFFIX_RE = /(?<!\d)(\d{3,5})\s*(?:端口|port\b)/gi;

function isCalendarYear(num: number): boolean {
  return num >= 1900 && num <= 2099;
}

export function extractExactTokens(query: string): string[] {
  const found = new Set<string>();
  for (const match of query.matchAll(STRUCTURAL_EXACT_TOKEN_RE)) {
    const raw = (match[1] ?? match[0] ?? "").trim().toLowerCase();
    if (!raw || raw.length < 3) continue;
    if (LOW_SPECIFICITY_TERMS.has(raw)) continue;
    found.add(raw);
  }
  for (const match of query.matchAll(PORT_PREFIX_RE)) {
    const digits = match[1]?.trim();
    if (!digits) continue;
    const port = Number(digits);
    const explicitColon = match[0].startsWith(":") || /\bport\b/i.test(match[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!explicitColon && isCalendarYear(port)) continue;
    if (digits.length >= 3) found.add(digits);
  }
  for (const match of query.matchAll(PORT_SUFFIX_RE)) {
    const digits = match[1]?.trim();
    if (!digits) continue;
    const port = Number(digits);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || isCalendarYear(port)) continue;
    found.add(digits);
  }
  return [...found];
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileExactToken(token: string): string | RegExp {
  if (/^\d+$/.test(token) || token.length <= 5) {
    return new RegExp(`(?<![a-z0-9])${escapeRegex(token)}(?![a-z0-9])`, "i");
  }
  return token;
}

function matchExactToken(haystackLower: string, token: string | RegExp): boolean {
  return typeof token === "string" ? haystackLower.includes(token) : token.test(haystackLower);
}

export function hasExactTokenMatch(exactTokens: readonly string[], haystack: string): boolean {
  if (!exactTokens.length || !haystack) return false;
  const lower = haystack.toLowerCase();
  return exactTokens.some((tok) => matchExactToken(lower, compileExactToken(tok)));
}

function specificTerms(query: string) {
  const terms = recallTerms(query).filter((term) => !LOW_SPECIFICITY_TERMS.has(term));
  return { terms, bigrams: terms.filter(hasCjk) };
}

function countMatches({ terms, bigrams }: ReturnType<typeof specificTerms>, bracketedSnippet: string): number {
  if (!terms.length) return 0;
  const matched = new Set<string>();
  for (const match of bracketedSnippet.matchAll(/\[([^[\]]+)\]/g)) {
    const region = match[1]!.toLowerCase();
    if (hasCjk(region)) {
      for (const term of bigrams) {
        if (region.includes(term)) matched.add(term);
      }
    } else if (!LOW_SPECIFICITY_TERMS.has(region) && terms.some((t) => region.startsWith(t) || t.startsWith(region))) {
      matched.add(region);
    }
  }
  return matched.size;
}

export function specificMatchedTermCount(query: string, bracketedSnippet: string): number {
  return countMatches(specificTerms(query), bracketedSnippet);
}

export function recencyMultiplier(docAt: number | undefined, now: number = Date.now()): number {
  if (!docAt || !Number.isFinite(docAt) || docAt <= 0) return 1;
  const ageDays = Math.max(0, (now - docAt) / 86_400_000);
  return 1 + RECENCY_MAX_BOOST * Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);
}

const stripBrackets = (snippet: string) => snippet.replace(/\[([^[\]]+)\]/g, "$1");
const normalizeForCompare = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Checks whether a cached chunk snippet still appears in the live source text (allowing for
 * `[heading] ` chunk prefix added by the Markdown chunker and whitespace normalization).
 */
function chunkStillInLiveText(chunkText: string, liveText: string): boolean {
  const stripped = chunkText.replace(/^\[[^[\]]{1,120}\]\s+/, "").trim();
  const normChunk = normalizeForCompare(stripped);
  if (!normChunk) return false;
  const normLive = normalizeForCompare(liveText);
  if (!normLive) return false;
  const probe = normChunk.length > 80 ? normChunk.slice(0, 80) : normChunk;
  return normLive.includes(probe);
}

function clipLiveExcerpt(liveText: string): string {
  const clean = liveText.trim();
  return clean.length > LIVE_EXCERPT_MAX_CHARS ? `${clean.slice(0, LIVE_EXCERPT_MAX_CHARS)}…` : clean;
}

function computeHybridScore(params: {
  denseRank?: number;
  ftsRank?: number;
  similarity?: number;
  exactMatch: boolean;
  docAt?: number;
  now: number;
  extraBonus?: number;
}): number {
  const rrfDense = params.denseRank !== undefined ? W_DENSE / (RRF_K + params.denseRank) : 0;
  const rrfFts = params.ftsRank !== undefined ? W_FTS / (RRF_K + params.ftsRank) : 0;
  const simBonus = params.similarity !== undefined ? 0.35 * Math.max(0, params.similarity - 0.35) : 0;
  const exactBonus = params.exactMatch ? 0.06 : 0;
  const base = rrfDense + rrfFts + simBonus + exactBonus + (params.extraBonus ?? 0);
  return base * recencyMultiplier(params.docAt, params.now);
}

export interface LiveMemoryCheckResult {
  text: string;
  at?: number;
}

export interface LiveMessageCheckResult {
  text: string;
  at?: number;
  role?: string;
  kind?: string;
  from?: string;
  peer?: string;
}

export interface HybridMemoryResult {
  botId: string;
  file: string;
  at?: number;
  snippet: string;
  score: number;
  similarity?: number;
  origin: "hybrid" | "dense" | "fts";
}

interface FusionInputs<T> {
  query: string;
  ftsHits: readonly T[];
  denseHits: readonly RagDenseHit[];
  exactHits?: readonly RagDenseHit[];
  docSimilarities?: ReadonlyMap<string, number>;
  denseActive: boolean;
  thresholds?: Partial<HybridThresholds>;
  limit: number;
  now?: number;
}

type Ranked<T> = { hit: T; rank: number };

interface Candidate<T> {
  fts?: Ranked<T>;
  dense?: Ranked<RagDenseHit>;
  exact?: Ranked<RagDenseHit>;
}

function rankedCandidates<T>(params: FusionInputs<T>, ftsKey: (hit: T) => string): Map<string, Candidate<T>> {
  const candidates = new Map<string, Candidate<T>>();
  function entry(key: string): Candidate<T> {
    let candidate = candidates.get(key);
    if (!candidate) {
      candidate = {};
      candidates.set(key, candidate);
    }
    return candidate;
  }
  function addVectorHits(kind: "dense" | "exact", hits: readonly RagDenseHit[]) {
    hits.forEach((hit, index) => {
      entry(`${hit.scopeId}\0${hit.docKey}`)[kind] ??= { hit, rank: index + 1 };
    });
  }
  params.ftsHits.forEach((hit, index) => {
    entry(ftsKey(hit)).fts ??= { hit, rank: index + 1 };
  });
  addVectorHits("dense", params.denseHits);
  addVectorHits("exact", params.exactHits ?? []);
  return candidates;
}

function prepareFusion<T extends { snippet: string }>(params: FusionInputs<T>, ftsKey: (hit: T) => string) {
  const t: HybridThresholds = { ...DEFAULT_HYBRID_THRESHOLDS, ...params.thresholds };
  const now = params.now ?? Date.now();
  const matchers = extractExactTokens(params.query).map(compileExactToken);
  function matchesExact(haystack: string): boolean {
    if (!matchers.length || !haystack) return false;
    const lower = haystack.toLowerCase();
    return matchers.some((matcher) => matchExactToken(lower, matcher));
  }
  const candidates = rankedCandidates(params, ftsKey);
  let terms: ReturnType<typeof specificTerms> | undefined;

  function originOf(
    { fts, dense, exact }: Candidate<T>,
    { exactMatch, staleVectorChunk, knownSim }: { exactMatch: boolean; staleVectorChunk: boolean; knownSim?: number },
  ): HybridMemoryResult["origin"] | undefined {
    if (staleVectorChunk && !fts && !exactMatch) return;
    if (exact && exactMatch) return dense && !staleVectorChunk ? "hybrid" : "fts";
    let count: number | undefined;
    const specificCount = () => count ??= fts ? countMatches(terms ??= specificTerms(params.query), fts.hit.snippet) : 0;
    if (dense && !staleVectorChunk) {
      if (fts && (exactMatch || specificCount() >= 1)) {
        const needed = exactMatch ? 0 : specificCount() >= 2 ? t.corroboratedSimilarity : Math.max(t.corroboratedSimilarity, Math.min(t.minSimilarity, 0.60));
        return dense.hit.similarity < needed ? undefined : "hybrid";
      }
      return dense.hit.similarity < t.minSimilarity ? undefined : "dense";
    }
    if (!fts) return;
    if (params.denseActive && !exactMatch) {
      if (specificCount() < 2) return;
      if (!staleVectorChunk && knownSim !== undefined && knownSim < t.ftsVectorFloor) return;
    }
    return "fts";
  }

  return { now, matchesExact, candidates, originOf };
}

export function fuseMemoryCandidates(params: FusionInputs<MemoryHit & { botId: string }> & {
  /** Optional live source-of-truth verifier to drop deleted/expired memory files or replace stale pre-edit chunks. */
  verifyLiveMemory?: (botId: string, file: string) => LiveMemoryCheckResult | null;
}): HybridMemoryResult[] {
  const { now, matchesExact, candidates, originOf } = prepareFusion(params, (hit) => `${hit.botId}\0${hit.file}`);
  const scored: HybridMemoryResult[] = [];

  for (const [key, candidate] of candidates) {
    const { fts, dense, exact } = candidate;
    const botId = exact?.hit.scopeId ?? dense?.hit.scopeId ?? fts!.hit.botId;
    const file = exact?.hit.docKey ?? dense?.hit.docKey ?? fts!.hit.file;

    // Live source-of-truth verification: drop deleted/expired files and neutralize edited/stale cached chunks.
    let liveVerified: LiveMemoryCheckResult | null | undefined;
    let staleVectorChunk = false;
    if (params.verifyLiveMemory) {
      liveVerified = params.verifyLiveMemory(botId, file);
      if (!liveVerified || !liveVerified.text.trim()) continue;
      const vecText = exact?.hit.text ?? dense?.hit.text;
      if (vecText && !chunkStillInLiveText(vecText, liveVerified.text)) {
        staleVectorChunk = true;
      }
    }

    const knownSim = dense?.hit.similarity ?? (exact?.hit.similarity ? exact.hit.similarity : undefined) ?? params.docSimilarities?.get(key);
    const rawDisplayText = staleVectorChunk && liveVerified
      ? clipLiveExcerpt(liveVerified.text)
      : (exact?.hit.text ?? dense?.hit.text ?? (fts ? stripBrackets(fts.hit.snippet) : ""));
    const exactHaystack = liveVerified ? `${file} ${liveVerified.text}` : `${file} ${rawDisplayText}`;
    const exactMatch = (!liveVerified && Boolean(exact)) || matchesExact(exactHaystack);
    const origin = originOf(candidate, { exactMatch, staleVectorChunk, knownSim });
    if (!origin) continue;

    const at = liveVerified?.at ?? exact?.hit.docAt ?? dense?.hit.docAt ?? fts?.hit.at;
    const snippet = staleVectorChunk && liveVerified
      ? (fts ? stripBrackets(fts.hit.snippet) : clipLiveExcerpt(liveVerified.text))
      : (exact && exactMatch ? exact.hit.text : fts && exactMatch ? stripBrackets(fts.hit.snippet) : rawDisplayText);
    const score = computeHybridScore({
      denseRank: staleVectorChunk ? undefined : dense?.rank,
      ftsRank: fts?.rank ?? (exact && exactMatch ? exact.rank : undefined),
      similarity: staleVectorChunk ? undefined : knownSim,
      exactMatch,
      docAt: at,
      now,
    });

    scored.push({
      botId,
      file,
      at,
      snippet,
      score,
      ...(!staleVectorChunk && knownSim !== undefined ? { similarity: knownSim } : {}),
      origin,
    });
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, params.limit);
}

export interface HybridConversationResult {
  hit: RecallHit;
  score: number;
  similarity?: number;
  origin: "hybrid" | "dense" | "fts";
}

export function fuseConversationCandidates(params: FusionInputs<RecallHit> & {
  /** Optional live source-of-truth verifier against messages.db to prevent recalling deleted or stale edited messages. */
  verifyLiveMessage?: (threadId: string, messageId: string) => LiveMessageCheckResult | null;
}): HybridConversationResult[] {
  const { now, matchesExact, candidates, originOf } = prepareFusion(params, (hit) => `${hit.threadId}\0${hit.messageId}`);
  const scored: HybridConversationResult[] = [];

  for (const [key, candidate] of candidates) {
    const { fts, dense, exact } = candidate;
    const threadId = fts?.hit.threadId ?? exact?.hit.scopeId ?? dense!.hit.scopeId;
    const messageId = fts?.hit.messageId ?? exact?.hit.docKey ?? dense!.hit.docKey;

    // Live source-of-truth verification against messages.db: never recall deleted messages or stale pre-edit text.
    let liveVerified: LiveMessageCheckResult | null | undefined;
    let liveCleanText = "";
    let staleVectorChunk = false;
    if (params.verifyLiveMessage) {
      liveVerified = params.verifyLiveMessage(threadId, messageId);
      if (!liveVerified) continue;
      liveCleanText = stripStickerTags(liveVerified.text).trim();
      if (!liveCleanText) continue;
      const vecText = exact?.hit.text ?? dense?.hit.text;
      if (vecText && !chunkStillInLiveText(vecText, liveCleanText)) {
        staleVectorChunk = true;
      }
    }

    const knownSim = dense?.hit.similarity ?? (exact?.hit.similarity ? exact.hit.similarity : undefined) ?? params.docSimilarities?.get(key);
    const plainText = staleVectorChunk && liveCleanText
      ? clipLiveExcerpt(liveCleanText)
      : (exact?.hit.text ?? dense?.hit.text ?? (fts ? stripBrackets(fts.hit.snippet) : ""));
    const exactHaystack = liveCleanText || plainText;
    const exactMatch = (!liveVerified && Boolean(exact)) || matchesExact(exactHaystack);
    const origin = originOf(candidate, { exactMatch, staleVectorChunk, knownSim });
    if (!origin) continue;

    const vecHit = exact?.hit ?? dense?.hit;
    const hit: RecallHit = fts
      ? {
          ...fts.hit,
          snippet: staleVectorChunk && liveCleanText
            ? stripBrackets(fts.hit.snippet)
            : exact && exactMatch
              ? exact.hit.text
              : exactMatch
                ? stripBrackets(fts.hit.snippet)
                : dense
                  ? dense.hit.text
                  : stripBrackets(fts.hit.snippet),
        }
      : {
          threadId,
          messageId,
          at: liveVerified?.at ?? vecHit!.docAt,
          role: liveVerified?.role ?? vecHit!.meta.role ?? "assistant",
          ...((liveVerified?.kind ?? vecHit!.meta.kind) === "digest" ? { kind: "digest" as const } : {}),
          snippet: staleVectorChunk && liveCleanText ? clipLiveExcerpt(liveCleanText) : vecHit!.text,
          ...((liveVerified?.from ?? vecHit!.meta.from) ? { from: liveVerified?.from ?? vecHit!.meta.from } : {}),
          ...((liveVerified?.peer ?? vecHit!.meta.peer) ? { peer: liveVerified?.peer ?? vecHit!.meta.peer } : {}),
        };

    const kindBonus = hit.kind === "digest" ? 0 : 0.008;
    const score = computeHybridScore({
      denseRank: staleVectorChunk ? undefined : dense?.rank,
      ftsRank: fts?.rank ?? (exact && exactMatch ? exact.rank : undefined),
      similarity: staleVectorChunk ? undefined : knownSim,
      exactMatch,
      docAt: hit.at,
      now,
      extraBonus: kindBonus,
    });

    scored.push({
      hit,
      score,
      ...(!staleVectorChunk && knownSim !== undefined ? { similarity: knownSim } : {}),
      origin,
    });
  }

  return scored.sort((a, b) => b.score - a.score || b.hit.at - a.hit.at).slice(0, params.limit);
}
