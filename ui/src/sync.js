// Account and sync. Your state is encrypted on this device with a key derived
// from your passphrase, then stored on your own sync server (see server/).
// The server only ever holds ciphertext; the passphrase never leaves the device.
//
// Devices merge three ways: what changed here since the last sync, against what
// changed elsewhere, so a title watched on the phone and another watched here both survive.
import { http } from "./bridge.js";
import * as bridge from "./bridge.js";
import { getApp, mutate, live, subscribeApp } from "./store.js";

// ---------- crypto ----------

const te = new TextEncoder();
const td = new TextDecoder();
const ITERATIONS = 600_000;

export function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromB64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));

/** passphrase -> a 256-bit master secret (base64). Slow on purpose. */
export async function deriveMaster(username, passphrase, iterations = ITERATIONS) {
  const base = await crypto.subtle.importKey("raw", te.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: te.encode("aperture-sync/v1/" + username.toLowerCase()), iterations },
    base,
    256,
  );
  return toB64(bits);
}

async function hkdf(master, info) {
  const key = await crypto.subtle.importKey("raw", fromB64(master), "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode(info) }, key, 256);
}

/** The secret the server checks. Unrelated to the encryption key, so the server can't decrypt anything. */
export const authSecret = async (master) => toB64(await hkdf(master, "aperture/auth"));

async function aesKey(master) {
  return crypto.subtle.importKey("raw", await hkdf(master, "aperture/encrypt"), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encrypt(master, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(master), te.encode(JSON.stringify(value)));
  return `v1.${toB64(iv)}.${toB64(ct)}`;
}

export async function decrypt(master, blob) {
  const [v, iv, ct] = String(blob).split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("Unknown sync format. Update Aperture.");
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, await aesKey(master), fromB64(ct));
    // Drop "__proto__" keys so a crafted document can't swap prototypes during the merge.
    return JSON.parse(td.decode(plain), (k, v) => (k === "__proto__" ? undefined : v));
  } catch {
    throw new Error("Can't decrypt the synced data. Is the passphrase the same one you signed up with?");
  }
}

// ---------- what syncs ----------

/** The slice of app state that follows you between devices. Download folders, the player engine and UI scale stay per device. */
export function extract(s) {
  const { theme, hue, custom } = s.settings.appearance;
  const { engine, ...player } = s.settings.player;
  const { clientId, token, user, autoScrobble, autoSync } = s.settings.simkl;
  return structuredClone({
    addons: s.addons,
    library: s.library,
    collections: s.collections,
    home: s.home,
    progress: s.progress,
    watched: s.watched,
    sources: s.sources,
    settings: { appearance: { theme, hue, custom }, player, simkl: { clientId, token, user, autoScrobble, autoSync } },
  });
}

export function apply(doc) {
  mutate((s) => {
    for (const k of ["addons", "library", "collections", "home", "progress", "watched", "sources"]) if (doc[k] !== undefined) s[k] = structuredClone(doc[k]);
    const d = doc.settings || {};
    s.settings.appearance = { ...s.settings.appearance, ...d.appearance };
    s.settings.player = { ...s.settings.player, ...d.player };
    s.settings.simkl = { ...s.settings.simkl, ...d.simkl };
  });
}

// ---------- three-way merge ----------

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function eq(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (isObj(a)) {
    if (!isObj(b)) return false;
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => eq(a[k], b[k]));
  }
  return false;
}

const KEYED = { addons: (x) => x?.url, collections: (x) => x?.id };
const SETS = new Set(["home.order", "home.hidden"]);

function mergeSet(b = [], l, r) {
  const keep = l.filter((x) => !(b.includes(x) && !r.includes(x)));
  return [...keep, ...r.filter((x) => !l.includes(x) && !b.includes(x))];
}

