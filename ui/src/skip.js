// Skip intro, recap and credits.
//
// Where the times come from, best first:
//   - IntroDB (community database, no key): shows and movies, by IMDb id.
//   - AniSkip (community database): anime, by MyAnimeList id. Kitsu ids are mapped to MAL first.
//   - The file's own chapter marks (mpv), when they are named like "Intro" or "Ending".
// A source that has nothing, or is down, is simply skipped: playback never waits for it.
import { httpJson } from "./bridge.js";
import { createStore, useStore, getApp } from "./store.js";
import { parseVideoId, html } from "./util.js";
import { Button } from "./components.js";

const INTRODB = "https://api.introdb.app/segments";
const ANISKIP = "https://api.aniskip.com/v2/skip-times";
const KITSU = "https://kitsu.io/api/edge/anime";

/** { key: "series:tt1:1:2", online: [segment], chapters: [segment] }; segment = { kind, start, end, source } */
export const skipStore = createStore({ key: "", online: [], chapters: [] });
export const useSkipStore = () => useStore(skipStore);

export const KINDS = ["intro", "recap", "outro"];
export const label = (kind) => ({ intro: "Skip intro", recap: "Skip recap", outro: "Skip credits" })[kind] || "Skip";

const seg = (kind, start, end, source) => ({ kind, start, end, source });
const ok = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b - a >= 3;

// ---- sources -> segments (pure) ----

/** IntroDB's `/segments` reply. */
export function fromIntroDb(j) {
  const out = [];
  for (const kind of KINDS) {
    const s = j?.[kind];
    if (s && ok(s.start_sec, s.end_sec)) out.push(seg(kind, s.start_sec, s.end_sec, "introdb"));
  }
  return out;
}

/** AniSkip's reply. When it has several cuts of an episode, the one closest to this file's length wins. */
export function fromAniSkip(j, dur = 0) {
  const kindOf = { op: "intro", "mixed-op": "intro", ed: "outro", "mixed-ed": "outro", recap: "recap" };
  const best = {};
  for (const r of j?.results || []) {
    const kind = kindOf[r.skipType];
    const { startTime: a, endTime: b } = r.interval || {};
    if (!kind || !ok(a, b)) continue;
    const gap = dur && r.episodeLength ? Math.abs(r.episodeLength - dur) : 0;
    if (!best[kind] || gap < best[kind].gap) best[kind] = { gap, s: seg(kind, a, b, "aniskip") };
  }
  return KINDS.filter((k) => best[k]).map((k) => best[k].s);
}

const CHAPTER_KIND = [
  ["recap", /\b(recap|previously on)\b/i],
  ["intro", /(^|\b)(intro|opening|op|title sequence|main title|theme)(\b|$)/i],
  ["outro", /(^|\b)(outro|ending|ed|end credits|closing|credits)(\b|$)/i],
];
const LONGEST = { intro: 8 * 60, recap: 8 * 60, outro: 25 * 60 };

/** mpv's chapter list ([{title, time}]) -> segments, for chapters whose name says what they are. */
export function fromChapters(chapters, dur = 0) {
  const list = [...(chapters || [])].filter((c) => Number.isFinite(c.time)).sort((a, b) => a.time - b.time);
  const out = [];
  list.forEach((c, i) => {
    const hit = CHAPTER_KIND.find(([, re]) => re.test(String(c.title || "").trim()));
    if (!hit) return;
    const kind = hit[0];
    const end = list[i + 1]?.time ?? dur;
    // Credits are at the end and intros at the start: a chapter called "Credits" a third of the
    // way in is more likely a title card.
    if (dur && (kind === "outro" ? c.time < dur * 0.5 : c.time > dur * 0.5)) return;
    if (ok(c.time, end) && end - c.time <= LONGEST[kind]) out.push(seg(kind, c.time, end, "chapters"));
  });
  return out;
}

/** One segment per kind: the online one if there is one, else the chapter. */
export function allSegments(st) {
  const have = new Set((st.online || []).map((s) => s.kind));
  return [...(st.online || []), ...(st.chapters || []).filter((s) => !have.has(s.kind))].sort((a, b) => a.start - b.start);
}

