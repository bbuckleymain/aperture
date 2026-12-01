// Simkl sync: device/PIN login, pull history/watchlist, push watched, scrobble.
// You need a Simkl "client id": create an app at https://simkl.com/settings/developer
import { httpJson } from "./bridge.js";
import { getApp, mutate } from "./store.js";
import { parseVideoId } from "./util.js";

const API = "https://api.simkl.com";

const cfg = () => getApp().settings.simkl;
export const isLinked = () => !!cfg().token && !!cfg().clientId;

function headers(withAuth = true) {
  const s = cfg();
  const h = { "Content-Type": "application/json", "simkl-api-key": s.clientId };
  if (withAuth && s.token) h.Authorization = `Bearer ${s.token}`;
  return h;
}

async function call(path, { method = "GET", body, auth = true } = {}) {
  return httpJson({
    url: API + path,
    method,
    headers: headers(auth),
    body: body ? JSON.stringify(body) : undefined,
    timeout: 25000,
  });
}

// ---- login ----
// Two flows, depending on how the Simkl app was created:
//  - OAuth 2.0 ("AUTH V2") apps: RFC 8628 device flow, POST /oauth2/device then poll POST /oauth2/token.
//  - Older apps: GET /oauth/pin then poll GET /oauth/pin/:code.
// V2 is tried first; older apps fall back to the PIN flow.

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
// AUTH V2 grants read-only access unless write is asked for by name, and says nothing about it
// until the first upload fails with 403 insufficient_scope.
const SCOPE = "media:read media:write";

/** Whether a token response's `scope` allows uploads. Older (non-V2) responses don't say: assume yes. */
export const grantsWrite = (scope) => scope == null || /(^|\s|,)media:write(\s|,|$)/.test(String(scope));

/** Simkl refused because the login is read-only (connected before Aperture asked for write access). */
export const isReadOnlyError = (e) => e?.status === 403 && /insufficient_scope/.test(String(e?.body || ""));

/** What to do with a failed /oauth2/token poll: keep "waiting", "slow_down", or "stop". */
export function deviceTokenStep(body) {
  let error = "";
  try {
    error = JSON.parse(body || "{}").error || "";
  } catch {
    /* not JSON: treat as transient */
  }
  if (error === "authorization_pending" || !error) return "waiting";
  if (error === "slow_down") return "slow_down";
  return "stop"; // expired_token, access_denied, invalid_grant, ...
}

export async function startPin(clientId) {
  try {
    const r = await httpJson({
      url: `${API}/oauth2/device`,
      method: "POST",
      headers: { "Content-Type": "application/json", "simkl-api-key": clientId },
      body: JSON.stringify({ client_id: clientId, scope: SCOPE }),
    });
    if (r.user_code && r.device_code) {
      return {
        mode: "device",
        user_code: r.user_code,
        device_code: r.device_code,
        verification_url: r.verification_uri || "https://simkl.com/pin",
        open_url: r.verification_uri_complete || r.verification_uri || "https://simkl.com/pin",
        expires_in: r.expires_in,
        interval: r.interval,
      };
    }
  } catch {
    /* not an OAuth 2.0 app (or V2 unavailable): try the PIN flow */
  }
  const r = await httpJson({
    url: `${API}/oauth/pin?client_id=${encodeURIComponent(clientId)}`,
    headers: { "simkl-api-key": clientId },
  });
  if (!r.user_code) throw new Error("Simkl did not return a code. Check the client ID.");
  return { mode: "pin", ...r, open_url: r.verification_url }; // {user_code, verification_url, expires_in, interval}
}

async function pollOnce(clientId, pin) {
  if (pin.mode === "device") {
    try {
      const r = await httpJson({
        url: `${API}/oauth2/token`,
        method: "POST",
        headers: { "Content-Type": "application/json", "simkl-api-key": clientId },
        body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code: pin.device_code, client_id: clientId }),
      });
      return r.access_token ? { token: r.access_token, scope: r.scope } : { step: "waiting" };
    } catch (e) {
      return { step: e.status ? deviceTokenStep(e.body) : "waiting" };
    }
  }
  try {
    const r = await httpJson({
      url: `${API}/oauth/pin/${encodeURIComponent(pin.user_code)}?client_id=${encodeURIComponent(clientId)}`,
      headers: { "simkl-api-key": clientId },
    });
    return r.result === "OK" && r.access_token ? { token: r.access_token } : { step: "waiting" };
  } catch {
    return { step: "waiting" }; // transient network errors are normal
  }
}