function mergeKeyed(key, b = [], l, r, path, prefer) {
  const idx = (a) => new Map(a.filter((x) => key(x) != null).map((x) => [key(x), x]));
  const bm = idx(b), lm = idx(l), rm = idx(r);
  const out = [];
  for (const id of new Set([...lm.keys(), ...rm.keys()])) {
    const v = m3(bm.get(id), lm.get(id), rm.get(id), [...path, "*"], prefer);
    if (v !== undefined) out.push(v);
  }
  return out;
}

/**
 * base: state at the last sync, local: now, remote: from the server.
 * `prefer` ("local" | "remote") settles two plain values that both changed.
 */
export function m3(b, l, r, path = [], prefer = "local") {
  if (eq(l, r)) return l;
  if (eq(l, b)) return r; // only the other device changed it (or deleted it)
  if (eq(r, b)) return l;
  if (l === undefined) return r; // deleted on one side, edited on the other: keep the edit
  if (r === undefined) return l;
  const dotted = path.join(".");
  const [root, , leaf] = path;
  if (root === "progress" && path.length === 2) return (l.t || 0) >= (r.t || 0) ? l : r;
  if (root === "watched" && path.length === 2) return Math.max(l, r);
  if (Array.isArray(l) && Array.isArray(r)) {
    if (SETS.has(dotted) || (root === "collections" && path.length === 3 && leaf === "items")) return mergeSet(b, l, r);
    if (KEYED[dotted]) return mergeKeyed(KEYED[dotted], b, l, r, path, prefer);
    return prefer === "local" ? l : r;
  }
  // Library entries and remembered sources are replaced whole; everything else merges field by field.
  if (isObj(l) && isObj(r) && !((root === "library" || root === "sources") && path.length === 2)) {
    const out = {};
    for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
      if (k === "__proto__") continue;
      const v = m3(isObj(b) ? b[k] : undefined, l[k], r[k], [...path, k], prefer);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return prefer === "local" ? l : r;
}

// ---------- server ----------

const cfg = () => getApp().settings.account;
export const isSignedIn = () => !!cfg().token;
const setStatus = (patch) => live.set((s) => ({ ...s, sync: { ...s.sync, ...patch } }));
const deviceName = () => (bridge.isAndroid ? "Phone" : "Desktop");

export function normalizeServer(url) {
  let u = String(url || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  return u;
}

/** Plain http would expose the login secret and token on the network; only allow it for a server on this machine. */
export const insecureServer = (url) => /^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(url);

async function call(server, path, { method = "GET", body, token } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let r;
  try {
    r = await http({ url: server + path, method, headers, body: body ? JSON.stringify(body) : undefined, timeout: 25000 });
  } catch (e) {
    throw new Error("Can't reach the sync server. " + (e?.message || ""));
  }
  let data = {};
  try {
    data = JSON.parse(r.body);
  } catch {
    /* non-JSON error page */
  }
  return { status: r.status, data };
}

const fail = (r) => Object.assign(new Error(r.data.error || `Server said ${r.status}`), { status: r.status });

async function enter(kind, { server, username, passphrase, code }) {
  const url = normalizeServer(server);
  const name = username.trim().toLowerCase();
  if (!url || !name || !passphrase) throw new Error("Fill in the server, username and passphrase.");
  if (insecureServer(url)) throw new Error("The sync server needs an https:// address.");
  const master = await deriveMaster(name, passphrase);
  const auth = await authSecret(master);
  const r = await call(url, kind === "register" ? "/v1/register" : "/v1/login", { method: "POST", body: { username: name, auth, code, device: deviceName() } });
  if (!r.data.token) throw fail(r);
  mutate((s) => {
    s.settings.account = { ...s.settings.account, server: url, user: name, token: r.data.token, key: master, rev: 0, base: null, lastSync: 0 };
  });
  await syncNow();
}

export const register = (o) => enter("register", o);
export const signIn = (o) => enter("login", o);

export async function signOut() {
  const a = cfg();
  if (a.token) await call(a.server, "/v1/logout", { method: "POST", token: a.token }).catch(() => {});
  mutate((s) => {
    s.settings.account = { ...s.settings.account, user: "", token: "", key: "", rev: 0, base: null, lastSync: 0 };
  });
  setStatus({ error: "" });
}

// ---------- sync ----------

let chain = Promise.resolve();

/** Pull, merge, push. Safe to call any time; calls run one after another. */
export function syncNow() {
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

async function run() {
  if (!isSignedIn()) return;
  // Signing out (or into another account) while this call is in flight must not
  // write this account's rev/base back, or clear the new session's token.
  const token = cfg().token;
  const current = () => cfg().token === token;
  const kicked = () => {
    mutate((s) => Object.assign(s.settings.account, { token: "", key: "", rev: 0, base: null }));
    return new Error("Signed out by the server. Sign in again.");
  };
  setStatus({ busy: true, error: "" });
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const a = cfg();
      const r = await call(a.server, `/v1/state?since=${a.rev || 0}`, { token });
      if (!current()) return;
      if (r.status === 401) throw kicked();
      if (r.status !== 200) throw fail(r);

      let rev = r.data.rev;
      let merged;
      let push = true;
      if (r.data.blob) {
        const doc = await decrypt(a.key, r.data.blob);
        if (!current()) return;
        const remote = doc?.data;
        if (!isObj(remote)) throw new Error("The synced data is damaged.");
        // Read local state only now: there is no await between here and apply(),
        // so nothing saved during the network round trip gets overwritten.
        const local = extract(getApp());
        merged = m3(a.base || {}, local, remote, [], a.base ? "local" : "remote");
        if (!eq(merged, local)) apply(merged);
        // The remote copy is now the common ancestor. Recording it straight away keeps
        // a 409 retry (or a failed upload) from merging against a stale base, which
        // would resurrect deletions and let older remote edits win.
        mutate((s) => Object.assign(s.settings.account, { rev, base: remote }));
        push = !eq(merged, remote);
      } else {
        merged = extract(getApp());
        if (r.data.unchanged) push = !eq(merged, a.base);
      }
      if (push) {
        const blob = await encrypt(a.key, { v: 1, at: Date.now(), device: deviceName(), data: merged });
        const w = await call(a.server, "/v1/state", { method: "PUT", token, body: { blob, base_rev: rev } });
        if (!current()) return;
        if (w.status === 409) continue; // someone synced meanwhile: merge again
        if (w.status === 401) throw kicked();
        if (w.status !== 200) throw fail(w);
        rev = w.data.rev;
      }
      mutate((s) => Object.assign(s.settings.account, { rev, base: merged, lastSync: Date.now() }));
      return;
    }
    throw new Error("Another device keeps changing things. Try again in a moment.");
  } catch (e) {
    if (current()) setStatus({ error: e.message });
    throw e;
  } finally {
    setStatus({ busy: false });
  }
}

/** Push soon after anything syncable changes; pull when the app comes back into view. */
export function startAutoSync() {
  const quiet = () => syncNow().catch(() => {});
  // Not a debounce: playback saves progress every few seconds and would postpone it forever.
  let timer = null;
  subscribeApp(() => {
    if (timer || !isSignedIn()) return;
    timer = setTimeout(() => {
      timer = null;
      const a = cfg();
      // Queue even if a sync is running: a change made during it isn't in what it uploads.
      if (a.token && a.auto && !eq(extract(getApp()), a.base)) quiet();
    }, 10_000);
  });
  document.addEventListener("visibilitychange", () => {
    if (cfg().auto && isSignedIn()) quiet();
  });
  window.addEventListener("focus", () => cfg().auto && isSignedIn() && quiet());
  if (isSignedIn() && cfg().auto) quiet();
}

/** For closing the app: push what changed, but never hang. */
export async function syncBeforeExit(ms = 3000) {
  if (!isSignedIn() || !cfg().auto) return;
  await Promise.race([syncNow().catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
}
