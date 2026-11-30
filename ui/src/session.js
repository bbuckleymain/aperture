// Starts playback on the right engine and owns the running session.
// Engines: "mpv" (external window we remote-control) and "builtin" (the <video> player).
import { createStore, useStore, live, getApp, toast } from "./store.js";
import * as bridge from "./bridge.js";
import * as A from "./actions.js";
import { createTracker, announceMedia, mediaToast } from "./tracker.js";
import { onExit } from "./lifecycle.js";
import { fetchMeta, fetchStreams, describeStream, qualityRank } from "./addons.js";
import { go, detailHref } from "./router.js";

const EMPTY = { engine: null, info: null, pos: 0, dur: 0, paused: true, speed: 1, volume: 100, tracks: [], ended: false, busy: false };
export const playback = createStore(EMPTY);
export const usePlayback = () => useStore(playback);

let tracker = null;
let offMpv = null;
let offExit = null;

/** mpv for anything the built-in player probably can't decode (HEVC, Atmos, MKV…), if mpv is installed. */
export function chooseEngine(stream) {
  const pref = getApp().settings.player.engine;
  const mpvOk = live.get().mpv;
  if (stream.localPath && mpvOk && pref !== "builtin") return "mpv"; // a file on disk: mpv plays anything
  if (pref === "builtin") return "builtin";
  if (pref === "mpv") return mpvOk ? "mpv" : "builtin";
  return mpvOk && !describeStream(stream).webSafe ? "mpv" : "builtin";
}

export function followMedia(media, who) {
  if (media.url) play({ ...media, stream: { url: media.url, title: "Shared stream", addonName: who || "Room" } }, { announce: false });
  else go(detailHref(media.type, media.id, "v=" + encodeURIComponent(media.videoId || media.id)));
}

/** info: { type, id, videoId, name, poster, …, stream:{url,title,addonName,bingeGroup,subtitles}, resumeAt? } */
export async function play(info, { announce = true, engine } = {}) {
  const chosen = engine || chooseEngine(info.stream);
  if (announce) announceMedia(info);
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
  playback.set({ ...EMPTY, engine: "mpv", info, busy: true });
  const resume = info.resumeAt ?? getApp().progress[A.watchedKey(info.type, info.videoId)]?.pos ?? 0;
  tracker = createTracker(
    info,
    { seek: (t) => bridge.mpv.seek(t), pause: (p) => bridge.mpv.pause(p), speed: (r) => bridge.mpv.speed(r) },
    { onMedia: (m, who) => mediaToast(m, who, followMedia) },
  );
  offExit = onExit(() => finishSession("quit"));
  offMpv = await bridge.mpv.onEvent(async (ev) => {
    if (ev.kind === "state") {
      playback.set((s) => ({ ...s, busy: false, pos: ev.pos, dur: ev.dur || s.dur, paused: ev.paused, speed: ev.speed, volume: ev.volume }));
      tracker?.update(ev);
    } else if (ev.kind === "tracks") {
      playback.set((s) => ({ ...s, tracks: ev.tracks }));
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
      cleanup();
    }
  });
  try {
    await bridge.mpv.play({ url: info.stream.localPath || info.stream.url, title: titleOf(info), start: resume, subtitles: [] });
  } catch (e) {
    cleanup();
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
    const quit = bridge.mpv.quit();
    if (t) await t.finish("exit");
    await quit;
    cleanup();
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

/** Next episode: same bingeGroup if the addon offers one, else same addon, else best quality. */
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
    const group = info.stream.bingeGroup;
    const rank = (s) => {
      const d = describeStream(s);
      return (group && d.bingeGroup === group ? 1000 : 0) + (s.addonName === info.stream.addonName ? 100 : 0) + qualityRank(d.quality);
    };
    const playable = found.filter((s) => s.url).sort((a, b) => rank(b) - rank(a));
    if (!playable.length) {
      go(detailHref(info.type, info.id, "v=" + encodeURIComponent(nxt.id)));
      return false;
    }
    const s = playable[0];
    const d = describeStream(s);
    await play(
      { ...info, videoId: nxt.id, season: nxt.season, episode: nxt.episode, thumb: nxt.thumbnail || "", episodeTitle: nxt.title || "", resumeAt: 0,
        stream: { url: s.url, title: d.title, addonName: s.addonName, bingeGroup: d.bingeGroup, subtitles: s.subtitles || [] } },
      { engine: playback.get().engine || chooseEngine(s) },
    );
    return true;
  } finally {
    playback.set((s) => ({ ...s, busy: false }));
  }
}

export { createTracker };