/** Resolves with the token, or null if the code expired, was denied, or `signal.aborted`. */
export async function waitForPin(clientId, pin, signal) {
  const deadline = Date.now() + (pin.expires_in || 900) * 1000;
  let every = Math.max(3, pin.interval || 5) * 1000;
  while (Date.now() < deadline && !signal?.aborted) {
    await new Promise((r) => setTimeout(r, every));
    if (signal?.aborted) return null;
    const r = await pollOnce(clientId, pin);
    if (r.token && !grantsWrite(r.scope)) throw new Error("Simkl only allowed reading, so Aperture couldn't upload what you watch. Connect again and allow access.");
    if (r.token) return r.token;
    if (r.step === "slow_down") every += 5000;
    if (r.step === "stop") return null;
  }
  return null;
}

export async function saveLogin(clientId, token) {
  mutate((s) => {
    s.settings.simkl.clientId = clientId;
    s.settings.simkl.token = token;
  });
  queueLibrary(); // titles added while disconnected (or read-only) reach Simkl on the next flush
  try {
    const me = await call("/users/settings", { method: "POST", body: {} });
    mutate((s) => (s.settings.simkl.user = me?.user?.name || ""));
  } catch {
    /* name is cosmetic */
  }
}

/** Sign in again without losing anything: the upload queue and last sync time stay. */
export function reconnect() {
  mutate((s) => {
    s.settings.simkl.token = "";
    s.settings.simkl.user = "";
  });
}

export function logout() {
  mutate((s) => {
    s.settings.simkl.token = "";
    s.settings.simkl.user = "";
    s.settings.simkl.pending = [];
  });
}

// ---- push (queue + flush) ----

function toOp(op, type, videoId) {
  const p = parseVideoId(videoId);
  return { op, type, id: p.id, season: p.season, episode: p.episode };
}

export function queueWatched(add, type, videoId) {
  if (!isLinked() || !/^tt\d+/.test(parseVideoId(videoId).id)) return;
  mutate((s) => {
    const q = s.settings.simkl.pending;
    // A later op for the same thing replaces an earlier one.
    // `at` is when it happened, so a queue flushed later still records the right watch time.
    const next = { ...toOp(add ? "add" : "remove", type, videoId), at: Date.now() };
    const same = (o) => isHistoryOp(o) && o.type === next.type && o.id === next.id && o.season === next.season && o.episode === next.episode;
    s.settings.simkl.pending = [...(q || []).filter((o) => !same(o)), next];
  });
}

const isHistoryOp = (o) => o.op === "add" || o.op === "remove";
const isListOp = (o) => o.op === "list" || o.op === "unlist";

// ---- library <-> Simkl lists ----
// Adding a title to the library puts it on Simkl's Plan to Watch; removing it takes it off again.
// Both go through the queue, so they survive being offline or a login that can't write yet.

/** Simkl ids for a title id: "tt1" -> {imdb}, "kitsu:12" -> {kitsu: "12"}. Null when Simkl can't know it. */
export function simklIds(id) {
  const s = String(id || "");
  if (/^tt\d+$/.test(s)) return { imdb: s };
  const m = s.match(/^(kitsu|mal|anilist|anidb|tmdb):(\d+)$/);
  return m ? { [m[1]]: m[2] } : null;
}

export function queueListed(on, type, id) {
  if (!isLinked() || !simklIds(id) || (type !== "movie" && type !== "series")) return;
  mutate((s) => {
    const q = s.settings.simkl.pending || [];
    const same = (o) => isListOp(o) && o.type === type && o.id === id;
    s.settings.simkl.pending = [...q.filter((o) => !same(o)), { op: on ? "list" : "unlist", type, id, season: null, episode: null, at: Date.now() }];
  });
}

/** After connecting: queue every library title, so Simkl gets the ones it's missing. */
export function queueLibrary() {
  for (const it of Object.values(getApp().library)) queueListed(true, it.type, it.id);
}

/** Put every library title Simkl doesn't track on Plan to Watch now. Returns how many were added. */
export async function sendLibrary() {
  lastListChange = { added: 0, removed: 0 };
  queueLibrary();
  await flushPending();
  return lastListChange.added;
}

