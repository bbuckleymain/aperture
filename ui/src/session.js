// Starts playback on the right engine and owns the running session.
// Engines: "mpv" (external window we remote-control) and "builtin" (the <video> player).
import { createStore, useStore, live, getApp, toast, mutate } from "./store.js";
import * as bridge from "./bridge.js";
import * as A from "./actions.js";
import { createTracker, announceMedia, mediaToast } from "./tracker.js";
import { onExit } from "./lifecycle.js";
import { fetchMeta, fetchStreams, describeStream } from "./addons.js";
import { pickStream, chooseTracks, mpvLangs } from "./pick.js";
import { go, detailHref } from "./router.js";

const EMPTY = { engine: null, info: null, pos: 0, dur: 0, paused: true, speed: 1, volume: 100, tracks: [], ended: false, busy: false };
export const playback = createStore(EMPTY);
export const usePlayback = () => useStore(playback);

let tracker = null;
let offMpv = null;
let offExit = null;
let currentSession = 0; // mpv events carry the session that sent them; anything else is stale

/** mpv for anything the built-in player probably can't decode (HEVC, Atmos, MKV…), if mpv is installed. */
export function chooseEngine(stream) {
  const pref = getApp().settings.player.engine;
  const mpvOk = live.get().mpv;
  if (stream.localPath && mpvOk && pref !== "builtin") return "mpv"; // a file on disk: mpv plays anything
  if (pref === "builtin") return "builtin";
  if (pref === "mpv") return mpvOk ? "mpv" : "builtin";
  return mpvOk && !describeStream(stream).webSafe ? "mpv" : "builtin";
}

// ---- automatic stream choice ----

const sourceKey = (type, id) => `${type}:${id}`;

/** Everything the picker needs: the user's settings, and what this series played last time. */
export function pickContext(type, id) {
  const p = getApp().settings.player;
  const mem = getApp().sources[sourceKey(type, id)];
  const reuse = p.reuseSource && type !== "movie" && mem?.quality;
  return {
    quality: p.quality,
    preferSubs: p.preferSubs,
    audioLang: p.audioLang,
    mpv: live.get().mpv,
    last: reuse ? { group: mem.group, addon: mem.addon, provider: mem.provider, quality: mem.quality } : null,
  };
}

export const pick = (type, id, streams) => pickStream(streams, pickContext(type, id));

/** Written when a series episode starts, read when the next one needs a source. */
function rememberSource(info) {
  if (info.type === "movie" || !info.stream.quality) return;
  mutate((s) => {
    const m = (s.sources[sourceKey(info.type, info.id)] ||= {});
    Object.assign(m, { group: info.stream.bingeGroup || "", addon: info.stream.addonName, provider: info.stream.provider || "", quality: info.stream.quality });
  });
}

/** The viewer picked a track by hand: this series keeps that choice for its next episodes. */
export function rememberTrack(kind, id) {
  const { info, tracks } = playback.get();
  if (!info || info.type === "movie") return;
  const t = tracks.find((x) => x.kind === kind && x.id === id);
  mutate((s) => {
    const m = (s.sources[sourceKey(info.type, info.id)] ||= {});
    if (kind === "audio") {
      if (t?.lang) m.audioLang = t.lang;
    } else if (id <= 0) {
      m.subOff = true;
      delete m.subLang;
    } else if (t?.lang) {
      m.subLang = t.lang;
      m.subOff = false;
    }
  });
}

export function followMedia(media, who) {
  if (media.url) play({ ...media, stream: { url: media.url, title: "Shared stream", addonName: who || "Room" } }, { announce: false });
  else go(detailHref(media.type, media.id, "v=" + encodeURIComponent(media.videoId || media.id)));
}

/** info: { type, id, videoId, name, poster, …, stream:{url,title,addonName,bingeGroup,subtitles}, resumeAt? } */
export async function play(info, { announce = true, engine } = {}) {
  const chosen = engine || chooseEngine(info.stream);
  if (announce) announceMedia(info);
  rememberSource(info);
  if (chosen === "builtin") {
    await stop();
    live.set((s) => ({ ...s, playing: info }));
    location.hash = "#/play";
    return;
  }
  await startMpv(info);
}

