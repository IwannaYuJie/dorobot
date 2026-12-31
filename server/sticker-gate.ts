import type { DatabaseSync } from "node:sqlite";
import {
  parseStickerSegments, STICKER_EMOTION_SPECS, type BotStickerConfig, type StickerEmotionKey, type StickerFrequency,
} from "../shared/stickers.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { createStickerData } from "./host/tool-data.ts";
import { searchStickers } from "./sticker-search.ts";
import { getStickerThreadState, listStickers, setStickerThreadState } from "./stickers-db.ts";

const ONE_DAY_MS = 24 * 60 * 60_000;
const COOLDOWNS: Record<StickerFrequency, { turns: number; ms: number }> = {
  low: { turns: 5, ms: 90_000 }, medium: { turns: 2, ms: 30_000 }, high: { turns: 0, ms: 0 },
};

const ALIASES: Record<StickerEmotionKey, string[]> = {
  smug: ["得意", "傲娇邀功", "叉腰", "proud"], tsun: ["傲娇", "哼", "才没有", "tsundere"],
  shy: ["脸红", "羞羞", "blush"], hug: ["抱抱", "抱紧", "cuddle"], pat: ["摸头", "安慰", "headpat"],
  yay: ["开心", "太好啦", "欢呼", "happy"], lol: ["大笑", "哈哈哈", "lmao"], thumbs: ["点赞", "厉害", "thumbsup", "赞"],
  ok: ["好嘞", "没问题", "roger"], done: ["搞定", "完成", "finished"], work: ["开工", "干活", "working"],
  slack: ["偷懒", "划水", "slacking"], sleep: ["困困", "困了", "sleepy"], night: ["晚安啦", "睡觉啦", "goodnight"],
  shock: ["吃惊", "惊呆", "omg"], speechless: ["沉默", "尴尬", "awkward"], eyeroll: ["白眼", "嫌弃", "whatever"],
  tea: ["围观", "喝茶", "popcorn"], angry: ["生气", "气鼓鼓", "mad"], cry: ["难过", "哭哭", "sad"],
  run: ["溜了", "逃跑", "bye"], think: ["思考", "疑惑", "hmm"], please: ["拜托", "可怜兮兮", "beg"],
  fight: ["加油", "冲啊", "fighting"], hungry: ["饿了", "吃饭", "food"], water: ["喝水", "吨吨吨", "hydrate"],
};
const EMOTIONS = new Map(STICKER_EMOTION_SPECS.flatMap(({ slug, label }) =>
  [slug, label, ...ALIASES[slug]].map((alias) => [alias, slug] as const)));
const STICKER_MARKER = /\{\{\s*sticker\s*[:：]\s*([^{}\r\n]{0,120})\}\}|\[\[\s*sticker\s*[:：]\s*([^\][\r\n]{0,120})\]\]|【\s*(?:表情包?|sticker)\s*[:：]\s*([^【】\r\n]{0,120})】/gi;
const STICKER_LEAD = /(^|[\n。！？!?]|[ \t])(?:[那来我给送再接收这请你哈]*)(?:发|送|来|看|接收|接住)(?:给你|你|一张|个|张|一个|一枚|一下|下)?(?:这个|我的|一张|个)?(?:小)?(?:表情包?|贴纸)[ \t]*[:：！!~～]?[ \t]*$/u;
const HARD_MUTE = /(?:^|\n)[ \t]{0,3}(?:```|~~~)|(?:^|\n)\s*at (?:async )?\S+\s*\(|traceback|(?:\b\w*Error:|\b(?:FATAL|ERROR)\s*(?::|\[)|安全(?:告警|警报|事件)|security alert|(?:运行|编译|构建|部署|命令)失败|报错(?:日志|如下|信息))/i;
const TECHNICAL = /日志|报错|故障|诊断|排查|部署|修复|权限|数据库|服务器|端口|脚本|\b(?:HTTP|SQL|stack|trace|debug|deploy|rollback)\b/i;
const EXPLICIT_STICKER_REQUEST_NEGATION = /(?:别|不要|勿|禁止|停止|不用|不必|无须|无需|不能|不可以|不想|拒绝|少)/u;
const EXPLICIT_STICKER_REQUEST_DEV_META = /(?:测试|单测|正则|代码|源码|脚本|接口|插件|组件|分页|数据库|向量|报错|日志|bug)/iu;
const EXPLICIT_STICKER_REQUEST_ZH = /(?:^|[\s，,。！？!?~～、；;：:（(「『"'])([^，,。！？!?\n；;：:]{0,12}?)(?:发|来|甩|丢|整|送|赏|配)(?:给我|给咱|我)?(?:一)?(?:个|张|枚|波|点)(?:(?:[\p{Script=Han}]{1,4}的)?(?:表情包|表情图|表情|贴纸)|图)(?=$|[\s，,。！？!?~～、；;：:）)」』"']|给我|吧|呀|啊|嘛|呢|哦|哈|呗|啦|了|看看|鸭|捏|嘞|好不好|行不行|好吗|行吗|可以吗|谢谢)/gu;
const EXPLICIT_STICKER_REQUEST_EN = /(?:^|[\s,.;:!?("'])([^,.;:!?\n]{0,24}?)(?:send|give|drop|show)\s+(?:me\s+)?(?:a|an|one|another)\s+(?:[\w-]+\s+)?(?:sticker|meme)(?=$|[\s,.;:!?)"'])/gi;
const EXPLICIT_STICKER_REQUEST_EN_NEGATION = /\b(?:don't|dont|do\s+not|never|stop|no|not)\b/i;

export function isExplicitStickerRequest(userText?: string): boolean {
  const text = userText?.trim();
  if (!text || text.length > 500 || /```|~~~/.test(text)) return false;
  for (const match of text.matchAll(EXPLICIT_STICKER_REQUEST_ZH)) {
    const prefix = match[1] ?? "";
    const full = match[0] ?? "";
    if (EXPLICIT_STICKER_REQUEST_NEGATION.test(prefix)) continue;
    if (EXPLICIT_STICKER_REQUEST_DEV_META.test(full)) continue;
    return true;
  }
  for (const match of text.matchAll(EXPLICIT_STICKER_REQUEST_EN)) {
    const prefix = match[1] ?? "";
    const full = match[0] ?? "";
    if (EXPLICIT_STICKER_REQUEST_EN_NEGATION.test(prefix)) continue;
    if (/\b(?:code|test|bug|pr|script|api|modal|drawer|repo)\b/i.test(full)) continue;
    return true;
  }
  return false;
}

