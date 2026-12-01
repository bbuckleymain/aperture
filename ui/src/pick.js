// Automatic stream choice. Pure functions: nothing here touches the UI or the network.
import { describeStream } from "./addons.js";

export const QUALITY_OPTIONS = [
  { value: "auto", label: "Best available" },
  { value: "2160p", label: "4K" },
  { value: "1080p", label: "1080p" },
  { value: "720p", label: "720p" },
  { value: "480p", label: "480p" },
];

const RANK = { "2160p": 5, "1440p": 4, "1080p": 3, "720p": 2, "480p": 1, "360p": 0 };
export const qualityRank = (q) => RANK[q] ?? -1;

// ---- languages: addons say "English", mpv says "eng", players say "en" ----
const LANGS = {
  eng: ["eng", "en", "english"], spa: ["spa", "es", "spanish", "latino", "castellano"], fre: ["fre", "fra", "fr", "french", "vff", "vfq"],
  ger: ["ger", "deu", "de", "german"], ita: ["ita", "it", "italian"], por: ["por", "pt", "portuguese"], dut: ["dut", "nld", "nl", "dutch"],
  pol: ["pol", "pl", "polish"], rus: ["rus", "ru", "russian"], tur: ["tur", "tr", "turkish"], ara: ["ara", "ar", "arabic"],
  jpn: ["jpn", "ja", "jp", "japanese"], kor: ["kor", "ko", "korean"], chi: ["chi", "zho", "zh", "chinese", "mandarin", "cantonese"],
  swe: ["swe", "sv", "swedish"], hin: ["hin", "hi", "hindi"],
};
const ALIAS = Object.fromEntries(Object.entries(LANGS).flatMap(([k, v]) => v.map((x) => [x, k])));

/** "English" | "en" | "eng" -> "eng". Unknown -> "". */
export const langKey = (x) => ALIAS[String(x || "").trim().toLowerCase()] || "";
export const sameLang = (a, b) => !!langKey(a) && langKey(a) === langKey(b);
/** The codes to hand to mpv for a language: "eng" -> "eng,en". */
export const mpvLangs = (x) => {
  const k = langKey(x);
  return k ? LANGS[k].filter((c) => c.length <= 3).join(",") : "";
};

const SUB_WORDS = /\b(m-?subs?|e-?subs?|multi[ ._-]?subs?|subs?|subbed|subtitles?|sdh|vostfr|vosta|vose)\b/i;
const HARD_SUBS = /\b(hc|hardcoded|hard[ ._-]?subs?|hardsubbed)\b/i;
const BAD_SOURCE = /\b(cam|hdcam|ts|hdts|telesync|tc|telecine|scr|screener|workprint)\b/i;

/** Reads the facts the picker cares about from one raw stream. */
export function analyse(s) {
  const d = describeStream(s);
  const hints = s.behaviorHints || {};
  // A ".ts" extension is an MPEG-TS container, not a telesync release.
  const filename = String(hints.filename || "").replace(/\.ts$/i, "");
  const text = [s.name, s.title, s.description, filename].filter(Boolean).join(" ");
  const langLine = (String(s.description || "").match(/languages?:\s*([^\n]+)/i) || [])[1] || "";
  const audioLangs = langLine
    .split(/[,/|]/)
    .map((x) => x.trim())
    .filter(Boolean);
  const multi = /\b(multi|dual[ ._-]?audio)\b/i.test(text) || audioLangs.some((x) => /^(multi|dual audio)$/i.test(x));
  return {
    ...d,
    audioLangs: audioLangs.map(langKey).filter(Boolean),
    multiAudio: multi,
    hardSubs: HARD_SUBS.test(text),
    // A release that says it carries subtitles (a "MSubs" or "Multi Subs" tag, "VOSTFR"…).
    subs: SUB_WORDS.test(text) && !HARD_SUBS.test(text),
    badSource: BAD_SOURCE.test(text),
  };
}

// A file far bigger than its quality needs (a 48 GB 1080p remux) is a poor default to stream.
const SIZE_CEILING = { "2160p": 60e9, "1440p": 35e9, "1080p": 22e9, "720p": 7e9, "480p": 3e9 };

function score(d, ctx) {
  const why = [];
  let n = 0;
  if (d.badSource) n -= 200;
  if (d.cached) (n += 30), why.push("cached");
  if (ctx.preferSubs !== false) {
    if (d.subs) (n += 20), why.push("embedded subtitles");
    if (d.hardSubs) (n -= 25), why.push("burned-in subtitles");
  }
  if (ctx.audioLang && ctx.audioLang !== "original") {
    if (d.audioLangs.some((l) => sameLang(l, ctx.audioLang))) (n += 15), why.push("your audio language");
    else if (d.multiAudio) (n += 8), why.push("multiple audio tracks");
  }
  if (!ctx.mpv && d.webSafe) (n += 40), why.push("plays in the built-in player");
  if (d.size) n += Math.min(10, Math.log10(d.size / 1e8) * 3); // bigger file, better bitrate, a small nudge only
  if (d.size && SIZE_CEILING[d.quality] && d.size > SIZE_CEILING[d.quality]) (n -= 25), why.push("very large file");
  return { n, why };
}

/** A release is fine for this audio language unless it names only other languages. */
function speaks(d, audioLang) {
  if (!audioLang || audioLang === "original" || !d.audioLangs.length || d.multiAudio) return true;
  return d.audioLangs.some((l) => sameLang(l, audioLang));
}