/** The segment `pos` is inside: from just before it starts until a second before it ends. */
export function activeSegment(segments, pos) {
  if (!Number.isFinite(pos)) return null;
  return segments.find((s) => pos >= s.start - 0.5 && pos < s.end - 1) || null;
}

// ---- loading ----

const malCache = new Map();

async function malIdOf(kitsuId) {
  if (malCache.has(kitsuId)) return malCache.get(kitsuId);
  const r = await httpJson({ url: `${KITSU}/${kitsuId}/mappings?filter%5BexternalSite%5D=myanimelist/anime`, headers: { Accept: "application/vnd.api+json" }, timeout: 8000 });
  const mal = r?.data?.[0]?.attributes?.externalId || null;
  malCache.set(kitsuId, mal);
  return mal;
}

/** What the online databases know about this title. Never throws. */
export async function onlineSegments(info, dur = 0) {
  try {
    const id = String(info.id || "");
    const p = parseVideoId(info.videoId || "");
    if (/^tt\d+$/.test(id)) {
      const q = new URLSearchParams({ imdb_id: id });
      if (info.type === "movie") q.set("is_movie", "true");
      else {
        const season = Number(info.season ?? p.season);
        const episode = Number(info.episode ?? p.episode);
        if (!(season >= 0) || !(episode >= 1)) return [];
        q.set("season", String(season));
        q.set("episode", String(episode));
      }
      return fromIntroDb(await httpJson({ url: `${INTRODB}?${q}`, timeout: 8000 }));
    }
    const kitsu = id.match(/^kitsu:(\d+)$/);
    if (kitsu) {
      const episode = Number(String(info.videoId || "").split(":").pop());
      if (!(episode >= 0)) return [];
      const mal = await malIdOf(kitsu[1]);
      if (!mal) return [];
      const types = ["op", "ed", "mixed-op", "mixed-ed", "recap"].map((t) => `types=${t}`).join("&");
      return fromAniSkip(await httpJson({ url: `${ANISKIP}/${mal}/${episode}?${types}&episodeLength=0`, timeout: 8000 }), dur);
    }
  } catch {
    /* nothing known, or the database is down: no button */
  }
  return [];
}

const keyOf = (info) => `${info.type}:${info.videoId || info.id}`;
const done = new Set(); // segments already auto-skipped, so seeking back doesn't skip again

/** Start looking for this title's segments. Safe to call for every playback. */
export async function loadSkip(info) {
  const key = keyOf(info);
  if (skipStore.get().key === key) return;
  rawChapters = [];
  skipStore.set({ key, online: [], chapters: [] });
  if (getApp().settings.player.skip === "off") return;
  const online = await onlineSegments(info);
  if (skipStore.get().key === key) skipStore.set((s) => ({ ...s, online }));
}

let rawChapters = [];

/** mpv reported the file's chapters. */
export function setChapters(chapters, dur) {
  rawChapters = chapters || [];
  skipStore.set((s) => ({ ...s, chapters: fromChapters(rawChapters, dur) }));
}

/** The duration became known: the last chapter can now be measured. */
export function durationKnown(dur) {
  if (rawChapters.length) skipStore.set((s) => ({ ...s, chapters: fromChapters(rawChapters, dur) }));
}

export function clearSkip() {
  rawChapters = [];
  skipStore.set({ key: "", online: [], chapters: [] });
}

/** What to offer at `pos`, honouring the setting. */
export function currentSegment(st, pos) {
  if (getApp().settings.player.skip === "off") return null;
  return activeSegment(allSegments(st), pos);
}

/** In "Automatically" mode: jump over a segment the first time playback reaches it. */
export function autoSkip(pos, seek) {
  if (getApp().settings.player.skip !== "auto") return;
  const st = skipStore.get();
  const s = activeSegment(allSegments(st), pos);
  if (!s) return;
  const id = `${st.key}|${s.kind}`;
  if (done.has(id)) return;
  done.add(id);
  seek(s.end);
}

/** The "Skip intro" pill, over the video. `pos` in seconds; `onSkip(seconds)` seeks. */
export function SkipButton({ pos, onSkip }) {
  const st = useSkipStore();
  const s = currentSegment(st, pos);
  if (!s) return null;
  return html`<div class="skip-slot"><${Button} variant="primary" icon="forward" onClick=${() => onSkip(s.end)}>${label(s.kind)}</${Button}></div>`;
}
