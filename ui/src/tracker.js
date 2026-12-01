// Everything that follows a playing title, whichever engine shows the picture:
// resume position, "watched", Simkl scrobbling and syncing, and Watch Together.
import { live, getApp, toast } from "./store.js";
import * as A from "./actions.js";
import * as simkl from "./simkl.js";
import * as together from "./together.js";

export const WATCHED_AT = 0.92;

/** Connected, and allowed to steer the room (a host-only room rejects guests with an error toast). */
export function canSteerRoom(room = live.get().room) {
  return room?.status === "connected" && (!room.hostOnly || room.host === room.me);
}

export function progressMeta(info) {
  return {
    type: info.type, id: info.id, videoId: info.videoId, name: info.name, poster: info.poster, background: info.background,
    year: info.year, season: info.season, episode: info.episode, thumb: info.thumb,
    lastStream: { url: info.stream.url, title: info.stream.title, addonName: info.stream.addonName, bingeGroup: info.stream.bingeGroup },
  };
}

/**
 * ctl is how to steer the engine: { seek(secs), pause(bool), speed(rate) }.
 * Feed it engine state with update(); call finish() when playback ends or the user leaves.
 */
export function createTracker(info, ctl, { onMedia } = {}) {
  const meta = progressMeta(info);
  let started = false;
  let finished = false;
  let snap = { pos: 0, dur: 0 };
  let last = { paused: true, pos: null, at: 0, speed: 1 };
  let lastSave = 0;
  let suppressUntil = 0;

  const pct = () => (snap.dur ? (snap.pos / snap.dur) * 100 : 0);
  const sendRoom = (paused, pos, speed) => {
    if (canSteerRoom() && performance.now() > suppressUntil) together.sendState(!paused, pos, speed);
  };
  // Engine calls return promises (mpv over IPC) that reject when the player is gone.
  const steer = (method, v) => {
    try {
      Promise.resolve(ctl[method](v)).catch(() => {});
    } catch {
      /* the engine is gone */
    }
  };

  function update({ pos, dur, paused, speed = 1, seeking = false }) {
    if (finished) return;
    snap = { pos, dur: dur || snap.dur };
    const now = performance.now();

    // A jump the clock can't explain is a seek by the viewer.
    if (last.pos != null && !seeking) {
      const expected = last.pos + (last.paused ? 0 : ((now - last.at) / 1000) * last.speed);
      if (Math.abs(pos - expected) > 1.5) sendRoom(paused, pos, speed);
    }
    const flipped = paused !== last.paused;
    last = { paused, pos, at: now, speed };

    if (flipped) {
      if (!paused) {
        started = true;
        simkl.scrobble("start", meta, pct());
      } else if (started) {
        A.saveProgress(meta, snap.pos, snap.dur);
        simkl.scrobble("pause", meta, pct());
      }
      sendRoom(paused, pos, speed);
    }
    if (!paused && Date.now() - lastSave > 5000) {
      lastSave = Date.now();
      A.saveProgress(meta, snap.pos, snap.dur);
    }
  }

  // The room moved: follow it, and don't echo it back.
  const offState = together.onState((m) => {
    const rtt = (live.get().room?.rtt || 0) / 2;
    const target = m.pos + (m.playing ? (((m.age_ms || 0) + rtt) / 1000) * m.rate : 0);
    const now = performance.now();
    suppressUntil = now + 900;
    if (Math.abs(snap.pos - target) > 0.7) {
      steer("seek", target);
      // Our own seek must not look like the viewer's when the engine reports it (possibly after
      // suppressUntil): that would bounce the room's position straight back to it.
      if (last.pos != null) last = { ...last, pos: target, at: now };
    }
    if (m.rate !== last.speed) steer("speed", m.rate);
    steer("pause", !m.playing);
  });
  const offMedia = together.onMedia((m, who) => onMedia?.(m.media, who));
  // The host nudges everyone back together every few seconds.
  const beat = setInterval(() => {
    const r = live.get().room;
    if (r?.status === "connected" && r.host === r.me && !last.paused) together.sendState(true, snap.pos, last.speed);
  }, 5000);

  /** reason: "ended" | "exit" | "quit". Safe to call twice. */
  async function finish(reason) {
    if (finished || !started) {
      dispose();
      return;
    }
    finished = true;
    dispose();
    const p = snap.dur ? snap.pos / snap.dur : 0;
    if (p >= WATCHED_AT || reason === "ended") {
      const scrobbled = await simkl.scrobble("stop", meta, 100);
      // A scrobble that went through already put it in Simkl's history; don't queue it a second time.
      A.setWatched(info.type, info.videoId, true, { skipSync: scrobbled });
    } else {
      A.saveProgress(meta, snap.pos, snap.dur);
      await simkl.scrobble("stop", meta, p * 100);
    }
    // After finishing, after leaving, and when the app closes (push only, it has to be quick).
    await simkl.autoSync(reason === "quit" ? "push" : "full");
  }

  function dispose() {
    offState();
    offMedia();
    clearInterval(beat);
  }

  return { update, finish, dispose, meta, snapshot: () => ({ ...snap }) };
}

export function announceMedia(info) {
  if (!canSteerRoom()) return;
  together.sendMedia({ type: info.type, id: info.id, videoId: info.videoId, name: info.name, poster: info.poster, season: info.season, episode: info.episode, url: info.stream.url });
}

export function mediaToast(media, who, follow) {
  toast(`${who} switched to ${media.name}${media.season != null ? ` S${media.season} E${media.episode}` : ""}`, {
    ms: 12000,
    action: { label: media.url ? "Follow" : "Pick stream", run: () => follow(media, who) },
  });
}

export { getApp };