/**
 * Picks the best stream.
 * ctx: { quality: "auto"|"2160p"|…, preferSubs, audioLang, mpv, last }
 * last = what the previous episode played: { group, addon, provider, quality }.
 * Returns { stream, d, reasons, ranked } or null.
 */
export function pickStream(streams, ctx = {}) {
  const all = streams.filter((s) => s.url).map((s) => ({ s, d: analyse(s) }));
  if (!all.length) return null;
  const withScore = (list) =>
    list.map((x) => ({ ...x, ...score(x.d, ctx) })).sort((a, b) => b.n - a.n || (b.d.size || 0) - (a.d.size || 0));
  const result = (best, extra, pool) => ({ stream: best.s, d: best.d, reasons: [...extra, ...best.why], ranked: withScore(pool) });

  // The pool worth playing: no cams, and without mpv only what the built-in player decodes.
  let pool = all.filter((x) => !x.d.badSource);
  if (!pool.length) pool = all;
  if (!ctx.mpv) {
    // Without mpv, a tier the built-in player can't decode is no use.
    const playable = pool.filter((x) => x.d.webSafe);
    if (playable.length) pool = playable;
  }
  const tiers = [...new Set(pool.map((x) => qualityRank(x.d.quality)))].sort((a, b) => b - a);
  /** The tier a quality setting lands on: the best at or below it, else the lowest above. */
  const tierFor = (q) => (q === "auto" ? tiers[0] : (tiers.find((t) => t <= qualityRank(q)) ?? tiers[tiers.length - 1]));

  // 1. A series sticks with the source of the last episode, as long as that doesn't cost the
  //    viewer what they asked for: never a release in another audio language, and never below
  //    the tier their quality setting picks for this episode. (Without these, one odd pick, say
  //    an Italian 720p or the only 480p of an episode, was remembered and repeated for the series.)
  const last = ctx.last;
  let quality = ctx.quality || "auto";
  if (last) {
    const floor = quality === "auto" ? -1 : tierFor(quality);
    const fits = (x) => !x.d.badSource && qualityRank(x.d.quality) >= floor && speaks(x.d, ctx.audioLang);
    const sameGroup = last.group ? all.filter((x) => x.d.bingeGroup === last.group && fits(x)) : [];
    if (sameGroup.length) return result(withScore(sameGroup)[0], ["same source as the last episode"], all);
    const sameSource = all.filter((x) => x.d.quality === last.quality && (!last.addon || x.s.addonName === last.addon) && (!last.provider || x.d.provider === last.provider) && fits(x));
    if (sameSource.length) return result(withScore(sameSource)[0], ["same provider and quality as the last episode"], all);
    if (quality === "auto" && last.quality) quality = last.quality;
  }

  // 2. Choose the quality tier.
  const tier = tierFor(quality);
  const inTier = pool.filter((x) => qualityRank(x.d.quality) === tier);
  const ranked = withScore(inTier);
  const best = ranked[0];
  const reasons = [];
  if (quality !== "auto" && best.d.quality && best.d.quality !== quality) reasons.push(`no ${quality} stream, used ${best.d.quality}`);
  return { stream: best.s, d: best.d, reasons: [...reasons, ...best.why], ranked: withScore(pool) };
}

/** What to remember about a title's source so the next episode can reuse it. */
export const sourceOf = (stream) => {
  const d = describeStream(stream);
  return { group: d.bingeGroup, addon: stream.addonName, provider: d.provider, quality: d.quality };
};

/**
 * Chooses audio and subtitle tracks from what mpv reports.
 * prefs: { audioLang, subLang, subMode: "foreign"|"always"|"off" }; mem: what this title remembers.
 * Returns { audio: id|null, sub: id|0|null } where null means "leave it alone".
 */
export function chooseTracks(tracks, prefs, mem = {}) {
  const audios = tracks.filter((t) => t.kind === "audio");
  const subs = tracks.filter((t) => t.kind === "sub");
  const plain = (t) => !/commentary|descriptive|audio description/i.test(t.title || "");
  const out = { audio: null, sub: null };

  const audioLang = mem.audioLang || (prefs.audioLang !== "original" ? prefs.audioLang : "");
  let playing = audios.find((t) => t.selected) || audios[0];
  if (audioLang) {
    const pick = audios.find((t) => sameLang(t.lang, audioLang) && plain(t));
    if (pick) {
      playing = pick;
      if (!pick.selected) out.audio = pick.id;
    }
  }

  const subLang = mem.subLang || prefs.subLang;
  const forcedOnly = (t) => /forced/i.test(t.title || "");
  const sdh = (t) => /sdh|hearing|cc/i.test(t.title || "");
  const matching = subs.filter((t) => sameLang(t.lang, subLang));
  // A full subtitle track beats a forced-only or SDH one.
  const bestSub = matching.find((t) => !forcedOnly(t) && !sdh(t)) || matching.find((t) => !forcedOnly(t)) || matching[0];
  const current = subs.find((t) => t.selected);
  const setSub = (t) => (t ? (t.selected ? null : t.id) : null);

  if (mem.subOff) out.sub = current ? 0 : null;
  else if (mem.subLang) out.sub = setSub(bestSub);
  else if (prefs.subMode === "off") out.sub = current ? 0 : null;
  else if (prefs.subMode === "always") out.sub = setSub(bestSub);
  else {
    // "foreign": subtitles only when the audio isn't in the subtitle language.
    const audioIsMine = playing && (sameLang(playing.lang, subLang) || sameLang(playing.lang, prefs.audioLang));
    out.sub = audioIsMine ? (current ? 0 : null) : setSub(bestSub);
  }
  return out;
}
