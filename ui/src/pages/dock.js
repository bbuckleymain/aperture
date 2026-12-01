// The Now Playing dock: Aperture as a remote control for the mpv window.
import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, clock } from "../util.js";
import { useLive } from "../store.js";
import { IconButton } from "../components.js";
import { usePlayback, controls, stop, playNext, titleOf, rememberTrack } from "../session.js";
import { go } from "../router.js";
import { useSkipStore, currentSegment, label as skipLabel } from "../skip.js";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

/** A menu above its trigger. Closes on Escape or a press outside its anchor (a press on the trigger toggles it). */
function DockMenu({ narrow, onClose, children }) {
  const ref = useRef();
  useEffect(() => {
    const anchor = ref.current?.parentElement;
    const down = (e) => anchor && !anchor.contains(e.target) && onClose();
    const key = (e) => {
      if (e.key !== "Escape") return;
      onClose();
      anchor?.querySelector("button")?.focus();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    (ref.current?.querySelector('[aria-checked="true"]') || ref.current?.querySelector("button"))?.focus();
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, []);
  return html`<div class=${"dock-menu" + (narrow ? " narrow" : "")} ref=${ref} role="menu">${children}</div>`;
}

function TrackMenu({ kind, tracks, onPick, onClose }) {
  const list = tracks.filter((t) => t.kind === kind);
  const label = (t) => [t.lang?.toUpperCase(), t.title, t.codec].filter(Boolean).join(" · ") || `Track ${t.id}`;
  const none = !list.some((t) => t.selected);
  return html`<${DockMenu} onClose=${onClose}>
    ${kind === "sub" ? html`<button role="menuitemradio" aria-checked=${none} onClick=${() => onPick(0)}>Off</button>` : null}
    ${list.length === 0 ? html`<div class="dock-menu-note">No ${kind === "sub" ? "subtitles" : "audio tracks"} in this file</div>` : null}
    ${list.map((t) => html`<button role="menuitemradio" aria-checked=${t.selected} key=${t.id} onClick=${() => onPick(t.id)}>${label(t)}</button>`)}
  </${DockMenu}>`;
}

export function Dock() {
  const pb = usePlayback();
  const { room } = useLive();
  const [menu, setMenu] = useState(null);
  const [scrub, setScrub] = useState(null);
  const bar = useRef();
  const skipState = useSkipStore();
  if (pb.engine !== "mpv" || !pb.info) return null;
  const skipSeg = pb.inside ? null : currentSegment(skipState, pb.pos); // inside the window, the player has its own
  const { info } = pb;
  const pos = scrub ?? pb.pos;
  const pct = pb.dur ? Math.min(100, (pos / pb.dur) * 100) : 0;

  const frac = (e) => {
    const r = bar.current.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  const down = (e) => {
    if (!pb.dur) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrub(frac(e) * pb.dur);
  };
  const move = (e) => scrub != null && setScrub(frac(e) * pb.dur);
  const up = (e) => {
    if (scrub != null) controls.seek(scrub);
    setScrub(null);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };
  const key = (e) => {
    if (e.key === "ArrowLeft") (e.preventDefault(), controls.skip(-10));
    if (e.key === "ArrowRight") (e.preventDefault(), controls.skip(10));
  };

  return html`<div class="dock" role="region" aria-label="Now playing">
    <div class="dock-art">${info.poster ? html`<img src=${info.poster} alt="" />` : null}</div>
    <div class="dock-meta">
      <div class="dock-title" title=${titleOf(info)}>${info.name}</div>
      <div class="dock-sub">${pb.busy && !pb.dur ? "Starting mpv…" : info.season != null ? `S${info.season} E${info.episode}${info.episodeTitle ? " · " + info.episodeTitle : ""}` : pb.paused ? "Paused" + (pb.inside ? "" : " in mpv") : pb.inside ? "Playing" : "Playing in mpv"}</div>
    </div>
    <div class="dock-center">
      <div class="dock-buttons">
        <${IconButton} icon="rewind" label="Back 10 seconds" onClick=${() => controls.skip(-10)} />
        <button class="play-btn" aria-label=${pb.paused ? "Play" : "Pause"} onClick=${controls.toggle}><${Icon} name=${pb.paused ? "play" : "pause"} size=${18} /></button>
        <${IconButton} icon="forward" label="Forward 10 seconds" onClick=${() => controls.skip(10)} />
        ${info.type === "series" ? html`<${IconButton} icon="next" label="Next episode" disabled=${pb.busy} onClick=${() => playNext(info)} />` : null}
        ${skipSeg ? html`<button class="dock-skip" onClick=${() => controls.seek(skipSeg.end)}>${skipLabel(skipSeg.kind)}</button>` : null}
      </div>
      <div class="dock-scrub">
        <span class="time">${clock(pos)}</span>
        <div class="scrub" ref=${bar} role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax=${Math.round(pb.dur)} aria-valuenow=${Math.round(pos)} aria-valuetext=${clock(pos) + " of " + clock(pb.dur)}
          onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onKeyDown=${key}>
          <div class="scrub-track"><div class="scrub-fill" style=${{ width: pct + "%" }}></div></div>
        </div>
        <span class="time">${clock(pb.dur)}</span>
      </div>
    </div>
    <div class="dock-end">
      ${room?.status === "connected" ? html`<span class="live-chip" title=${"Room " + room.code}><${Icon} name="users" size=${14} /> ${room.peers.length}</span>` : null}
      <div class="menu-anchor">
        <${IconButton} icon="volume" label="Audio track" aria-haspopup="menu" onClick=${() => setMenu(menu === "audio" ? null : "audio")} />
        ${menu === "audio" ? html`<${TrackMenu} kind="audio" tracks=${pb.tracks} onPick=${(id) => (controls.track("audio", id), rememberTrack("audio", id), setMenu(null))} onClose=${() => setMenu(null)} />` : null}
      </div>
      <div class="menu-anchor">
        <${IconButton} icon="captions" label="Subtitles" aria-haspopup="menu" class=${pb.tracks.some((t) => t.kind === "sub" && t.selected) ? "on" : ""} onClick=${() => setMenu(menu === "sub" ? null : "sub")} />
        ${menu === "sub" ? html`<${TrackMenu} kind="sub" tracks=${pb.tracks} onPick=${(id) => (controls.track("sub", id), rememberTrack("sub", id), setMenu(null))} onClose=${() => setMenu(null)} />` : null}
      </div>
      <div class="menu-anchor">
        <${IconButton} icon="gauge" label="Speed" aria-haspopup="menu" onClick=${() => setMenu(menu === "speed" ? null : "speed")} />
        ${menu === "speed" ? html`<${DockMenu} narrow onClose=${() => setMenu(null)}>${SPEEDS.map((s) => html`<button role="menuitemradio" aria-checked=${pb.speed === s} key=${s} onClick=${() => (controls.speed(s), setMenu(null))}>${s}×</button>`)}</${DockMenu}>` : null}
      </div>
      ${pb.inside ? html`<${IconButton} icon="maximize" label="Show the video" onClick=${() => go("#/watch")} />` : null}
      <${IconButton} icon="stop" label=${pb.inside ? "Stop" : "Stop and close mpv"} onClick=${stop} />
    </div>
  </div>`;
}
