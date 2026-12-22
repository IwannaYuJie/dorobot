import type { DatabaseSync } from "node:sqlite";
import type { Resvg as ResvgClass } from "@resvg/resvg-js";

import { STICKER_EMOTION_SPECS, type StickerEmotionKey, type StickerPack, type StickerRecord } from "../shared/stickers.ts";
import { nativeRequire } from "./data/engine.ts";
import { createStickerFromBuffer, createStickerPack, getSticker, listStickers, readStickerBuffer, updateSticker } from "./stickers-db.ts";

let resvgModule: { Resvg: typeof ResvgClass } | null = null;
function loadResvg(): typeof ResvgClass {
  resvgModule ??= nativeRequire()("@resvg/resvg-js") as { Resvg: typeof ResvgClass };
  return resvgModule.Resvg;
}

export const PRESET_STICKER_PACK_ID = "preset_doro_pack";

interface PresetStickerSpec {
  id: string;
  filename: string;
  keywords: string;
  svg: string;
}

function makeStickerSvg(bg: string, ring: string, face: string, label: string, accent: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <defs>
      <filter id="sh" x="-10%" y="-10%" width="120%" height="120%">
        <feDropShadow dx="0" dy="6" stdDeviation="6" flood-color="#000000" flood-opacity="0.16"/>
      </filter>
    </defs>
    <g filter="url(#sh)">
      <circle cx="128" cy="126" r="98" fill="${bg}" stroke="${ring}" stroke-width="8"/>
      <polygon points="56,64 82,28 108,60" fill="${bg}" stroke="${ring}" stroke-width="6" stroke-linejoin="round"/>
      <polygon points="200,64 174,28 148,60" fill="${bg}" stroke="${ring}" stroke-width="6" stroke-linejoin="round"/>
      <circle cx="128" cy="126" r="88" fill="${bg}"/>
    </g>
    ${face}
    <rect x="34" y="186" width="188" height="44" rx="22" fill="${accent}" stroke="#ffffff" stroke-width="4"/>
    <text x="128" y="215" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="800" fill="#ffffff">${label}</text>
  </svg>`;
}

const LEGACY_PRESETS: readonly PresetStickerSpec[] = [
  {
    id: "preset_proud",
    filename: "01_叉腰得意.png",
    keywords: "傲娇得意, 叉腰邀功, proud, smug, wink, 漂亮完成",
    svg: makeStickerSvg(
      "#FFE8D6",
      "#F97316",
      `<ellipse cx="86" cy="134" rx="14" ry="8" fill="#FDA4AF" opacity="0.7"/>
       <ellipse cx="170" cy="134" rx="14" ry="8" fill="#FDA4AF" opacity="0.7"/>
       <path d="M76 112 Q92 98 108 112" stroke="#292524" stroke-width="6" fill="none" stroke-linecap="round"/>
       <circle cx="164" cy="110" r="9" fill="#292524"/>
       <circle cx="161" cy="107" r="3" fill="#ffffff"/>
       <path d="M114 140 Q128 156 144 138" stroke="#292524" stroke-width="6" fill="none" stroke-linecap="round"/>`,
      "PROUD!",
      "#F97316",
    ),
  },
  {
    id: "preset_sparkle",
    filename: "02_闪亮期待.png",
    keywords: "开心好耶, 闪亮期待, excited, yay, happy, sparkle, 太棒了",
    svg: makeStickerSvg(
      "#FEF3C7",
      "#F59E0B",
      `<circle cx="92" cy="112" r="12" fill="#292524"/>
       <circle cx="164" cy="112" r="12" fill="#292524"/>
       <circle cx="88" cy="107" r="4" fill="#ffffff"/>
       <circle cx="160" cy="107" r="4" fill="#ffffff"/>
       <polygon points="48,96 54,108 66,112 54,116 48,128 42,116 30,112 42,108" fill="#FBBF24"/>
       <polygon points="208,90 213,100 223,103 213,106 208,116 203,106 193,103 203,100" fill="#FBBF24"/>
       <path d="M110 138 Q128 162 146 138 Z" fill="#FB7185" stroke="#292524" stroke-width="5"/>`,
      "YAY!",
      "#D97706",
    ),
  },
  {
    id: "preset_working",
    filename: "03_收到开工.png",
    keywords: "收到开工, 认真干活, 敲键盘, working, coding, roger, on it",
    svg: makeStickerSvg(
      "#E0F2FE",
      "#0284C7",
      `<rect x="74" y="102" width="40" height="22" rx="6" fill="none" stroke="#0F172A" stroke-width="5"/>
       <rect x="142" y="102" width="40" height="22" rx="6" fill="none" stroke="#0F172A" stroke-width="5"/>
       <line x1="114" y1="113" x2="142" y2="113" stroke="#0F172A" stroke-width="5"/>
       <circle cx="94" cy="113" r="5" fill="#0F172A"/>
       <circle cx="162" cy="113" r="5" fill="#0F172A"/>
       <path d="M116 144 L140 144" stroke="#0F172A" stroke-width="6" stroke-linecap="round"/>`,
      "ON IT!",
      "#0284C7",
    ),
  },
  {
    id: "preset_sleep",
    filename: "04_快去睡觉.png",
    keywords: "催主人睡觉, 熬夜困困, 晚安, sleep, goodnight, tired, 休息",
    svg: makeStickerSvg(
      "#EDE9FE",
      "#7C3AED",
      `<path d="M76 116 Q92 126 108 116" stroke="#3B0764" stroke-width="6" fill="none" stroke-linecap="round"/>
       <path d="M148 116 Q164 126 180 116" stroke="#3B0764" stroke-width="6" fill="none" stroke-linecap="round"/>
       <circle cx="128" cy="146" r="10" fill="#FDA4AF" stroke="#3B0764" stroke-width="4"/>
       <text x="176" y="76" font-family="sans-serif" font-size="26" font-weight="900" fill="#7C3AED">Z</text>
       <text x="196" y="56" font-family="sans-serif" font-size="18" font-weight="900" fill="#7C3AED">z</text>`,
      "SLEEP!",
      "#7C3AED",
    ),
  },
  {
    id: "preset_shock",
    filename: "05_猫猫震惊.png",
    keywords: "震惊惊讶, 呆住, 离谱, shocked, surprised, what, omg",
    svg: makeStickerSvg(
      "#FCE7F3",
      "#DB2777",
      `<circle cx="90" cy="110" r="16" fill="#ffffff" stroke="#1F2937" stroke-width="5"/>
       <circle cx="166" cy="110" r="16" fill="#ffffff" stroke="#1F2937" stroke-width="5"/>
       <circle cx="90" cy="110" r="5" fill="#1F2937"/>
       <circle cx="166" cy="110" r="5" fill="#1F2937"/>
       <ellipse cx="128" cy="148" rx="14" ry="18" fill="#FB7185" stroke="#1F2937" stroke-width="5"/>`,
      "WHAT?!",
      "#DB2777",
    ),
  },
  {
    id: "preset_pat",
    filename: "06_摸摸头安慰.png",
    keywords: "摸摸头, 安慰加油, 抱抱辛苦了, pat, hug, comfort, cheer up",
    svg: makeStickerSvg(
      "#DCFCE7",
      "#16A34A",
      `<path d="M76 114 Q92 100 108 114" stroke="#14532D" stroke-width="6" fill="none" stroke-linecap="round"/>
       <path d="M148 114 Q164 100 180 114" stroke="#14532D" stroke-width="6" fill="none" stroke-linecap="round"/>
       <ellipse cx="82" cy="134" rx="13" ry="8" fill="#FCA5A5"/>
       <ellipse cx="174" cy="134" rx="13" ry="8" fill="#FCA5A5"/>
       <path d="M114 140 Q128 152 142 140" stroke="#14532D" stroke-width="6" fill="none" stroke-linecap="round"/>`,
      "PAT PAT",
      "#16A34A",
    ),
  },
  {
    id: "preset_tea",
    filename: "07_喝茶吃瓜.png",
    keywords: "喝茶吃瓜, 淡定围观, 摸鱼悠闲, tea, chill, watching, sip",
    svg: makeStickerSvg(
      "#ECFDF5",
      "#059669",
      `<line x1="76" y1="112" x2="108" y2="112" stroke="#064E3B" stroke-width="6" stroke-linecap="round"/>
       <line x1="148" y1="112" x2="180" y2="112" stroke="#064E3B" stroke-width="6" stroke-linecap="round"/>
       <path d="M116 140 Q128 146 140 140" stroke="#064E3B" stroke-width="5" fill="none" stroke-linecap="round"/>
       <rect x="106" y="148" width="44" height="28" rx="6" fill="#ffffff" stroke="#064E3B" stroke-width="4"/>`,
      "CHILL~",
      "#059669",
    ),
  },
  {
    id: "preset_ok",
    filename: "08_比心搞定.png",
    keywords: "搞定收工, 比心谢谢, 没问题, ok, done, love, thanks",
    svg: makeStickerSvg(
      "#FFE4E6",
      "#E11D48",
      `<circle cx="92" cy="112" r="10" fill="#4C0519"/>
       <path d="M148 112 Q164 100 180 112" stroke="#4C0519" stroke-width="6" fill="none" stroke-linecap="round"/>
       <path d="M128 134 C122 126 110 128 110 138 C110 148 128 158 128 158 C128 158 146 148 146 138 C146 128 134 126 128 134 Z" fill="#FB7185"/>`,
      "OK! ♥",
      "#E11D48",
    ),
  },
];

const LEGACY_EMOTIONS = ["smug", "yay", "work", "sleep", "shock", "pat", "tea", "done"] as const;
const VARIANTS = new Set(["smug", "tsun", "sleep", "shock", "thumbs", "yay"]);

type Expression = "wink" | "pout" | "smile" | "laugh" | "surprised" | "tired" | "flat" | "weep";

const EXPRESSIONS: Record<Expression, string> = {
  wink: '<path d="M67 118q14-18 27 0 M116 151q15 12 30-6"/><circle cx="168" cy="116" r="8" fill="#34213d"/>',
  pout: '<path d="M67 110l23 9 M161 119l23-9 M114 151q13-9 26 0"/>',
  smile: '<path d="M66 120q14-19 27 0 M160 120q14-19 27 0 M111 145q18 23 36 0" fill="#fa7ca1"/>',
  laugh: '<path d="M64 112l26 11-26 9 M188 112l-26 11 26 9 M103 144h51q-24 48-51 0" fill="#fa7ca1"/>',
  surprised: '<circle cx="80" cy="116" r="13" fill="white"/><circle cx="174" cy="116" r="13" fill="white"/><ellipse cx="127" cy="151" rx="10" ry="14" fill="#fa7ca1"/>',
  tired: '<path d="M65 119q15 13 30 0 M160 119q15 13 30 0"/><ellipse cx="127" cy="149" rx="8" ry="7" fill="#fa7ca1"/>',
  flat: '<path d="M67 117h26 M162 117h26 M119 151h18"/>',
  weep: '<path d="M64 119q17-14 33 0 M159 119q17-14 33 0 M111 154q16-14 32 0"/><path d="M76 129l-7 18m104-18 7 18" stroke="#46b4fa"/>',
};
const HEART = '<path d="M128 201c-36-17-28-49 0-32 28-17 36 15 0 32z" fill="#f75893"/>';
const STAR = '<path d="M128 162l7 14 16 2-12 12 3 16-14-8-15 8 3-16-12-12 16-2z" fill="#ffc94d"/>';
const PAW = '<path d="M110 194q-6-18 8-22l3-11q8-7 11 3l2 8 6-13q8-4 9 5v11q13 1 7 14l-12 14h-23z" fill="#ffe4d5"/>';
const DRINK = '<path d="M107 174h43l-5 29h-31z" fill="#99ddfa"/><path d="M123 174l4-15h14" fill="none"/>';
const THUMB = '<path d="M103 181h10v21h-10z M114 182l13-10 5-15q12-4 10 17h14q9 0 5 10l-6 15h-41z" fill="#ffe4d5"/>';

const ART: Record<StickerEmotionKey, { face: Expression; color: string; caption: string; prop?: string }> = {
  smug: { face: "wink", color: "#b05f3d", caption: "I KNEW IT", prop: STAR },
  tsun: { face: "pout", color: "#ad4679", caption: "HMPH!", prop: PAW },
  shy: { face: "tired", color: "#9c578a", caption: "OH…", prop: HEART },
  hug: { face: "smile", color: "#a94d73", caption: "BIG HUG", prop: HEART },
  pat: { face: "smile", color: "#447e67", caption: "PAT PAT", prop: PAW },
  yay: { face: "laugh", color: "#94621a", caption: "HOORAY!", prop: STAR },
  lol: { face: "laugh", color: "#8452a2", caption: "LOL", prop: '<path d="M99 169l-19 15m76-2 20-12" stroke="#ffcc54"/>' },
  thumbs: { face: "wink", color: "#397d53", caption: "NICE!", prop: THUMB },
  ok: { face: "smile", color: "#376fa5", caption: "GOT IT", prop: '<path d="M111 180l11 13 25-28" stroke="#70d895" stroke-width="10"/>' },
  done: { face: "wink", color: "#a94d73", caption: "DONE!", prop: HEART },
  work: { face: "flat", color: "#376fa5", caption: "ON IT" },
  slack: { face: "wink", color: "#3a827b", caption: "AFK", prop: '<path d="M104 185q23-24 46 0-23 24-46 0z M150 185l17-12v24z" fill="#8bddf1"/>' },
  sleep: { face: "tired", color: "#6655a3", caption: "BEDTIME", prop: '<path d="M111 170h14l-14 14h14m10-6h11l-11 13h11" fill="none" stroke="#e9bbfa"/>' },
  night: { face: "tired", color: "#454d92", caption: "GOOD NIGHT", prop: '<path d="M131 164q-14 26 14 27a19 19 0 1 1-14-27z" fill="#ffdf74"/>' },
  shock: { face: "surprised", color: "#97546b", caption: "WHAT?!", prop: '<path d="M124 166h8l-2 21h-4z M126 194h4v4h-4z" fill="#ffbb58"/>' },
  speechless: { face: "flat", color: "#646289", caption: "…", prop: '<path d="M106 176h44v17h-18l-7 8v-8h-19z" fill="#faf4ff"/>' },
  eyeroll: { face: "flat", color: "#6e5991", caption: "REALLY?", prop: '<path d="M104 186l10-11m4 14 10-11m4 14 10-11" stroke="#e9bbfa"/>' },
  tea: { face: "smile", color: "#368060", caption: "SPILL IT", prop: DRINK },
  angry: { face: "pout", color: "#af4343", caption: "GRRR", prop: '<path d="M119 158l-9 29h14l-2 18 24-28h-16l8-19z" fill="#ffbc50"/>' },
  cry: { face: "weep", color: "#3b70ab", caption: "SOB", prop: '<path d="M128 165q-27 30 0 35 27-5 0-35z" fill="#9ae0ff"/>' },
  run: { face: "wink", color: "#687798", caption: "GOTTA GO", prop: '<path d="M102 176h34m-29 11h44m-23-18 20 18-19 11" stroke="#b9e7fc"/>' },
  think: { face: "flat", color: "#80599c", caption: "HMM", prop: '<path d="M115 174q0-14 14-14 17 0 12 14l-11 10v7m0 7v2" fill="none" stroke="#ffcb67"/>' },
  please: { face: "surprised", color: "#94619f", caption: "PRETTY PLEASE", prop: PAW },
  fight: { face: "pout", color: "#b05f3d", caption: "LET’S GO!", prop: STAR },
  hungry: { face: "surprised", color: "#a4642a", caption: "SNACK?", prop: '<path d="M105 173l43-6-4 29-37 3z" fill="#ffc260"/><path d="M106 182l38-5" stroke="#f98a71"/>' },
  water: { face: "smile", color: "#337c92", caption: "HYDRATE", prop: DRINK },
};

function drawCatgirl(emotion: StickerEmotionKey, alternate: boolean): string {
  const { face, color, caption, prop = "" } = ART[emotion];
  const hair = alternate ? "#87639f" : "#f8a4af";
  const tilt = alternate ? 7 : -4;
  const expression = alternate && (face === "smile" || face === "wink") ? EXPRESSIONS.laugh : EXPRESSIONS[face];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <g transform="rotate(${tilt} 128 126)" stroke="#fff" stroke-width="13" stroke-linejoin="round">
      <path d="M47 162Q33 125 50 86L49 32Q52 22 64 30L99 54q29-10 59-1l38-26q10-6 12 6l1 56q21 34 6 81l-34 14q-6 25-53 26-44-1-54-23z" fill="${hair}"/>
    </g>
    <g transform="rotate(${tilt} 128 126)" stroke="#34213d" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
      <path d="M47 162Q33 125 50 86L49 32Q52 22 64 30L99 54q29-10 59-1l38-26q10-6 12 6l1 56q21 34 6 81l-34 14q-6 25-53 26-44-1-54-23z" fill="${hair}"/>
      <path d="M61 49l25 16-25 15z M195 46l-27 19 27 14z" fill="#ffd2da" stroke="none"/>
      <path d="M61 106q32-8 53-25-4 16-18 24 34-6 56-25 14 18 43 24v35q-6 37-67 42-57-6-67-43z" fill="#ffe5d9"/>
      <path d="M71 139h14m87 0h14" stroke="#fa8ba6" stroke-width="8"/>
      <g fill="none" stroke-width="5">${expression}</g>
      ${prop}
    </g>
    <rect x="33" y="211" width="190" height="34" rx="17" fill="${color}" stroke="white" stroke-width="4"/>
    <text x="128" y="233" text-anchor="middle" font-family="sans-serif" font-size="15" font-weight="800" fill="white">${caption}</text>
  </svg>`;
}

