// Starts playback on the right engine and owns the running session.
// Engines: "mpv" (its own window, or drawn inside ours: `inside`) and "builtin" (the <video> player).
import { createStore, useStore, live, getApp, toast, mutate } from "./store.js";
import * as bridge from "./bridge.js";
import * as A from "./actions.js";
import { createTracker, announceMedia, mediaToast, WATCHED_AT } from "./tracker.js";
import { onExit } from "./lifecycle.js";
import { fetchMeta, fetchStreams, describeStream } from "./addons.js";
import { pickStream, chooseTracks, mpvLangs } from "./pick.js";
import { go, back, detailHref } from "./router.js";
import { loadSkip, setChapters, durationKnown, autoSkip } from "./skip.js";

const EMPTY = { engine: null, inside: false, info: null, pos: 0, dur: 0, paused: true, speed: 1, volume: 100, tracks: [], ended: false, busy: false, buffering: false };
export const playback = createStore(EMPTY);
export const usePlayback = () => useStore(playback);

let tracker = null;
let offMpv = null;
let offExit = null;
let currentSession = 0; // mpv events carry the session that sent them; anything else is stale
let playGen = 0; // bumped by every play(): a slow playNext() gives up if something else started meanwhile

/**
 * The player that isn't built in: mpv on the desktop, another app on Android. The setting keeps
 * the value "mpv" for both so saved state stays valid.
 */
export function otherPlayer() {
  const l = live.get();
  return l.mpv ? "mpv" : l.external ? "external" : null;
}

/** The other player for anything the built-in one probably can't decode (HEVC, Atmos, MKV…), when there is one. */
export function chooseEngine(stream) {
  const pref = getApp().settings.player.engine;
  const other = otherPlayer();
  if (stream.localPath && other && pref !== "builtin") return other; // a file on disk: mpv plays anything
  if (pref === "builtin") return "builtin";
  if (pref === "mpv") return other || "builtin";
  return other && !describeStream(stream).webSafe ? other : "builtin";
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
  playGen++;
  let chosen = engine || chooseEngine(info.stream);
  if (chosen === "mpv" && !live.get().mpv) chosen = otherPlayer() || "builtin"; // "other player" means an app on Android
  if (announce) announceMedia(info);
  rememberSource(info);
  if (chosen !== "external") loadSkip(info); // intro and credits times; nothing waits for them
  if (chosen === "external") {
    await playExternal(info);
    return;
  }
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
  // Android has no separate mpv window: its mpv always plays inside the app.
  const inside = !!(live.get().mpvInside && (getApp().settings.player.inside || bridge.isAndroid));
  playback.set({ ...EMPTY, engine: "mpv", inside, info, busy: true });
  if (inside && !location.hash.startsWith("#/watch")) location.hash = "#/watch";
  const resume = info.resumeAt ?? getApp().progress[A.watchedKey(info.type, info.videoId)]?.pos ?? 0;
  const prefs = getApp().settings.player;
  const mem = getApp().sources[sourceKey(info.type, info.id)] || {};
  let tracksApplied = false;
  // This session's own tracker: the global one may already belong to a newer session.
  const myTracker = createTracker(
    info,
    { seek: (t) => bridge.mpv.seek(t), pause: (p) => bridge.mpv.pause(p), speed: (r) => bridge.mpv.speed(r) },
    { onMedia: (m, who) => mediaToast(m, who, followMedia) },
  );
  const myOffExit = onExit(() => myTracker.finish("quit"));
  tracker = myTracker;
  offExit = myOffExit;
  const myOffMpv = await bridge.mpv.onEvent(async (ev) => {
    if (ev.session !== mine) return; // a replaced mpv saying goodbye
    if (ev.kind === "state") {
      if (ev.dur && !playback.get().dur) durationKnown(ev.dur);
      autoSkip(ev.pos, (t) => bridge.mpv.seek(t));
      playback.set((s) => ({ ...s, busy: false, pos: ev.pos, dur: ev.dur || s.dur, paused: ev.paused, speed: ev.speed, volume: ev.volume, buffering: !!ev.buffering }));
      myTracker.update(ev);
    } else if (ev.kind === "chapters") {
      setChapters(ev.chapters, playback.get().dur);
    } else if (ev.kind === "tracks") {
      playback.set((s) => ({ ...s, tracks: ev.tracks }));
      // The first time mpv lists the tracks, apply the viewer's language preferences.
      if (!tracksApplied && ev.tracks.some((t) => t.kind === "audio")) {
        tracksApplied = true;
        const want = chooseTracks(ev.tracks, prefs, mem);
        if (want.audio != null) quiet(bridge.mpv.track("audio", want.audio));
        if (want.sub != null) quiet(bridge.mpv.track("sub", want.sub));
      }
    } else if (ev.kind === "end") {
      if (ev.reason === "eof") {
        playback.set((s) => ({ ...s, ended: true }));
        await myTracker.finish("ended");
        // Only if nothing else started while the final scrobble was in flight.
        let next = false;
        if (currentSession === mine && getApp().settings.player.autoNext && info.type === "series") {
          next = await playNext(info).catch((e) => (toast(e.message, { kind: "error" }), false));
        }
        // mpv inside the window doesn't close by itself. A series waits on its "Next episode" card.
        if (inside && !next && currentSession === mine && (info.type !== "series" || !location.hash.startsWith("#/watch"))) await leaveInside();
      } else if (ev.reason === "error") {
        toast("mpv couldn't play that stream. Try another one.", { kind: "error" });
        if (inside && currentSession === mine) await leaveInside();
      }
    } else if (ev.kind === "closed") {
      await myTracker.finish("exit");
      if (currentSession === mine) cleanup();
    }
  });
  if (currentSession !== mine) {
    // Another play() or stop() ran while we were subscribing: this session never starts.
    myOffMpv();
    myOffExit();
    myTracker.dispose();
    return;
  }
  offMpv = myOffMpv;
  try {
    // mpv gets the languages up front so it doesn't flash the wrong track; chooseTracks above covers the rest.
    const audioLang = mem.audioLang || (prefs.audioLang !== "original" ? prefs.audioLang : "");
    await bridge.mpv.play({
      url: info.stream.localPath || info.stream.url,
      title: titleOf(info),
      start: resume,
      subtitles: [],
      session: mine,
      embed: inside,
      alang: mpvLangs(audioLang),
      slang: mpvLangs(mem.subLang || prefs.subLang),
      subMode: mem.subOff ? "off" : mem.subLang ? "always" : prefs.subMode,
    });
  } catch (e) {
    if (currentSession === mine) cleanup();
    toast(e.message, { kind: "error" });
  }
}