/** Pure: Simkl's all-items -> "imdb:tt1" / "kitsu:12" -> the title's status there. */
export function listIndex(data) {
  const idx = new Map();
  for (const e of [...(data?.movies || []), ...(data?.shows || []), ...(data?.anime || [])]) {
    const ids = (e.movie || e.show || e.anime || {}).ids || {};
    for (const [k, v] of Object.entries(ids)) if (v != null && v !== "") idx.set(`${k}:${v}`, e.status);
  }
  return idx;
}
const statusOf = (idx, ids) => Object.entries(ids).map(([k, v]) => idx.get(`${k}:${v}`)).find(Boolean) || null;

/**
 * Pure: the list ops worth sending, given what Simkl already has.
 * Add only what Simkl doesn't track at all (so a watched show never goes back to Plan to Watch).
 * Remove only what is still on Plan to Watch: Simkl's only removal also deletes watch history,
 * so anything started or finished is left alone.
 */
export function buildListBodies(ops, idx) {
  const add = { movies: [], shows: [] };
  const remove = { movies: [], shows: [] };
  for (const o of ops) {
    const ids = simklIds(o.id);
    if (!ids) continue;
    const key = o.type === "movie" ? "movies" : "shows";
    const status = statusOf(idx, ids);
    if (o.op === "list" && !status) add[key].push({ to: "plantowatch", ids });
    if (o.op === "unlist" && status === "plantowatch") remove[key].push({ ids });
  }
  return { add, remove };
}

export function buildHistoryBodies(ops) {
  const bodies = { add: { movies: [], shows: [] }, remove: { movies: [], shows: [] } };
  const shows = { add: new Map(), remove: new Map() };
  for (const o of ops) {
    const b = bodies[o.op];
    if (!b) continue;
    const when = o.op === "add" && o.at ? { watched_at: new Date(o.at).toISOString() } : {};
    if (o.type === "movie") b.movies.push({ ...when, ids: { imdb: o.id } });
    else if (o.season != null) {
      const m = shows[o.op];
      if (!m.has(o.id)) m.set(o.id, new Map());
      const seasons = m.get(o.id);
      if (!seasons.has(o.season)) seasons.set(o.season, []);
      seasons.get(o.season).push({ number: o.episode, ...when });
    }
  }
  for (const op of ["add", "remove"]) {
    for (const [imdb, seasons] of shows[op]) {
      bodies[op].shows.push({
        ids: { imdb },
        seasons: [...seasons].map(([number, episodes]) => ({ number, episodes })),
      });
    }
  }
  return bodies;
}

const sameOp = (a, b) => a.op === b.op && a.type === b.type && a.id === b.id && a.season === b.season && a.episode === b.episode;

// Drop exactly the ops that were sent. Anything queued meanwhile stays, even if it replaced one of them.
function dropSent(sent) {
  if (!sent.length) return;
  mutate((s) => (s.settings.simkl.pending = (s.settings.simkl.pending || []).filter((o) => !sent.some((x) => sameOp(x, o)))));
}

let flushing = Promise.resolve();
/** What the last flush did to Simkl's lists: { added, removed }. */
export let lastListChange = { added: 0, removed: 0 };

/** Pushes the queue. Calls run one after another so the same ops are never sent twice. */
export function flushPending() {
  const run = flushing.catch(() => {}).then(flushOnce);
  flushing = run;
  return run;
}

async function flushOnce() {
  if (!isLinked()) return 0;
  const ops = [...(cfg().pending || [])];
  if (!ops.length) return 0;
  const send = async (path, body) => {
    if (body.movies.length || body.shows.length) await call(path, { method: "POST", body });
  };
  // Watched history first, so a title just finished counts as tracked when the lists are checked.
  // Each step is dropped as soon as it went through, so a later failure doesn't resend it.
  const history = ops.filter(isHistoryOp);
  if (history.length) {
    const bodies = buildHistoryBodies(history);
    await send("/sync/history", bodies.add);
    dropSent(history.filter((o) => o.op === "add"));
    await send("/sync/history/remove", bodies.remove);
    dropSent(history.filter((o) => o.op === "remove"));
  }
  const lists = ops.filter(isListOp);
  if (lists.length) {
    const bodies = buildListBodies(lists, listIndex(await call("/sync/all-items/")));
    await send("/sync/add-to-list", bodies.add);
    await send("/sync/history/remove", bodies.remove);
    dropSent(lists);
    const n = (b) => b.movies.length + b.shows.length;
    lastListChange = { added: n(bodies.add), removed: n(bodies.remove) };
  }
  return history.length + lists.length;
}

// ---- pull ----

const posterUrl = (p) => (p ? `https://simkl.in/posters/${p}_m.jpg` : "");

