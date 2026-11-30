// Watch Together client. Talks to the relay (see crates/core/src/relay.rs).
import * as bridge from "./bridge.js";
import { live, getApp } from "./store.js";

let ws = null;
let pingTimer = null;
const stateSubs = new Set();
const mediaSubs = new Set();

export const onState = (fn) => (stateSubs.add(fn), () => stateSubs.delete(fn));
export const onMedia = (fn) => (mediaSubs.add(fn), () => mediaSubs.delete(fn));

const WORDS_A = ["amber", "velvet", "neon", "paper", "quiet", "lucky", "midnight", "scarlet", "golden", "silent"];
const WORDS_B = ["fox", "reel", "aisle", "aperture", "popcorn", "curtain", "lantern", "matinee", "falcon", "ticket"];
export function randomCode() {
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  return `${pick(WORDS_A)}-${pick(WORDS_B)}-${Math.floor(10 + Math.random() * 90)}`;
}

export function normalizeServer(input) {
  let u = input.trim();
  if (!u) return "";
  u = u.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  if (!/^wss?:\/\//i.test(u)) u = "ws://" + u;
  return u.replace(/\/+$/, "");
}

export function inviteString({ server, code, password }) {
  const q = new URLSearchParams({ server, room: code });
  if (password) q.set("pw", password);
  return `aperture://watch?${q}`;
}

/** Accepts a aperture:// invite, or just returns null. */
export function parseInvite(text) {
  try {
    const t = text.trim();
    if (!t.startsWith("aperture://watch")) return null;
    const q = new URL(t.replace("aperture://", "https://x/")).searchParams;
    const server = q.get("server"), room = q.get("room");
    return server && room ? { server, code: room, password: q.get("pw") || "" } : null;
  } catch {
    return null;
  }
}

const setRoom = (patch) => live.set((s) => ({ ...s, room: s.room ? { ...s.room, ...patch } : s.room }));

export function joinRoom({ server, code, name, password = "", hostOnly = false, ownsRelay = false }) {
  leaveRoom(false);
  const url = normalizeServer(server);
  const displayName = name?.trim() || getApp().settings.together.name || "Guest";
  live.set((s) => ({
    ...s,
    room: { status: "connecting", url, code, name: displayName, password, ownsRelay, me: null, host: null, hostOnly, peers: [], chat: [], media: null, error: "", rtt: 0 },
  }));

  return new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (e) {
      const msg = "That server address isn't valid";
      setRoom({ status: "closed", error: msg });
      reject(new Error(msg));
      return;
    }
    ws = socket;
    const fail = (msg) => {
      setRoom({ status: "closed", error: msg });
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      }
    };
    socket.onopen = () => send({ t: "join", room: code, name: displayName, password, host_only: hostOnly });
    socket.onerror = () => fail(`Can't reach ${url}. Check the address, and that the host's firewall allows the port.`);
    socket.onclose = () => {
      clearInterval(pingTimer);
      const r = live.get().room;
      if (r && r.status !== "closed") setRoom({ status: "closed", error: r.error || "Disconnected" });
      if (!settled) fail("Disconnected before joining");
    };
    socket.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      handle(m);
      if (m.t === "welcome" && !settled) {
        settled = true;
        resolve(m);
      }
      if (m.t === "error" && !settled) fail(m.message);
    };
  });
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function handle(m) {
  const room = live.get().room;
  if (!room) return;
  switch (m.t) {
    case "welcome": {
      setRoom({ status: "connected", me: m.id, host: m.host, hostOnly: m.host_only, peers: m.peers, media: m.media, error: "" });
      if (m.media) live.set((s) => ({ ...s, roomInvite: { from: null, media: m.media, state: m.state } }));
      clearInterval(pingTimer);
      const ping = () => send({ t: "ping", ts: performance.now() });
      ping();
      pingTimer = setInterval(ping, 8000);
      break;
    }
    case "pong":
      setRoom({ rtt: Math.max(0, performance.now() - Number(m.ts)) });
      break;
    case "peer_join":
      setRoom({ peers: [...room.peers.filter((p) => p.id !== m.peer.id), m.peer], chat: [...room.chat, { sys: true, text: `${m.peer.name} joined`, ts: Date.now() }] });
      break;
    case "peer_leave": {
      const who = room.peers.find((p) => p.id === m.id);
      setRoom({ peers: room.peers.filter((p) => p.id !== m.id), host: m.host, chat: [...room.chat, { sys: true, text: `${who?.name || "Someone"} left`, ts: Date.now() }] });
      break;
    }
    case "chat":
      setRoom({ chat: [...room.chat.slice(-199), { from: m.from, name: m.name, text: m.text, ts: m.ts, mine: m.from === room.me }] });
      break;
    case "state":
      stateSubs.forEach((f) => f(m, room));
      break;
    case "media": {
      const who = room.peers.find((p) => p.id === m.from)?.name || "Someone";
      setRoom({ media: m.media });
      live.set((s) => ({ ...s, roomInvite: { from: who, media: m.media } }));
      mediaSubs.forEach((f) => f(m, who));
      break;
    }
    case "error":
      if (room.status === "connected") bridgeToast(m.message);
      else setRoom({ error: m.message });
      break;
  }
}

let toastFn = null;
export const setToast = (fn) => (toastFn = fn);
const bridgeToast = (msg) => toastFn?.(msg);

export function leaveRoom(stopRelay = true) {
  clearInterval(pingTimer);
  const owns = live.get().room?.ownsRelay;
  if (ws) {
    ws.onclose = ws.onerror = ws.onmessage = null;
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    ws = null;
  }
  live.set((s) => ({ ...s, room: null, roomInvite: null }));
  if (stopRelay && owns) bridge.relay.stop().catch(() => {});
}

export const sendState = (playing, pos, rate = 1) => send({ t: "state", playing, pos, rate });
export const sendMedia = (media) => send({ t: "media", media });
export const sendChat = (text) => send({ t: "chat", text });

/** Start a relay inside this app, then join it as the first member. */
export async function hostRoom({ port, code, name, password, hostOnly }) {
  const info = await bridge.relay.start(port);
  const lan = info.lan_ip || "127.0.0.1";
  try {
    await joinRoom({ server: `ws://127.0.0.1:${info.port}`, code, name, password, hostOnly, ownsRelay: true });
  } catch (e) {
    await bridge.relay.stop().catch(() => {});
    throw e;
  }
  const publicServer = `ws://${lan}:${info.port}`;
  setRoom({ publicServer });
  return { publicServer };
}