const PRESET_SPECS = [
  ...LEGACY_PRESETS.map((spec, index) => ({ ...spec, emotion: LEGACY_EMOTIONS[index]! })),
  ...STICKER_EMOTION_SPECS.flatMap(({ slug, label }) => {
    const legacy = LEGACY_EMOTIONS.some((key) => key === slug);
    const versions = legacy ? (VARIANTS.has(slug) ? [true] : []) : VARIANTS.has(slug) ? [false, true] : [false];
    return versions.map((alternate) => ({
      id: `preset_v2_${slug}${alternate ? "_alt" : ""}`,
      filename: `${label}${alternate ? "_2" : ""}.png`,
      keywords: `${label}, ${slug}, ${ART[slug].caption}`,
      emotion: slug,
      svg: drawCatgirl(slug, alternate),
    }));
  }),
];

export function importPresetStickerPack(
  db: DatabaseSync,
  dataDir: string,
  options: { name?: string; description?: string } = {},
): { pack: StickerPack; stickers: StickerRecord[]; imported: number } {
  const pack = createStickerPack(db, {
    id: PRESET_STICKER_PACK_ID,
    name: options.name || "Doro & Catgirl Basics",
    description: options.description || "Built-in starter sticker pack with casual reactions and mood tags",
    builtin: true,
  });

  let imported = 0;
  for (const spec of PRESET_SPECS) {
    const existing = getSticker(db, spec.id);
    const emotion = STICKER_EMOTION_SPECS.find(({ slug }) => slug === spec.emotion)!;
    const meta = {
      v: 1, slug: spec.emotion, label: emotion.label, persona: "catgirl", source: "preset",
      phrases: spec.keywords.split(", ").slice(0, 5), tones: [emotion.group], caption: spec.filename.split(".")[0], animated: false,
    } as const;
    const presetMeta = { ...meta, tones: [...meta.tones] };
    if (existing?.meta?.slug) continue;
    if (existing && readStickerBuffer(dataDir, existing.packId, `${existing.id}.${existing.ext}`)) {
      updateSticker(db, dataDir, existing.id, { meta: presetMeta });
      continue;
    }
    const Resvg = loadResvg();
    const pngBuffer = Buffer.from(new Resvg(spec.svg).render().asPng());
    const result = createStickerFromBuffer(db, dataDir, {
      id: spec.id, packId: existing?.packId ?? pack.id, filename: spec.filename, buffer: pngBuffer,
      keywords: spec.keywords, meta: presetMeta,
    });
    if (existing && !existing.meta?.slug) updateSticker(db, dataDir, existing.id, { meta: presetMeta });
    if (!result.duplicate) imported += 1;
  }
  const stickers = listStickers(db, { packId: pack.id });
  return {
    pack: { ...pack, stickerCount: stickers.length },
    stickers,
    imported,
  };
}
