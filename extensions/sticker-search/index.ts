export type StickerCandidate = {
  id: string;
  emotionMatch: boolean;
  labelMatch: number;
  contextScore: number;
  semanticScore: number;
  personaMatch: boolean;
};

const NEAR_SCORE_WINDOW = 2.0;
const BROAD_POOL_LIMIT = 24;
const FOCUSED_POOL_LIMIT = 8;
const STRONG_SEMANTIC_SCORE = 1.0;

export function rankStickers(rows: readonly StickerCandidate[]): string[] {
  const candidates = rows.map(({ id, emotionMatch, labelMatch, contextScore, semanticScore, personaMatch }) => {
    const score = Number(emotionMatch) * 20 + labelMatch * 3 + contextScore
      + semanticScore + Number(personaMatch) * 2;
    return { id, score, emotionMatch, contextScore, semanticScore };
  });
  if (candidates.length === 0) return [];
  candidates.sort((left, right) => right.score - left.score);
  const best = candidates[0]!;
  const hasStrongContextOrSemantic = !best.emotionMatch
    || best.contextScore > 0
    || best.semanticScore >= STRONG_SEMANTIC_SCORE;
  const poolLimit = hasStrongContextOrSemantic ? FOCUSED_POOL_LIMIT : BROAD_POOL_LIMIT;
  return candidates
    .filter((candidate) => candidate.score >= best.score - NEAR_SCORE_WINDOW)
    .slice(0, poolLimit)
    .map(candidate => candidate.id);
}

export function check() {
  return rankStickers([]).length === 0;
}

export function invoke(method: string, input: StickerCandidate[]) {
  if (method !== "search") throw new Error("Unknown sticker operation");
  return rankStickers(input);
}
