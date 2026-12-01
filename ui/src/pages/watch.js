// mpv inside the window. The picture is drawn by the desktop shell underneath this page,
// which stays transparent: everything here is the controls, laid out like the built-in player.
import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, clock } from "../util.js";
import { useLive } from "../store.js";
import { IconButton, Button } from "../components.js";
import * as bridge from "../bridge.js";
import { useAndroidPlayerScreen } from "../screen.js";
import { usePlayback, playback, controls, playNext, titleOf, rememberTrack, leaveInside } from "../session.js";
import { ChatPanel } from "./player.js";
import { SkipButton } from "../skip.js";
import { go } from "../router.js";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const trackLabel = (t) => [t.lang?.toUpperCase(), t.title, t.codec].filter(Boolean).join(" · ") || `Track ${t.id}`;

export function Watch() {
  const pb = usePlayback();
  const { room } = useLive();
  const { info } = pb;
  const barRef = useRef();
  const idle = useRef();
  const [show, setShow] = useState(true);
  const [menu, setMenu] = useState(null);
  const [scrub, setScrub] = useState(null);
  const [hover, setHover] = useState(null);
  const [fs, setFs] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [nextBusy, setNextBusy] = useState(false);
  const [flash, setFlash] = useState(null); // double-tap seek feedback: { side, secs, n }
  const ptype = useRef("mouse"); // "touch" while the last input was a finger
  const shownAtDown = useRef(true);
  const lastTap = useRef({ t: 0, side: 0, timer: 0, secs: 0 });
  const flashTimer = useRef(0);

  // Nothing playing inside the window (opened by hand, or mpv went away): leave. Not at once, though:
  // between two episodes there is a moment with no session at all.
  useEffect(() => {
    if (pb.engine === "mpv" && pb.inside) return;
    const t = setTimeout(() => {
      const now = playback.get();
      if (!(now.engine === "mpv" && now.inside) && location.hash.startsWith("#/watch")) go("#/home");
    }, 2000);
    return () => clearTimeout(t);
  }, [pb.engine, pb.inside]);

  // The page goes clear so the video drawn underneath shows through.
  useEffect(() => {
    document.documentElement.classList.add("video-inside");
    return () => document.documentElement.classList.remove("video-inside");
  }, []);

  // Same as the built-in player: on a phone the picture owns the screen, and mpv keeps playing
  // while the screen stays on (the display would otherwise dim and sleep mid-episode).
  useAndroidPlayerScreen(() => setFs(true));

  const wake = () => {
    setShow(true);
    clearTimeout(idle.current);
    idle.current = setTimeout(() => setShow(false), 2800);
  };
  useEffect(() => {
    if (pb.paused || pb.ended) {
      clearTimeout(idle.current);
      setShow(true);
    } else wake();
    return () => clearTimeout(idle.current);
  }, [pb.paused, pb.ended]);

  const toggleFs = async () => {
    await bridge.sys.fullscreen(!fs).catch(() => {});
    setFs(!fs);
  };

  // Touch: a tap shows or hides the controls, so it never pauses by accident. Double-tap in the
  // middle pauses, double-tap on a side seeks 10 seconds. (A mouse keeps click-to-pause.)
  const shownRef = useRef(true);
  shownRef.current = show;
  const onStageClick = (e) => {
    if (e.target !== e.currentTarget) return;
    if (ptype.current !== "touch") return controls.toggle();
    const L = lastTap.current;
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
    const now = Date.now();
    if (now - L.t < 320 && L.side === side) {
      clearTimeout(L.timer);
      L.t = 0;
      if (side === 0) return (controls.toggle(), setShow(true));
      L.secs = flash && flash.side === side ? L.secs + 10 : 10;
      controls.skip(side * 10);
      setFlash({ side, secs: L.secs, n: now });
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => ((L.secs = 0), setFlash(null)), 700);
      return;
    }
    L.t = now;
    L.side = side;
    const wasShown = shownAtDown.current;
    clearTimeout(L.timer);
    L.timer = setTimeout(() => (wasShown && !playback.get().paused ? setShow(false) : wake()), 320);
  };
  const exit = () => (fs && !bridge.isAndroid ? toggleFs() : leaveInside());
  const next = async () => {
    if (nextBusy || !info) return;
    setNextBusy(true);
    try {
      await playNext(info);
    } finally {
      setNextBusy(false);
    }
  };
  const volume = (v) => controls.volume(Math.max(0, Math.min(130, v)));

  useEffect(() => {
    const onKey = (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (["input", "textarea", "select"].includes(tag) || menu) return;
      const k = e.key;
      const used = () => (e.preventDefault(), wake());
      if (k === " " || k === "k") (used(), controls.toggle());
      else if (k === "ArrowLeft" || k === "j") (used(), controls.skip(e.shiftKey ? -30 : -10));
      else if (k === "ArrowRight" || k === "l") (used(), controls.skip(e.shiftKey ? 30 : 10));
      else if (k === "ArrowUp") (used(), volume(pb.volume + 5));
      else if (k === "ArrowDown") (used(), volume(pb.volume - 5));
      else if (k === "m") (used(), volume(pb.volume > 0 ? 0 : 100));
      else if (k === "f") (used(), toggleFs());
      else if (k === "n" && info?.type === "series") (used(), next());
      else if (k === "Escape") (used(), exit());
      // A remote's OK button: on a control it presses it; on the picture it plays and pauses.
      else if (k === "Enter" && !e.target.closest?.("button, a, input, select, textarea, [role='button']")) (used(), controls.toggle());
      else if (k === "[") (used(), controls.speed(Math.max(0.5, pb.speed - 0.25)));
      else if (k === "]") (used(), controls.speed(Math.min(2, pb.speed + 0.25)));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The TV remote's play/pause key never reaches the page: MainActivity turns it into this event.
  useEffect(() => {
    const onMedia = (e) => (e.detail === "toggle" ? controls.toggle() : controls.pause(e.detail === "pause"));
    window.addEventListener("aperture:media", onMedia);
    return () => window.removeEventListener("aperture:media", onMedia);
  }, []);

  // An open menu closes on Escape or a press outside the menus and their buttons.
  useEffect(() => {
    if (!menu) return;
    const down = (e) => !e.target.closest?.(".menu-anchor") && setMenu(null);
    const key = (e) => e.key === "Escape" && (e.stopPropagation(), setMenu(null));
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [menu]);

  const seenChat = useRef(room?.chat?.length || 0);
  useEffect(() => {
    const n = room?.chat?.length || 0;
    if (!chatOpen && n > seenChat.current) setUnread((u) => u + n - seenChat.current);
    seenChat.current = n;
  }, [room?.chat?.length]);
  useEffect(() => {
    if (chatOpen) setUnread(0);
  }, [chatOpen]);

  // Between two videos: a black screen with a spinner, not whatever is behind the window.
  if (pb.engine !== "mpv" || !info) return html`<div class="player inside starting"><div class="stage"><div class="p-spinner" role="status" aria-label="Loading"></div></div></div>`;

  const dur = pb.dur || 0;
  const pos = scrub ?? pb.pos;
  const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
  const frac = (e) => {
    const r = barRef.current.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  const onBarDown = (e) => {
    if (!dur) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrub(frac(e) * dur);
  };
  const onBarMove = (e) => {
    if (!dur) return;
    const f = frac(e);
    setHover({ f, x: f * 100 });
    if (scrub != null) setScrub(f * dur);
  };
  const onBarUp = (e) => {
    if (scrub != null) controls.seek(scrub);
    setScrub(null);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };
  const onBarKey = (e) => {
    if (e.key === "ArrowLeft") (e.preventDefault(), e.stopPropagation(), controls.skip(-10));
    if (e.key === "ArrowRight") (e.preventDefault(), e.stopPropagation(), controls.skip(10));
  };

  const connected = room?.status === "connected";
  const starting = pb.busy && !dur;
  const subsOn = pb.tracks.some((t) => t.kind === "sub" && t.selected);
  const pickTrack = (kind, id) => (controls.track(kind, id), rememberTrack(kind, id), setMenu(null));
  const trackMenu = (kind) => {
    const list = pb.tracks.filter((t) => t.kind === kind);
    return html`<div class="p-menu" role="menu">
      ${kind === "sub" ? html`<button role="menuitemradio" aria-checked=${!subsOn} onClick=${() => pickTrack("sub", 0)}>Off</button>` : null}
      ${list.length === 0 ? html`<div class="p-menu-note">No ${kind === "sub" ? "subtitles" : "other audio tracks"} in this file</div>` : null}
      ${list.map((t) => html`<button role="menuitemradio" aria-checked=${t.selected} key=${t.id} onClick=${() => pickTrack(kind, t.id)}>${trackLabel(t)}</button>`)}
    </div>`;
  };

  return html`<div class=${"player inside" + (show || menu ? "" : " idle") + (chatOpen ? " with-chat" : "") + (starting ? " starting" : "")} onMouseMove=${() => ptype.current !== "touch" && wake()}>
    <div class="stage" onPointerDown=${(e) => ((ptype.current = e.pointerType), (shownAtDown.current = shownRef.current))} onClick=${onStageClick} onDblClick=${(e) => e.target === e.currentTarget && ptype.current !== "touch" && toggleFs()}>
      ${flash ? html`<div class=${"p-flash " + (flash.side < 0 ? "left" : "right")} key=${flash.n} aria-hidden="true"><${Icon} name=${flash.side < 0 ? "rewind" : "forward"} size=${28} /><span>${flash.secs} seconds</span></div>` : null}
      <${SkipButton} pos=${pb.pos} onSkip=${(t) => controls.seek(t)} />
      <div class="p-top">
        <${IconButton} icon="back" label="Back" onClick=${exit} />
        <div class="p-title"><b>${info.name}</b>${info.season != null ? html`<span>S${info.season} E${info.episode}${info.episodeTitle ? " · " + info.episodeTitle : ""}</span>` : null}</div>
        ${connected ? html`<span class="live-chip"><${Icon} name="users" size=${14} /> ${room.peers.length}</span>` : null}
      </div>

      ${starting || (pb.busy && !pb.ended) ? html`<div class="p-spinner" role="status" aria-label="Loading"></div>` : pb.buffering && !pb.ended ? html`<div class="p-spinner" role="status" aria-label="Buffering"></div>` : null}
      ${pb.ended && info.type === "series" && !pb.busy
        ? html`<div class="p-next"><p>Finished ${titleOf(info)}</p><div class="row"><${Button} variant="primary" icon="next" disabled=${nextBusy} onClick=${next}>${nextBusy ? "Finding next…" : "Next episode"}</${Button}><${Button} onClick=${leaveInside}>Back</${Button}></div></div>`
        : null}

      <div class="p-bottom">
        <div class="seek" ref=${barRef} role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax=${Math.round(dur)} aria-valuenow=${Math.round(pos)} aria-valuetext=${clock(pos) + " of " + clock(dur)}
          onPointerDown=${onBarDown} onPointerMove=${onBarMove} onPointerUp=${onBarUp} onPointerLeave=${() => setHover(null)} onKeyDown=${onBarKey}>
          <div class="seek-track"><div class="seek-played" style=${{ width: pct + "%" }}></div></div>
          <div class="seek-thumb" style=${{ left: pct + "%" }}></div>
          ${hover ? html`<div class="seek-tip" style=${{ left: hover.x + "%" }}>${clock(hover.f * dur)}</div>` : null}
        </div>
        <div class="p-row">
          <${IconButton} icon=${pb.paused ? "play" : "pause"} label=${pb.paused ? "Play" : "Pause"} size=${22} onClick=${controls.toggle} />
          <${IconButton} icon="rewind" class="p-skip" label="Back 10 seconds" onClick=${() => controls.skip(-10)} />
          <${IconButton} icon="forward" class="p-skip" label="Forward 10 seconds" onClick=${() => controls.skip(10)} />
          <div class="vol">
            <${IconButton} icon=${pb.volume === 0 ? "volumeX" : "volume"} label=${pb.volume === 0 ? "Unmute" : "Mute"} onClick=${() => volume(pb.volume > 0 ? 0 : 100)} />
            <input type="range" min="0" max="100" step="2" value=${Math.min(100, pb.volume)} aria-label="Volume" onInput=${(e) => volume(+e.target.value)} />
          </div>
          <span class="p-time">${clock(pos)} <span class="muted">/ ${clock(dur)}</span></span>
          <span class="grow"></span>
          ${info.type === "series" ? html`<${IconButton} icon="next" label="Next episode (N)" disabled=${nextBusy} onClick=${next} />` : null}
          <div class="menu-anchor">
            <${IconButton} icon="volume" label="Audio track" aria-haspopup="menu" onClick=${() => setMenu(menu === "audio" ? null : "audio")} />
            ${menu === "audio" ? trackMenu("audio") : null}
          </div>
          <div class="menu-anchor">
            <${IconButton} icon="captions" label="Subtitles" class=${subsOn ? "on" : ""} aria-haspopup="menu" onClick=${() => setMenu(menu === "sub" ? null : "sub")} />
            ${menu === "sub" ? trackMenu("sub") : null}
          </div>
          <div class="menu-anchor">
            <${IconButton} icon="gauge" label="Speed" aria-haspopup="menu" onClick=${() => setMenu(menu === "speed" ? null : "speed")} />
            ${menu === "speed" ? html`<div class="p-menu narrow" role="menu">${SPEEDS.map((s) => html`<button role="menuitemradio" aria-checked=${pb.speed === s} key=${s} onClick=${() => (controls.speed(s), setMenu(null))}>${s}×</button>`)}</div>` : null}
          </div>
          ${connected ? html`<span class="badge-wrap"><${IconButton} icon="message" label="Room chat" class=${chatOpen ? "on" : ""} onClick=${() => setChatOpen(!chatOpen)} />${unread && !chatOpen ? html`<i class="dot"></i>` : null}</span>` : null}
          <${IconButton} icon=${fs ? "minimize" : "maximize"} label=${fs ? "Exit full screen (F)" : "Full screen (F)"} onClick=${toggleFs} />
        </div>
      </div>
    </div>
    ${chatOpen && connected ? html`<${ChatPanel} room=${room} onClose=${() => setChatOpen(false)} />` : null}
  </div>`;
}
