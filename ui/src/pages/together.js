import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, hueIndex } from "../util.js";
import { useApp, useLive, live, mutate, toast } from "../store.js";
import { Button, Field, IconButton, Switch, hueVar } from "../components.js";
import * as together from "../together.js";
import * as bridge from "../bridge.js";
import { followMedia } from "../session.js";
import { go } from "../router.js";

const joinMedia = followMedia;

/** Shown above every page while you're in a room. */
export function RoomBanner() {
  const { room, roomInvite } = useLive();
  if (!room) return null;
  if (room.status === "closed")
    return html`<div class="banner bad" role="alert"><${Icon} name="users" size=${16} /><span>Disconnected from room <b>${room.code}</b>${room.error ? ` (${room.error})` : ""}.</span>
      <${Button} onClick=${() => together.joinRoom({ server: room.url, code: room.code, name: room.name, password: room.password }).catch((e) => toast(e.message, { kind: "error" }))}>Reconnect</${Button}>
      <${IconButton} icon="x" label="Leave room" size=${15} onClick=${() => together.leaveRoom()} /></div>`;
  if (!roomInvite?.media) return null;
  const m = roomInvite.media;
  const title = m.name + (m.season != null ? ` S${m.season} E${m.episode}` : "");
  return html`<div class="banner" role="status"><${Icon} name="users" size=${16} />
    <span>${roomInvite.from ? html`<b>${roomInvite.from}</b> started` : "The room is watching"} <b>${title}</b></span>
    <${Button} variant="primary" icon="play" onClick=${() => (joinMedia(m, roomInvite.from), live.set((s) => ({ ...s, roomInvite: null })))}>${m.url ? "Join" : "Pick a stream"}</${Button}>
    <${IconButton} icon="x" label="Dismiss" size=${15} onClick=${() => live.set((s) => ({ ...s, roomInvite: null }))} /></div>`;
}

function Host() {
  const app = useApp();
  const t = app.settings.together;
  const [code, setCode] = useState(() => together.randomCode());
  const [name, setName] = useState(t.name);
  const [pw, setPw] = useState("");
  const [hostOnly, setHostOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go_ = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    mutate((s) => (s.settings.together.name = name));
    try {
      await together.hostRoom({ port: t.port, code: code.trim(), name, password: pw, hostOnly });
    } catch (e2) {
      setErr(e2.message);
    }
    setBusy(false);
  };
  return html`<form class="panel" onSubmit=${go_}>
    <h2>Host a room</h2>
    <p class="muted">Aperture runs the room right here. Friends connect straight to you, so nothing goes through anyone else's server.</p>
    <${Field} label="Your name"><input value=${name} onInput=${(e) => setName(e.target.value)} placeholder="Guest" maxlength="32" /></${Field}>
    <${Field} label="Room code"><span class="with-btn"><input value=${code} onInput=${(e) => setCode(e.target.value)} required maxlength="64" /><${IconButton} icon="refresh" label="New code" onClick=${() => setCode(together.randomCode())} type="button" /></span></${Field}>
    <${Field} label="Password (optional)"><input value=${pw} onInput=${(e) => setPw(e.target.value)} autocomplete="off" /></${Field}>
    <label class="inline-switch"><${Switch} checked=${hostOnly} label="Only I control playback" onChange=${setHostOnly} /><span>Only I control playback</span></label>
    ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
    <${Button} variant="primary" icon="users" type="submit" disabled=${busy || !code.trim()}>${busy ? "Starting…" : "Start hosting"}</${Button}>
    ${!bridge.isDesktop ? html`<p class="muted small">Hosting needs the app. In this browser preview, run <code>bun run relay</code> and join it as a guest.</p>` : null}
  </form>`;
}

function Join() {
  const app = useApp();
  const t = app.settings.together;
  const [invite, setInvite] = useState("");
  const [server, setServer] = useState(t.server);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [name, setName] = useState(t.name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const onInvite = (v) => {
    setInvite(v);
    const p = together.parseInvite(v);
    if (p) {
      setServer(p.server);
      setCode(p.code);
      setPw(p.password);
    }
  };
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    mutate((s) => {
      s.settings.together.name = name;
      s.settings.together.server = server;
    });
    try {
      await together.joinRoom({ server, code: code.trim(), name, password: pw });
    } catch (e2) {
      setErr(e2.message);
    }
    setBusy(false);
  };
  return html`<form class="panel" onSubmit=${submit}>
    <h2>Join a room</h2>
    <p class="muted">Paste the invite your friend copied, or fill in the details by hand.</p>
    <${Field} label="Invite link"><input value=${invite} onInput=${(e) => onInvite(e.target.value)} placeholder="aperture://watch?server=…" /></${Field}>
    <div class="two">
      <${Field} label="Server"><input value=${server} onInput=${(e) => setServer(e.target.value)} placeholder="192.168.1.20:8787" required /></${Field}>
      <${Field} label="Room code"><input value=${code} onInput=${(e) => setCode(e.target.value)} required /></${Field}>
    </div>
    <div class="two">
      <${Field} label="Your name"><input value=${name} onInput=${(e) => setName(e.target.value)} placeholder="Guest" maxlength="32" /></${Field}>
      <${Field} label="Password"><input value=${pw} onInput=${(e) => setPw(e.target.value)} autocomplete="off" /></${Field}>
    </div>
    ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
    <${Button} variant="primary" type="submit" icon="link" disabled=${busy || !server.trim() || !code.trim()}>${busy ? "Connecting…" : "Join room"}</${Button}>
  </form>`;
}