/** Returns a summary; merges into local state without deleting anything local. */
export async function pull() {
  const first = !cfg().lastSync;
  const startedAt = Date.now(); // anything that changes on Simkl while this runs is picked up next time
  const q = new URLSearchParams({ episode_watched_at: "yes", extended: "full" });
  if (!first) q.set("date_from", new Date(cfg().lastSync - 60_000).toISOString());
  const data = await call(`/sync/all-items/?${q}`);
  const summary = { movies: 0, episodes: 0, planned: 0, skipped: 0 };

  mutate((s) => {
    const watchlistId = "simkl-watchlist";
    const ensureShelf = () => {
      let c = s.collections.find((x) => x.id === watchlistId);
      if (!c) {
        c = { id: watchlistId, name: "Simkl watchlist", color: 3, items: [], pinned: false, sort: "recent" };
        s.collections.push(c);
      }
      return c;
    };
    const stamp = (v) => (v ? Date.parse(v) || Date.now() : Date.now());

    for (const entry of data?.movies || []) {
      const m = entry.movie || {};
      const imdb = m.ids?.imdb;
      if (!imdb) {
        summary.skipped++;
        continue;
      }
      if (entry.status === "completed") {
        const k = `movie:${imdb}`;
        if (!s.watched[k]) {
          s.watched[k] = stamp(entry.last_watched_at);
          dropStaleProgress(s, k);
          summary.movies++;
        }
      } else if (entry.status === "plantowatch") {
        const key = `movie:${imdb}`;
        s.library[key] ||= { type: "movie", id: imdb, name: m.title, year: m.year, poster: posterUrl(m.poster), addedAt: Date.now() };
        const c = ensureShelf();
        if (!c.items.includes(key)) {
          c.items.push(key);
          summary.planned++;
        }
      }
    }
    for (const entry of [...(data?.shows || []), ...(data?.anime || [])]) {
      const sh = entry.show || entry.anime || {};
      const imdb = sh.ids?.imdb;
      if (!imdb) {
        summary.skipped++;
        continue;
      }
      for (const season of entry.seasons || []) {
        for (const ep of season.episodes || []) {
          const k = `series:${imdb}:${season.number}:${ep.number}`;
          if (!s.watched[k]) {
            s.watched[k] = stamp(ep.watched_at);
            dropStaleProgress(s, k);
            summary.episodes++;
          }
        }
      }
      if (entry.status === "plantowatch") {
        const key = `series:${imdb}`;
        s.library[key] ||= { type: "series", id: imdb, name: sh.title, year: sh.year, poster: posterUrl(sh.poster), addedAt: Date.now() };
        const c = ensureShelf();
        if (!c.items.includes(key)) {
          c.items.push(key);
          summary.planned++;
        }
      }
    }
    s.settings.simkl.lastSync = startedAt;
  });
  return summary;
}

// Watched elsewhere after the last local position: it shouldn't stay in Continue watching.
function dropStaleProgress(s, k) {
  if (s.progress[k] && !(s.progress[k].t > s.watched[k])) delete s.progress[k];
}

export async function syncNow() {
  const pushed = await flushPending();
  const pulled = await pull();
  return { pushed, ...pulled };
}

// ---- scrobble ----

export function scrobbleBody(meta, progress) {
  const p = parseVideoId(meta.videoId);
  const pct = Math.max(0, Math.min(100, Math.round(progress * 10) / 10));
  if (meta.type === "movie") return { progress: pct, movie: { ids: { imdb: p.id } } };
  if (p.season == null) return null;
  return { progress: pct, show: { ids: { imdb: p.id } }, episode: { season: p.season, number: p.episode } };
}

/** action: start | pause | stop. Resolves true if Simkl accepted it. */
export async function scrobble(action, meta, progress) {
  if (!isLinked() || !cfg().autoScrobble) return false;
  if (!/^tt\d+/.test(parseVideoId(meta.videoId).id)) return false;
  const body = scrobbleBody(meta, progress);
  if (!body) return false;
  try {
    await call(`/scrobble/${action}`, { method: "POST", body });
    return true;
  } catch {
    return false;
  }
}

/**
 * Called when a title finishes, when the player closes and when the app quits.
 * "full" pushes then pulls; "push" only flushes the queue (fast, used on quit).
 */
export async function autoSync(mode = "full") {
  if (!isLinked() || !cfg().autoSync) return null;
  try {
    return mode === "push" ? { pushed: await flushPending() } : await syncNow();
  } catch (e) {
    console.warn("Simkl auto-sync failed; it will retry next time", e);
    return null;
  }
}