async function startMpv(info) {
  await stop();
  const mine = ++currentSession;
  playback.set({ ...EMPTY, engine: "mpv", info, busy: true });
  const resume = info.resumeAt ?? getApp().progress[A.watchedKey(info.type, info.videoId)]?.pos ?? 0;
  const prefs = getApp().settings.player;
  const mem = getApp().sources[sourceKey(info.type, info.id)] || {};
  let tracksApplied = false;
  tracker = createTracker(
    info,
    { seek: (t) => bridge.mpv.seek(t), pause: (p) => bridge.mpv.pause(p), speed: (r) => bridge.mpv.speed(r) },
    { onMedia: (m, who) => mediaToast(m, who, followMedia) },
  );
  offExit = onExit(() => finishSession("quit"));
  offMpv = await bridge.mpv.onEvent(async (ev) => {
    if (ev.session !== mine) return; // a replaced mpv saying goodbye
    if (ev.kind === "state") {
      playback.set((s) => ({ ...s, busy: false, pos: ev.pos, dur: ev.dur || s.dur, paused: ev.paused, speed: ev.speed, volume: ev.volume }));
      tracker?.update(ev);
    } else if (ev.kind === "tracks") {
      playback.set((s) => ({ ...s, tracks: ev.tracks }));
      // The first time mpv lists the tracks, apply the viewer's language preferences.
      if (!tracksApplied && ev.tracks.some((t) => t.kind === "audio")) {
        tracksApplied = true;
        const want = chooseTracks(ev.tracks, prefs, mem);
        if (want.audio != null) bridge.mpv.track("audio", want.audio);
        if (want.sub != null) bridge.mpv.track("sub", want.sub);
      }
    } else if (ev.kind === "end") {
      if (ev.reason === "eof") {
        playback.set((s) => ({ ...s, ended: true }));
        await finishSession("ended");
        if (getApp().settings.player.autoNext && info.type === "series") await playNext(info);
      } else if (ev.reason === "error") {
        toast("mpv couldn't play that stream. Try another one.", { kind: "error" });
      }
    } else if (ev.kind === "closed") {
      await finishSession("exit");
      if (currentSession === mine) cleanup();
    }
  });
  try {
    // mpv gets the languages up front so it doesn't flash the wrong track; chooseTracks above covers the rest.
    const audioLang = mem.audioLang || (prefs.audioLang !== "original" ? prefs.audioLang : "");
    await bridge.mpv.play({
      url: info.stream.localPath || info.stream.url,
      title: titleOf(info),
      start: resume,
      subtitles: [],
      session: mine,
      alang: mpvLangs(audioLang),
      slang: mpvLangs(mem.subLang || prefs.subLang),
      subMode: mem.subOff ? "off" : mem.subLang ? "always" : prefs.subMode,
    });
  } catch (e) {
    if (currentSession === mine) cleanup();
    toast(e.message, { kind: "error" });
  }
}

export const titleOf = (info) => (info.season != null ? `${info.name} · S${info.season} E${info.episode}` : info.name);

async function finishSession(reason) {
  const t = tracker;
  if (t) await t.finish(reason);
}

function cleanup() {
  offMpv?.();
  offExit?.();
  offMpv = offExit = null;
  tracker = null;
  playback.set(EMPTY);
}

/** Stop whatever is playing (the user pressed stop, or something new is starting). */
export async function stop() {
  if (playback.get().engine === "mpv") {
    const t = tracker;
    currentSession++; // late events from the mpv we're closing now count as stale
    offMpv?.();
    offExit?.();
    offMpv = offExit = null;
    const quit = bridge.mpv.quit();
    if (t) await t.finish("exit");
    await quit;
    tracker = null;
    playback.set(EMPTY);
  }
}

export const controls = {
  pause: (p) => bridge.mpv.pause(p),
  toggle: () => bridge.mpv.pause(!playback.get().paused),
  seek: (t) => bridge.mpv.seek(t),
  skip: (d) => bridge.mpv.seek(Math.max(0, playback.get().pos + d)),
  speed: (r) => bridge.mpv.speed(r),
  volume: (v) => bridge.mpv.volume(v),
  track: (kind, id) => bridge.mpv.track(kind, id),
};

/** Next episode: the picker reuses this episode's source (release group, then provider and quality). */
export async function playNext(info) {
  const addons = getApp().addons;
  playback.set((s) => ({ ...s, busy: true }));
  try {
    const meta = await fetchMeta(addons, info.type, info.id);
    const vids = (meta?.videos || []).filter((x) => x.season > 0).sort((a, b) => a.season - b.season || a.episode - b.episode);
    const i = vids.findIndex((x) => x.id === info.videoId);
    const nxt = vids[i + 1];
    if (!nxt) {
      toast("That was the last episode");
      return false;
    }
    const found = [];
    const { done } = fetchStreams(addons, info.type, nxt.id, (_, res) => Array.isArray(res) && found.push(...res));
    await done;
    const choice = pick(info.type, info.id, found);
    if (!choice) {
      go(detailHref(info.type, info.id, "v=" + encodeURIComponent(nxt.id)));
      return false;
    }
    const d = choice.d;
    await play(
      { ...info, videoId: nxt.id, season: nxt.season, episode: nxt.episode, thumb: nxt.thumbnail || "", episodeTitle: nxt.title || "", resumeAt: 0,
        stream: { url: choice.stream.url, title: d.title, addonName: choice.stream.addonName, bingeGroup: d.bingeGroup, provider: d.provider, quality: d.quality, subtitles: choice.stream.subtitles || [] } },
      { engine: playback.get().engine || chooseEngine(choice.stream) },
    );
    return true;
  } finally {
    playback.set((s) => ({ ...s, busy: false }));
  }
}

export { createTracker };