export function noteStickerMuteCommand(db: DatabaseSync, threadId: string, text: string, now = Date.now()): void {
  const command = text.trim();
  if (command.length > 80 || /[`\n]/.test(command)) return;
  const unmute = /^(?:现在|以后|接下来)?\s*(?:可以|允许|恢复)(?:你)?(?:继续)?发(?:送)?(?:表情包?|图)(?:了|啦|吧)?[。！!\s]*$/.test(command);
  const mute = /^(?:请|先|暂时|以后|接下来|今天|现在|求你|你|这轮|这次)*\s*(?:先)?(?:别|不要|禁止|停止)(?:再)?发(?:送)?(?:表情包?|图)(?:了|啦|吧)?[。！!\s]*$/.test(command);
  if (!mute && !unmute) return;
  const state = getStickerThreadState(db, threadId);
  setStickerThreadState(db, threadId, { ...state, mutedUntil: unmute ? null : now + ONE_DAY_MS });
}

function tokenize(text: string) {
  const labels: string[] = [];
  // Canonicalize into unique temporary IDs and let the shared parser protect Markdown code.
  let prefix = "sticker_gate_";
  while (text.includes(prefix)) prefix += "_";
  const replacements: string[] = [];
  const normalized = text.replace(STICKER_MARKER, (match: string, a?: string, b?: string, c?: string) => {
    labels.push((a ?? b ?? c ?? "").trim());
    replacements.push(match);
    return `{{sticker:${prefix}${labels.length - 1}}}`;
  });
  const segments = parseStickerSegments(normalized);
  const ids: string[] = [];
  const placeholder = new RegExp(String.raw`\{\{sticker:${prefix}(\d+)\}\}`, "g");
  const body = segments.map((segment) => {
    if (segment.kind === "text") return segment.text.replace(placeholder, (match, index: string) => replacements[Number(index)] ?? match);
    ids.push(labels[Number(segment.id.slice(prefix.length))]!);
    return "";
  }).join("");
  return { labels: ids, body };
}

export interface StickerGateOptions {
  db: DatabaseSync; threadId: string; text: string; enabled: boolean; config?: BotStickerConfig;
  userText?: string; persona?: string; now?: number; advanceTurn?: boolean; alreadySent?: boolean;
  random?: () => number;
}

function stickerPlan(options: StickerGateOptions) {
  const { db, threadId, text, enabled, config, now = Date.now(), alreadySent } = options;
  const { labels, body } = tokenize(text);
  const cleaned = labels.length ? body.replace(STICKER_LEAD, "$1").trim() : text;
  if (!labels.length && !config?.enabled) return;
  const state = getStickerThreadState(db, threadId);
  const cooldown = COOLDOWNS[config?.frequency ?? "medium"];
  const explicitRequest = isExplicitStickerRequest(options.userText);
  const cooldownSatisfied = explicitRequest
    || state.lastBotStickerAt === null
    || (state.botTurnsSinceSticker >= cooldown.turns && now - state.lastBotStickerAt >= cooldown.ms);
  const canSend = enabled && config?.enabled && !alreadySent && labels.length > 0
    && (state.mutedUntil ?? 0) <= now && !HARD_MUTE.test(cleaned)
    && !(cleaned.length > 350 && TECHNICAL.test(cleaned))
    && cooldownSatisfied;
  const eligible = canSend ? listStickers(db, config.packIds.length ? { packIds: config.packIds } : {})
    .filter(({ id }) => !state.recent.includes(id)) : [];
  function* choices() {
    if (!eligible.length) return;
    for (const label of labels) {
      const exact = eligible.find(({ id }) => id === label);
      if (exact) { yield { exact }; return; }
      if (/^[a-zA-Z0-9_-]{1,80}$/.test(label) && listHasExactId(db, label)) continue;
      const key = label.normalize("NFKC").toLowerCase().trim();
      yield { query: {
        label: key, emotion: EMOTIONS.get(key), userText: options.userText, persona: options.persona,
        random: options.random,
      } };
    }
  }
  return { state, now, cleaned, eligible, choices };
}

type Picked = { label: string; id: string };
type Search = ReturnType<typeof createStickerData>["search"];

async function choose(plan: NonNullable<ReturnType<typeof stickerPlan>>, search: Search) {
  for (const { query } of plan.choices()) {
    if (!query) break;
    const hit = await search(plan.eligible, query);
    if (hit) return { label: query.label, id: hit.id };
  }
}

export function createStickerDelivery(
  optionsFor: (event: RuntimeEvent) => StickerGateOptions | undefined,
  search: Search, publish: (event: RuntimeEvent) => void,
) {
  const pending = new Map<string, Promise<void>>();
  const selected = new Map<string, Picked>();

  function deliver(event: RuntimeEvent) {
    if (event.type !== "item.completed" || event.itemType !== "assistant_text" || !/sticker\s*[:：]|【\s*表情/i.test(event.text)) {
      return publish(event);
    }
    const options = optionsFor(event);
    const plan = options && stickerPlan(options);
    if (!plan?.choices().next().value?.query) return publish(event);
    return choose(plan, search).catch(() => undefined).then(hit => {
      if (hit) selected.set(event.eventId, hit);
      try { publish(event); }
      finally { selected.delete(event.eventId); }
    });
  }

  function send(event: RuntimeEvent) {
    const { threadId } = event;
    const prior = pending.get(threadId);
    const work = prior ? prior.then(() => deliver(event)) : deliver(event);
    if (!work) return;
    const tail = work.catch(error => console.warn("Sticker delivery failed", error)).finally(() => {
      if (pending.get(threadId) === tail) pending.delete(threadId);
    });
    pending.set(threadId, tail);
  }

  return {
    send, pending: (threadId: string) => pending.get(threadId), selected: (event: RuntimeEvent) => selected.get(event.eventId) ?? null,
    async flush() { while (pending.size) await Promise.all(pending.values()); },
  };
}

export function applyStickerGate(options: StickerGateOptions, selected?: Picked | null): { text: string; dropEmpty: boolean; stickerId?: string } {
  const { db, threadId, text, advanceTurn = true } = options;
  const plan = stickerPlan(options);
  if (!plan) return { text, dropEmpty: !text.trim() };
  const { state, now, cleaned, eligible } = plan;
  let stickerId: string | undefined;
  for (const { exact, query } of plan.choices()) {
    const chosen = exact ?? (selected === undefined ? searchStickers(db, eligible, query)
      : selected?.label === query.label ? eligible.find(item => item.id === selected.id) : undefined);
    if (chosen) {
      stickerId = chosen.id;
      break;
    }
  }
  if (advanceTurn) {
    state.recent.push(null);
    state.botTurnsSinceSticker += 1;
  }
  if (stickerId) {
    state.recent[state.recent.length - 1] = stickerId;
    state.botTurnsSinceSticker = 0;
    state.lastBotStickerAt = now;
  }
  if (advanceTurn || stickerId) setStickerThreadState(db, threadId, state);
  const output = stickerId ? [cleaned, `{{sticker:${stickerId}}}`].filter(Boolean).join("\n") : cleaned;
  return { text: output, dropEmpty: !output.trim(), stickerId };
}

function listHasExactId(db: DatabaseSync, id: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM stickers WHERE id = ?").get(id));
}

// Keep marker syntax off the live wire until the terminal item has passed the gate.
export function filterStickerDelta(text: string): { delta: string; pending: string } {
  const filtered = text.replace(STICKER_MARKER, "");
  const tail = filtered.match(/(?:\{(?:\{\s*(?:[a-z]{0,7}|sticker\s*[:：][^{}\r\n]{0,120}\}?))?|\[(?:\[\s*(?:[a-z]{0,7}|sticker\s*[:：][^\][\r\n]{0,120}\]?))?|【\s*(?:[a-z]{0,7}|表情?包?|(?:表情包?|sticker)\s*[:：][^】\r\n]{0,120}))$/i)?.[0] ?? "";
  return { delta: tail ? filtered.slice(0, -tail.length) : filtered, pending: tail };
}
