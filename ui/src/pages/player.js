// Built-in player: the <video> engine, used for streams WebKit can decode and as the fallback.
import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, clock } from "../util.js";
import { useLive, getApp, toast } from "../store.js";
import { IconButton, Button } from "../components.js";
import { fetchSubtitles, srtToVtt } from "../addons.js";
import * as bridge from "../bridge.js";
import { useAndroidPlayerScreen } from "../screen.js";
import { onExit } from "../lifecycle.js";
import * as together from "../together.js";
import { createTracker, mediaToast } from "../tracker.js";
import { followMedia, playNext, titleOf, play as playSession } from "../session.js";
import * as A from "../actions.js";
import { go, back } from "../router.js";
import { SkipButton, autoSkip } from "../skip.js";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function ChatPanel({ room, onClose }) {
  const [text, setText] = useState("");
  const list = useRef();
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [room.chat.length]);
  return html`<aside class="chat" aria-label="Room chat">
    <header><h2>${room.code}</h2><${IconButton} icon="x" label="Close chat" onClick=${onClose} /></header>
    <div class="peers">${room.peers.map((p) => html`<span class=${"peer" + (p.id === room.host ? " host" : "")} key=${p.id}>${p.name}</span>`)}</div>
    <div class="chat-log" ref=${list}>
      ${room.chat.map((m, i) => (m.sys ? html`<div class="chat-sys" key=${i}>${m.text}</div>` : html`<div class=${"chat-msg" + (m.mine ? " mine" : "")} key=${i}><b>${m.name}</b><span>${m.text}</span></div>`))}
    </div>
    <form onSubmit=${(e) => (e.preventDefault(), text.trim() && together.sendChat(text), setText(""))}>
      <input value=${text} onInput=${(e) => setText(e.target.value)} placeholder="Say something" maxlength="500" aria-label="Chat message" />
    </form>
  </aside>`;
}