function InRoom({ room }) {
  const [copied, setCopied] = useState(false);
  const server = room.publicServer || room.url;
  const invite = together.inviteString({ server, code: room.code, password: room.password });
  const copy = async () => {
    if (await bridge.sys.copy(invite)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } else toast("Couldn't copy. Select the invite text instead.", { kind: "error" });
  };
  const share = async () => {
    const how = await bridge.sys.share(invite, "Watch together on Aperture");
    if (how === "copied") toast("Invite copied");
    else if (how === "failed") toast("Couldn't share. Select the invite text instead.", { kind: "error" });
  };
  const media = room.media;
  return html`<div class="room">
    <section class="panel">
      <div class="room-head"><h2>${room.code}</h2><span class=${"status-pill " + room.status}>${room.status === "connected" ? `${room.peers.length} here` : room.status}</span>${room.rtt ? html`<span class="muted small">${Math.round(room.rtt)} ms</span>` : null}</div>
      <ul class="peer-list">
        ${room.peers.map((p) => html`<li key=${p.id}><span class="avatar" style=${{ "--tint": hueVar(hueIndex(p.name)) }}>${p.name.charAt(0).toUpperCase()}</span><span>${p.name}${p.id === room.me ? " (you)" : ""}</span>${p.id === room.host ? html`<span class="pill">Host</span>` : null}</li>`)}
      </ul>
      <${Field} label="Invite" hint=${room.ownsRelay ? "Friends on your network can use this as is. For friends elsewhere, use your Tailscale address or forward the port (see below)." : "Anyone with this and the password can join."}>
        <span class="with-btn"><input readonly value=${invite} onFocus=${(e) => e.target.select()} /><${Button} icon=${copied ? "check" : "copy"} onClick=${copy} type="button">${copied ? "Copied" : "Copy"}</${Button}>${bridge.isAndroid ? html`<${Button} icon="link" onClick=${share} type="button">Share</${Button}>` : null}</span>
      </${Field}>
      <div class="row">
        <${Button} variant="primary" icon="compass" onClick=${() => go("#/discover")}>Choose something to watch</${Button}>
        <${Button} variant="danger" onClick=${() => together.leaveRoom()}>Leave room</${Button}>
      </div>
    </section>
    <section class="panel">
      <h2>Now showing</h2>
      ${media
        ? html`<div class="now">${media.poster ? html`<img src=${media.poster} alt="" />` : null}<div><b>${media.name}</b><div class="muted">${media.season != null ? `S${media.season} E${media.episode}` : media.type}</div>
            <${Button} icon="play" onClick=${() => joinMedia(media)}>${media.url ? "Join" : "Pick a stream"}</${Button}></div></div>`
        : html`<p class="muted">Nothing yet. Open a title and press play; everyone in the room is invited.</p>`}
      <h3>Chat</h3>
      <${Chat} room=${room} />
    </section>
  </div>`;
}

function Chat({ room }) {
  const [text, setText] = useState("");
  const log = useRef();
  // New messages land at the bottom; keep them in view.
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [room.chat.length]);
  return html`<div class="chat-inline">
    <div class="chat-log" ref=${log}>
      ${room.chat.length === 0 ? html`<div class="chat-sys">Say hi.</div>` : null}
      ${room.chat.map((m, i) => (m.sys ? html`<div class="chat-sys" key=${i}>${m.text}</div>` : html`<div class=${"chat-msg" + (m.mine ? " mine" : "")} key=${i}><b>${m.name}</b><span>${m.text}</span></div>`))}
    </div>
    <form onSubmit=${(e) => (e.preventDefault(), text.trim() && together.sendChat(text), setText(""))}><input value=${text} onInput=${(e) => setText(e.target.value)} placeholder="Message the room" maxlength="500" aria-label="Chat message" /></form>
  </div>`;
}

export function TogetherPage() {
  const { room } = useLive();
  const port = useApp().settings.together.port;
  const connected = room && room.status !== "closed";
  return html`<div class="page">
    <div class="page-head"><h1>Watch together</h1></div>
    ${connected
      ? html`<${InRoom} room=${room} />`
      : html`<div class="two-col"><${Host} /><${Join} /></div>
          ${room?.status === "closed" && room.error ? html`<p class="error-text">${room.error}</p>` : null}
          <details class="howto"><summary>How do friends reach me?</summary>
            <ul>
              <li><b>Same network:</b> the invite works as is.</li>
              <li><b>Tailscale or ZeroTier:</b> swap the address in the invite for your Tailscale IP. Easiest option over the internet, no router changes.</li>
              <li><b>Port forwarding:</b> forward TCP ${port} on your router to this machine, then use your public IP.</li>
              <li><b>Public relay:</b> run <code>aperture-relay</code> on any server, put it behind a TLS proxy for <code>wss://</code>, and everyone joins it as a guest.</li>
            </ul>
            <p class="muted small">Play, pause and seeking stay in step. Each person picks their own stream, so the file just has to be the same length.</p>
          </details>`}
  </div>`;
}