/** Close the in-window player: stop mpv and go back to where Play was pressed. */
export async function leaveInside() {
  await stop();
  if (location.hash.startsWith("#/watch")) back();
}

// ---- another app's player (Android) ----

let externalRun = null; // { token, info, tracker } while the viewer is in the other app
let externalToken = 0;
const NO_CONTROL = { seek() {}, pause() {}, speed() {} }; // we can't steer another app

async function playExternal(info) {
  await stop();
  const resume = info.resumeAt ?? getApp().progress[A.watchedKey(info.type, info.videoId)]?.pos ?? 0;
  const token = ++externalToken;
  const err = await bridge.external.open({ url: info.stream.localPath || info.stream.url, title: titleOf(info), start: resume, token });
  if (err) {
    toast(err, { kind: "error" });
    return;
  }
  externalRun?.tracker.dispose();
  const tracker = createTracker(info, NO_CONTROL, { onMedia: (m, who) => mediaToast(m, who, followMedia) });
  tracker.update({ pos: resume, dur: 0, paused: false }); // tells Simkl we started
  externalRun = { token, info, tracker };
}

/** The other app closed. mpv-android, VLC and MX Player say where the viewer stopped (ms); others say nothing. */
async function externalDone({ token, pos, dur, error }) {
  const run = externalRun;
  if (!run || run.token !== token) return;
  externalRun = null;
  if (error) {
    run.tracker.dispose();
    toast("That player couldn't open the stream.", { kind: "error" });
    return;
  }
  const known = pos >= 0 && dur > 0;
  if (known) run.tracker.update({ pos: pos / 1000, dur: dur / 1000, paused: true });
  await run.tracker.finish("exit");
  if (known && pos / dur >= WATCHED_AT && getApp().settings.player.autoNext && run.info.type === "series") await playNext(run.info);
}
bridge.external.onResult(externalDone);

export const titleOf = (info) => (info.season != null ? `${info.name} · S${info.season} E${info.episode}` : info.name);

const quiet = (p) => Promise.resolve(p).catch(() => {});

function cleanup() {
  if (playback.get().inside && location.hash.startsWith("#/watch")) back(); // mpv itself went away
  offMpv?.();
  offExit?.();
  offMpv = offExit = null;
  tracker?.dispose(); // a session that failed to start still holds room listeners and a timer
  tracker = null;
  playback.set(EMPTY);
}

/** Stop whatever is playing (the user pressed stop, or something new is starting). */
export async function stop() {
  if (playback.get().engine === "mpv") {
    const t = tracker;
    const mine = ++currentSession; // late events from the mpv we're closing now count as stale
    offMpv?.();
    offExit?.();
    offMpv = offExit = null;
    tracker = null;
    const quit = quiet(bridge.mpv.quit());
    if (t) await t.finish("exit");
    await quit;
    // The final scrobble can take a while; don't wipe a session that started meanwhile.
    if (currentSession === mine) playback.set(EMPTY);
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
  const gen = playGen;
  playback.set((s) => ({ ...s, busy: true }));
  try {
    const meta = await fetchMeta(addons, info.type, info.id);
    if (gen !== playGen) return false; // the viewer started something else meanwhile
    const vids = (meta?.videos || []).filter((x) => x.season > 0).sort((a, b) => a.season - b.season || a.episode - b.episode);
    const i = vids.findIndex((x) => x.id === info.videoId);
    if (i < 0) {
      // Not in the list (a special, or another addon's ids): vids[0] would restart the series.
      go(detailHref(info.type, info.id, "v=" + encodeURIComponent(info.videoId)));
      return false;
    }
    const nxt = vids[i + 1];
    if (!nxt) {
      toast("That was the last episode");
      return false;
    }
    const found = [];
    const { done } = fetchStreams(addons, info.type, nxt.id, (_, res) => Array.isArray(res) && found.push(...res));
    await done;
    if (gen !== playGen) return false;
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