export function Player() {
  const { playing: info, room, mpv, external } = useLive();
  const other = mpv ? "mpv" : external ? "another app" : null; // what "open elsewhere" means on this device
  const videoRef = useRef();
  const barRef = useRef();
  const hlsRef = useRef(null);
  const tracker = useRef(null);
  const textTracks = useRef(new Map());
  const idle = useRef();
  const drag = useRef(false);

  const [paused, setPaused] = useState(true);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [vol, setVol] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [fs, setFs] = useState(false);
  const [show, setShow] = useState(true);
  const [waiting, setWaiting] = useState(true);
  const [err, setErr] = useState("");
  const [menu, setMenu] = useState(null);
  const [subs, setSubs] = useState([]);
  const [subSel, setSubSel] = useState(-1);
  const [chatOpen, setChatOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [hover, setHover] = useState(null);
  const [ended, setEnded] = useState(false);
  const [nextBusy, setNextBusy] = useState(false);
  const [flash, setFlash] = useState(null); // double-tap seek feedback: { side, secs, n }
  const ptype = useRef("mouse"); // "touch" while the last input was a finger
  const shownAtDown = useRef(true);
  const lastTap = useRef({ t: 0, side: 0, timer: 0, secs: 0 });
  const flashTimer = useRef(0);

  useEffect(() => {
    if (!info) go("#/home");
  }, [info]);

  const v = () => videoRef.current;

  // On a phone the picture owns the screen: landscape, no system bars, screen stays on.
  useAndroidPlayerScreen(() => setFs(true));

  useEffect(() => {
    const onHide = () => document.visibilityState === "hidden" && v()?.pause();
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  // One tracker per title: progress, Simkl, rooms.
  useEffect(() => {
    if (!info) return;
    const tr = createTracker(
      info,
      { seek: (s) => (v().currentTime = s), pause: (p) => (p ? v().pause() : v().play().catch(() => toast("Click the video to join playback", { kind: "error" }))), speed: (r) => (v().playbackRate = r) },
      { onMedia: (m, who) => mediaToast(m, who, followMedia) },
    );
    tracker.current = tr;
    const off = onExit(() => tr.finish("quit"));
    return () => {
      off();
      tr.finish("exit");
      clearTimeout(idle.current);
      hlsRef.current?.destroy();
    };
  }, [info?.videoId]);

  const feed = () => {
    const el = v();
    if (el) tracker.current?.update({ pos: el.currentTime, dur: el.duration || 0, paused: el.paused, speed: el.playbackRate, seeking: el.seeking });
  };

  // Attach the media.
  useEffect(() => {
    const el = v();
    if (!el || !info) return;
    let dead = false;
    setErr("");
    setWaiting(true);
    setEnded(false);
    const url = info.stream.url;
    const resume = info.resumeAt ?? getApp().progress[A.watchedKey(info.type, info.videoId)]?.pos ?? 0;
    (async () => {
      if (/\.m3u8(\?|$)/i.test(url) && !el.canPlayType("application/vnd.apple.mpegurl")) {
        try {
          const { default: Hls } = await import("hls.js");
          if (dead) return;
          if (Hls.isSupported()) {
            const hls = new Hls({ startPosition: resume > 5 ? resume : -1 });
            hlsRef.current = hls;
            hls.on(Hls.Events.ERROR, (_, d) => d.fatal && setErr(`The playlist could not be played (${d.details}).`));
            hls.loadSource(url);
            hls.attachMedia(el);
            return;
          }
        } catch {
          /* fall through to native */
        }
      }
      el.src = url;
    })();
    const onMeta = () => {
      if (resume > 5 && el.duration && resume < el.duration - 30 && !hlsRef.current) el.currentTime = resume;
    };
    el.addEventListener("loadedmetadata", onMeta);
    el.play().catch(() => setPaused(true));
    return () => {
      dead = true;
      el.removeEventListener("loadedmetadata", onMeta);
      hlsRef.current?.destroy();
      hlsRef.current = null;
      el.removeAttribute("src");
      el.load();
    };
  }, [info?.stream?.url]);

  // Subtitles from the stream and from subtitle addons.
  useEffect(() => {
    if (!info) return;
    let dead = false;
    setSubs([]);
    setSubSel(-1);
    textTracks.current.clear();
    v()?.querySelectorAll("track").forEach((n) => n.remove());
    (async () => {
      const own = (info.stream.subtitles || []).map((s) => ({ ...s, addonName: info.stream.addonName }));
      const extra = await fetchSubtitles(getApp().addons, info.type, info.videoId);
      if (dead) return;
      const seen = new Set();
      const all = [...own, ...extra].filter((s) => s.url && !seen.has(s.url) && seen.add(s.url));
      const pref = getApp().settings.player.subLang;
      all.sort((a, b) => (b.lang === pref) - (a.lang === pref));
      setSubs(all.slice(0, 60));
    })();
    return () => {
      dead = true;
    };
  }, [info?.videoId]);

  const chooseSub = async (i) => {
    setMenu(null);
    for (const tt of v().textTracks) tt.mode = "disabled";
    if (i < 0) return setSubSel(-1);
    const s = subs[i];
    let track = textTracks.current.get(s.url);
    if (!track) {
      try {
        const r = await bridge.http({ url: s.url, timeout: 20000 });
        if (r.status >= 300) throw new Error(`HTTP ${r.status}`);
        const el = document.createElement("track");
        el.kind = "subtitles";
        el.label = s.lang || "Subtitle";
        el.src = URL.createObjectURL(new Blob([srtToVtt(r.body)], { type: "text/vtt" }));
        v().appendChild(el);
        track = el.track;
        textTracks.current.set(s.url, track);
      } catch (e) {
        toast(`Couldn't load that subtitle: ${e.message}`, { kind: "error" });
        return;
      }
    }
    track.mode = "showing";
    setSubSel(i);
  };

  const onEnded = async () => {
    setEnded(true);
    await tracker.current?.finish("ended");
    if (getApp().settings.player.autoNext && info.type === "series") next();
  };
  const next = async () => {
    if (nextBusy) return;
    setNextBusy(true);
    await playNext(info);
    setNextBusy(false);
  };

  // Count only messages that arrive while the player is open and the chat is closed.
  const seenChat = useRef(room?.chat?.length || 0);
  useEffect(() => {
    const n = room?.chat?.length || 0;
    if (!chatOpen && n > seenChat.current) setUnread((u) => u + n - seenChat.current);
    seenChat.current = n;
  }, [room?.chat?.length]);
  useEffect(() => {
    if (chatOpen) setUnread(0);
  }, [chatOpen]);

  const toggle = () => (v().paused ? v().play().catch(() => {}) : v().pause());
  const seekBy = (d) => (v().currentTime = Math.max(0, Math.min(v().duration || 1e9, v().currentTime + d)));
  const setVolume = (x) => {
    v().volume = Math.max(0, Math.min(1, x));
    v().muted = false;
  };
  const toggleFs = async () => {
    await bridge.sys.fullscreen(!fs);
    setFs(!fs);
  };
  // On Android the full screen is the player, so Back always leaves it.
  const exit = () => (fs && !bridge.isAndroid ? toggleFs() : back());
  const openOther = async () => {
    const at = v().currentTime;
    v().pause();
    if (!mpv) {
      // Leave first so this player's tracker closes out before the other app's starts.
      back();
      setTimeout(() => playSession({ ...info, resumeAt: at }, { engine: "external", announce: false }), 250);
      return;
    }
    try {
      await bridge.mpv.play({ url: info.stream.url, title: titleOf(info), start: at });
    } catch (e) {
      toast(e.message, { kind: "error" });
    }
  };

  // Touch: tap shows or hides the controls; double-tap on a side seeks, in the middle it pauses.
  // (A mouse keeps click-to-pause.)
  const shownRef = useRef(true);
  shownRef.current = show;
  const onVideoClick = (e) => {
    if (ptype.current !== "touch") return toggle();
    const L = lastTap.current;
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
    const now = Date.now();
    if (now - L.t < 320 && L.side === side) {
      clearTimeout(L.timer);
      L.t = 0;
      if (side === 0) return toggle();
      L.secs = flash && flash.side === side ? L.secs + 10 : 10;
      seekBy(side * 10);
      setFlash({ side, secs: L.secs, n: now });
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => ((L.secs = 0), setFlash(null)), 700);
      return;
    }
    L.t = now;
    L.side = side;
    const wasShown = shownAtDown.current;
    clearTimeout(L.timer);
    L.timer = setTimeout(() => (wasShown ? setShow(false) : wake()), 320);
  };

  // Keyboard actions never animate.
  useEffect(() => {
    const onKey = (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (["input", "textarea", "select"].includes(tag)) return;
      const k = e.key;
      const used = () => (e.preventDefault(), setShow(true));
      if (k === " " || k === "k") (used(), toggle());
      else if (k === "ArrowLeft" || k === "j") (used(), seekBy(e.shiftKey ? -30 : -10));
      else if (k === "ArrowRight" || k === "l") (used(), seekBy(e.shiftKey ? 30 : 10));
      else if (k === "ArrowUp") (used(), setVolume(v().volume + 0.05));
      else if (k === "ArrowDown") (used(), setVolume(v().volume - 0.05));
      else if (k === "m") (used(), (v().muted = !v().muted));
      else if (k === "f") (used(), toggleFs());
      else if (k === "c") (used(), chooseSub(subSel >= 0 ? -1 : subs.length ? 0 : -1));
      else if (k === "n" && info?.type === "series") (used(), next());
      else if (k === "Escape") (used(), menu ? setMenu(null) : exit());
      // A remote's OK button: on a control it presses it; on the picture it plays and pauses.
      else if (k === "Enter" && !e.target.closest?.("button, a, input, select, textarea, [role='button']")) (used(), toggle());
      else if (k === "[") (used(), (v().playbackRate = Math.max(0.5, v().playbackRate - 0.25)));
      else if (k === "]") (used(), (v().playbackRate = Math.min(2, v().playbackRate + 0.25)));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The TV remote's play/pause key never reaches the page: MainActivity turns it into this event.
  useEffect(() => {
    const onMedia = (e) => (e.detail === "toggle" ? toggle() : e.detail === "pause" ? v()?.pause() : v()?.play());
    window.addEventListener("aperture:media", onMedia);
    return () => window.removeEventListener("aperture:media", onMedia);
  }, []);

  // An open menu closes on a press anywhere outside the menus and their buttons.
  useEffect(() => {
    if (!menu) return;
    const down = (e) => !e.target.closest?.(".menu-anchor") && setMenu(null);
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [menu]);

  const wake = () => {
    setShow(true);
    clearTimeout(idle.current);
    idle.current = setTimeout(() => !v()?.paused && setShow(false), 2800);
  };
  useEffect(() => {
    if (paused) {
      clearTimeout(idle.current);
      setShow(true);
    } else wake();
  }, [paused]);

  const frac = (e) => {
    const r = barRef.current.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  const onBarDown = (e) => {
    if (!dur) return;
    drag.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    setT(frac(e) * dur);
    v().currentTime = frac(e) * dur;
  };
  const onBarMove = (e) => {
    if (!dur) return;
    const f = frac(e);
    setHover({ f, x: f * 100 });
    if (drag.current) {
      setT(f * dur);
      v().currentTime = f * dur;
    }
  };
  const onBarUp = (e) => {
    drag.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  if (!info) return null;
  const connected = room?.status === "connected";
  const playedPct = dur ? (t / dur) * 100 : 0;
  const bufPct = dur ? (buffered / dur) * 100 : 0;

  return html`<div class=${"player" + (show || menu ? "" : " idle") + (chatOpen ? " with-chat" : "")} onMouseMove=${() => ptype.current !== "touch" && wake()}>
    <div class="stage">
      <video ref=${videoRef} playsinline preload="auto" onPointerDown=${(e) => ((ptype.current = e.pointerType), (shownAtDown.current = shownRef.current))} onClick=${onVideoClick} onDblClick=${() => ptype.current !== "touch" && toggleFs()}
        onTimeUpdate=${(e) => (setT(e.target.currentTime), autoSkip(e.target.currentTime, (x) => (e.target.currentTime = x)), e.target.buffered.length && setBuffered(e.target.buffered.end(e.target.buffered.length - 1)), feed())}
        onPlay=${() => (setPaused(false), setWaiting(false), feed())} onPause=${() => (setPaused(true), feed())} onEnded=${onEnded}
        onSeeking=${(e) => setT(e.target.currentTime)} onSeeked=${feed} onRateChange=${(e) => (setRate(e.target.playbackRate), feed())}
        onLoadedMetadata=${(e) => setDur(e.target.duration)} onDurationChange=${(e) => setDur(e.target.duration)}
        onWaiting=${() => setWaiting(true)} onPlaying=${() => setWaiting(false)} onCanPlay=${() => setWaiting(false)}
        onVolumeChange=${(e) => (setVol(e.target.volume), setMuted(e.target.muted))}
        onError=${(e) => setErr(e.target.error?.message || "The built-in player couldn't decode this stream. It probably uses a codec this player doesn't include.")} />

      <div class="p-top">
        <${IconButton} icon="back" label="Back" onClick=${exit} />
        <div class="p-title"><b>${info.name}</b>${info.season != null ? html`<span>S${info.season} E${info.episode}${info.episodeTitle ? " · " + info.episodeTitle : ""}</span>` : null}</div>
        ${connected ? html`<span class="live-chip"><${Icon} name="users" size=${14} /> ${room.peers.length}</span>` : null}
      </div>

      ${flash ? html`<div class=${"p-flash " + (flash.side < 0 ? "left" : "right")} key=${flash.n} aria-hidden="true"><${Icon} name=${flash.side < 0 ? "rewind" : "forward"} size=${28} /><span>${flash.secs} seconds</span></div>` : null}
      <${SkipButton} pos=${t} onSkip=${(x) => { if (v()) v().currentTime = x; }} />
      ${waiting && !err ? html`<div class="p-spinner" role="status" aria-label="Buffering"></div>` : null}
      ${err
        ? html`<div class="p-error" role="alert"><h2>Can't play this in the built-in player</h2><p>${err}</p>
            <div class="row"><${Button} variant="primary" onClick=${back}>Pick another stream</${Button}>
            ${other ? html`<${Button} icon="external" onClick=${openOther}>${mpv ? "Open in mpv" : "Open in another app"}</${Button}>` : bridge.isAndroid ? html`<span class="muted small">A player app such as mpv, VLC or MX Player plays almost anything.</span>` : html`<span class="muted small">mpv plays almost anything: <code>${bridge.mpvInstallCmd}</code></span>`}</div></div>`
        : null}
      ${ended && info.type === "series"
        ? html`<div class="p-next"><p>Finished ${titleOf(info)}</p><div class="row"><${Button} variant="primary" icon="next" disabled=${nextBusy} onClick=${next}>${nextBusy ? "Finding next…" : "Next episode"}</${Button}><${Button} onClick=${back}>Back</${Button}></div></div>`
        : null}

      <div class="p-bottom">
        <div class="seek" ref=${barRef} role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax=${Math.round(dur)} aria-valuenow=${Math.round(t)} aria-valuetext=${clock(t) + " of " + clock(dur)}
          onPointerDown=${onBarDown} onPointerMove=${onBarMove} onPointerUp=${onBarUp} onPointerLeave=${() => setHover(null)}>
          <div class="seek-track"><div class="seek-buf" style=${{ width: bufPct + "%" }}></div><div class="seek-played" style=${{ width: playedPct + "%" }}></div></div>
          <div class="seek-thumb" style=${{ left: playedPct + "%" }}></div>
          ${hover ? html`<div class="seek-tip" style=${{ left: hover.x + "%" }}>${clock(hover.f * dur)}</div>` : null}
        </div>
        <div class="p-row">
          <${IconButton} icon=${paused ? "play" : "pause"} label=${paused ? "Play" : "Pause"} size=${22} onClick=${toggle} />
          <${IconButton} icon="rewind" class="p-skip" label="Back 10 seconds" onClick=${() => seekBy(-10)} />
          <${IconButton} icon="forward" class="p-skip" label="Forward 10 seconds" onClick=${() => seekBy(10)} />
          <div class="vol">
            <${IconButton} icon=${muted || vol === 0 ? "volumeX" : "volume"} label=${muted ? "Unmute" : "Mute"} onClick=${() => (v().muted = !v().muted)} />
            <input type="range" min="0" max="1" step="0.02" value=${muted ? 0 : vol} aria-label="Volume" onInput=${(e) => setVolume(+e.target.value)} />
          </div>
          <span class="p-time">${clock(t)} <span class="muted">/ ${clock(dur)}</span></span>
          <span class="grow"></span>
          ${info.type === "series" ? html`<${IconButton} icon="next" label="Next episode (N)" onClick=${next} />` : null}
          <div class="menu-anchor">
            <${IconButton} icon="captions" label="Subtitles (C)" class=${subSel >= 0 ? "on" : ""} aria-haspopup="menu" onClick=${() => setMenu(menu === "subs" ? null : "subs")} />
            ${menu === "subs"
              ? html`<div class="p-menu" role="menu"><button role="menuitemradio" aria-checked=${subSel < 0} onClick=${() => chooseSub(-1)}>Off</button>
                  ${subs.length === 0 ? html`<div class="p-menu-note">No subtitles from your addons</div>` : null}
                  ${subs.map((s, i) => html`<button role="menuitemradio" aria-checked=${subSel === i} key=${s.url} onClick=${() => chooseSub(i)}><span>${s.lang || "Unknown"}</span><small>${s.addonName}</small></button>`)}</div>`
              : null}
          </div>
          <div class="menu-anchor">
            <${IconButton} icon="gauge" label="Speed" aria-haspopup="menu" onClick=${() => setMenu(menu === "speed" ? null : "speed")} />
            ${menu === "speed" ? html`<div class="p-menu narrow" role="menu">${SPEEDS.map((s) => html`<button role="menuitemradio" aria-checked=${rate === s} key=${s} onClick=${() => ((v().playbackRate = s), setMenu(null))}>${s}×</button>`)}</div>` : null}
          </div>
          ${other ? html`<${IconButton} icon="external" label=${mpv ? "Open in mpv" : "Open in another app"} class="p-other" onClick=${openOther} />` : null}
          ${connected ? html`<span class="badge-wrap"><${IconButton} icon="message" label="Room chat" class=${chatOpen ? "on" : ""} onClick=${() => setChatOpen(!chatOpen)} />${unread && !chatOpen ? html`<i class="dot"></i>` : null}</span>` : null}
          <${IconButton} icon=${fs ? "minimize" : "maximize"} label=${fs ? "Exit full screen (F)" : "Full screen (F)"} onClick=${toggleFs} />
        </div>
      </div>
    </div>
    ${chatOpen && connected ? html`<${ChatPanel} room=${room} onClose=${() => setChatOpen(false)} />` : null}
  </div>`;
}
