// One-off imports from Stremio and Nuvio accounts: watch history, progress,
// library and (Stremio) addons. Passwords and tokens are used for the import
// and never stored. Nothing is overwritten: imports only fill gaps.
//
// Stremio: https://api.strem.io/api, JSON-RPC-ish ({authKey, ...} in, {result}|{error} out).
//   Series watched state is a bitfield "{anchorVideoId}:{anchorLength}:{base64(zlib)}" over the
//   show's video list in Cinemeta order (stremio-core, stremio-watched-bitfield).
// Nuvio: its official Supabase backend (https://api.nuvio.tv). Tables: watched_items,
//   watch_progress, library_items (NuvioMedia/self-host database/migrations). Times are ms.
import { httpJson } from "./bridge.js";
import { mutate } from "./store.js";
import { normalizeUrl } from "./addons.js";

const STREMIO = "https://api.strem.io/api";
const CINEMETA = "https://v3-cinemeta.strem.io";
const NUVIO = "https://api.nuvio.tv";
// Nuvio's public "anon" key: the same one every Nuvio client ships. It only identifies the app;
// your own sign-in decides what you can read.
const NUVIO_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzgxNTIxMzQ2LCJleHAiOjE5MzkyMDEzNDZ9.tmQaj682pwzehpqlgCDMnySOqiUvpgRbrE43T4VJpDI";

const stamp = (v) => (typeof v === "number" ? v : Date.parse(v || "")) || 0;
const typeOf = (t) => (t === "movie" ? "movie" : ["series", "tv", "show", "anime"].includes(t) ? "series" : null);
const message = (e) => {
  try {
    const b = JSON.parse(e.body || "{}");
    return b.error_description || b.msg || b.message || b.error?.message || e.message;
  } catch {
    return e.message;
  }
};

// ---------- Stremio watched bitfield ----------

const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Which of `videoIds` (Cinemeta order) a serialized Stremio watched field marks as watched.
 * Follows stremio-core: the anchor video pins the bits, so episodes added since still line up.
 * Returns null when the anchor isn't in the list (bits can't be placed).
 */
export async function watchedFromBitfield(serialized, videoIds) {
  const parts = String(serialized || "").split(":");
  if (parts.length < 3) return null;
  const data = parts.pop();
  const anchorLength = Number(parts.pop());
  const anchor = parts.join(":");
  const at = videoIds.indexOf(anchor);
  if (at < 0 || !Number.isFinite(anchorLength)) return null;
  const bytes = await inflate(fromB64(data));
  const offset = anchorLength - at - 1;
  const out = [];
  for (let i = 0; i < videoIds.length; i++) {
    const j = i + offset;
    if (j >= 0 && j < bytes.length * 8 && (bytes[j >> 3] >> (j & 7)) & 1) out.push(videoIds[i]);
  }
  return out;
}

// ---------- Stremio ----------

async function stremio(method, body) {
  const r = await httpJson({ url: `${STREMIO}/${method}`, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), timeout: 30000 });
  if (r?.error) throw new Error(r.error.wrongPass ? "Wrong email or password." : r.error.message || "Stremio refused the request");
  return r?.result;
}

export async function stremioLogin(email, password) {
  const r = await stremio("login", { type: "Login", email, password, facebook: false });
  if (!r?.authKey) throw new Error("Stremio did not sign you in");
  return r.authKey;
}

/** Ordered video ids per series from Cinemeta, 100 shows per request. */
async function cinemetaVideoIds(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      const r = await httpJson({ url: `${CINEMETA}/catalog/series/video-ids/imdbIds=${batch.join(",")}.json`, timeout: 30000 });
      for (const m of r?.metasDetailed || []) if (m?.id) out[m.id] = (m.videos || []).map((v) => (typeof v === "string" ? v : v.id));
    } catch {
      /* those shows fall back to "couldn't place" */
    }
  }
  return out;
}

export async function fetchStremio(authKey) {
  const [items, addons] = await Promise.all([
    stremio("datastoreGet", { authKey, collection: "libraryItem", ids: [], all: true }),
    stremio("addonCollectionGet", { authKey, update: true }).then((r) => r?.addons || []),
  ]);
  const series = [...new Set((items || []).filter((x) => x.type === "series" && x.state?.watched && /^tt\d+$/.test(x._id)).map((x) => x._id))];
  const videos = await cinemetaVideoIds(series);
  return planStremio(items || [], addons, videos);
}

/** Pure: Stremio library items + addon collection -> an import plan. */
export async function planStremio(items, addons, videosById) {
  const plan = emptyPlan();
  for (const it of items) {
    const type = typeOf(it.type);
    const id = it._id;
    if (!type || !id) continue;
    const st = it.state || {};
    const when = stamp(st.lastWatched) || stamp(it._mtime) || Date.now();
    const seen = new Set();

    if (type === "movie") {
      if ((st.flaggedWatched || 0) > 0 || (st.timesWatched || 0) > 0) {
        plan.watched[`movie:${id}`] = when;
        seen.add(id);
      }
    } else if (st.watched) {
      const vids = videosById[id];
      const done = vids ? await watchedFromBitfield(st.watched, vids).catch(() => null) : null;
      if (done) for (const v of done) (plan.watched[`series:${v}`] = when), seen.add(v);
      else plan.skipped++;
    }

    const videoId = st.video_id || (type === "movie" ? id : "");
    if (videoId && st.timeOffset > 0 && st.duration > 0 && !seen.has(videoId)) {
      const ep = videoId.split(":");
      plan.progress[`${type}:${videoId}`] = {
        pos: st.timeOffset / 1000,
        dur: st.duration / 1000,
        t: when,
        meta: { type, id, videoId, name: it.name || id, poster: it.poster || "", background: "", year: "", season: ep.length >= 3 ? +ep.at(-2) : null, episode: ep.length >= 3 ? +ep.at(-1) : null },
      };
    }
    if (!it.removed && !it.temp) plan.library.push({ type, id, name: it.name || id, year: "", poster: it.poster || "", background: "", addedAt: stamp(it._ctime) || Date.now() });
  }
  for (const a of addons || []) {
    if (!a?.transportUrl || !a.manifest) continue;
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(a.transportUrl);
    if (local) continue; // Stremio's own "Local files" addon only works inside Stremio
    plan.addons.push({ url: normalizeUrl(a.transportUrl), manifest: a.manifest, official: !!a.flags?.official });
  }
  return plan;
}

// ---------- Nuvio ----------

async function nuvio(path, { token, body } = {}) {
  try {
    return await httpJson({
      url: NUVIO + path,
      method: "POST",
      headers: { apikey: NUVIO_ANON, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
      timeout: 30000,
    });
  } catch (e) {
    throw new Error(message(e));
  }
}

export async function nuvioLogin(email, password) {
  const r = await nuvio("/auth/v1/token?grant_type=password", { body: { email, password } });
  if (!r?.access_token) throw new Error("Nuvio did not sign you in");
  return r.access_token;
}

/** [{index, name}] */
export async function nuvioProfiles(token) {
  const rows = await nuvio("/rest/v1/rpc/sync_pull_profiles", { token });
  return (rows || []).map((p) => ({ index: p.profile_index, name: p.name || `Profile ${p.profile_index}` })).sort((a, b) => a.index - b.index);
}

export async function fetchNuvio(token, profile = 1) {
  const p = { p_profile_id: profile };
  const [watched, progress] = await Promise.all([
    nuvio("/rest/v1/rpc/sync_pull_watched_items", { token, body: { ...p, p_page: 1, p_page_size: 100000 } }),
    nuvio("/rest/v1/rpc/sync_pull_watch_progress", { token, body: p }),
  ]);
  const library = [];
  for (let offset = 0; offset < 20000; offset += 500) {
    const page = await nuvio("/rest/v1/rpc/sync_pull_library", { token, body: { ...p, p_limit: 500, p_offset: offset } });
    library.push(...(page || []));
    if (!page || page.length < 500) break;
  }
  return planNuvio({ watched: watched || [], progress: progress || [], library });
}

/** Pure: Nuvio rows -> an import plan. */
export function planNuvio({ watched, progress, library }) {
  const plan = emptyPlan();
  const names = {};
  for (const l of library) names[l.content_id] = { name: l.name, poster: l.poster || "", background: l.background || "" };
  for (const w of watched) if (w.title && w.title !== w.content_id) names[w.content_id] ||= { name: w.title, poster: "", background: "" };

  for (const w of watched) {
    const type = typeOf(w.content_type);
    if (!type || !w.content_id) continue;
    if (type === "movie") plan.watched[`movie:${w.content_id}`] = stamp(w.watched_at) || Date.now();
    else if (w.season != null && w.episode != null) plan.watched[`series:${w.content_id}:${w.season}:${w.episode}`] = stamp(w.watched_at) || Date.now();
    else plan.skipped++;
  }
  for (const r of progress) {
    const type = typeOf(r.content_type);
    const videoId = r.video_id || r.content_id;
    if (!type || !videoId || !(r.position > 0) || !(r.duration > 0)) continue;
    const n = names[r.content_id] || {};
    plan.progress[`${type}:${videoId}`] = {
      pos: r.position / 1000,
      dur: r.duration / 1000,
      t: stamp(r.last_watched) || Date.now(),
      meta: { type, id: r.content_id, videoId, name: n.name || "", poster: n.poster || "", background: n.background || "", year: "", season: r.season ?? null, episode: r.episode ?? null },
    };
  }
  for (const l of library) {
    const type = typeOf(l.content_type);
    if (!type || !l.content_id) continue;
    plan.library.push({ type, id: l.content_id, name: l.name || l.content_id, year: l.release_info || "", poster: l.poster || "", background: l.background || "", addedAt: stamp(l.added_at) || Date.now() });
  }
  return plan;
}

// ---------- shared ----------

function emptyPlan() {
  return { watched: {}, progress: {}, library: [], addons: [], skipped: 0 };
}

/** Counts for the preview. */
export function describePlan(plan) {
  const keys = Object.keys(plan.watched);
  return {
    movies: keys.filter((k) => k.startsWith("movie:")).length,
    episodes: keys.filter((k) => k.startsWith("series:")).length,
    inProgress: Object.keys(plan.progress).length,
    library: plan.library.length,
    addons: plan.addons.length,
    skipped: plan.skipped,
  };
}

/** Progress entries from Nuvio carry no title; borrow it from Cinemeta (IMDb ids only). */
export async function fillMissingNames(plan, limit = 60) {
  const missing = Object.values(plan.progress).filter((p) => !p.meta.name && /^tt\d+$/.test(p.meta.id)).slice(0, limit);
  await Promise.all(
    missing.map(async (p) => {
      try {
        const r = await httpJson({ url: `${CINEMETA}/meta/${p.meta.type}/${p.meta.id}.json`, timeout: 15000 });
        const m = r?.meta || {};
        Object.assign(p.meta, { name: m.name || p.meta.id, poster: p.meta.poster || m.poster || "", background: p.meta.background || m.background || "", year: m.releaseInfo || m.year || "" });
      } catch {
        /* keep the id as its name */
      }
    }),
  );
  for (const p of Object.values(plan.progress)) p.meta.name ||= p.meta.id;
  return plan;
}

/**
 * Pure: merge a plan into app state. Never overwrites: watched only fills gaps, progress only
 * replaces older local progress, library and addons are only added.
 * opts: { history, library, addons: [urls to add] }
 */
export function mergePlan(s, plan, opts = {}) {
  const n = { watched: 0, progress: 0, library: 0, addons: 0 };
  if (opts.history !== false) {
    for (const [k, t] of Object.entries(plan.watched)) {
      if (s.watched[k]) continue;
      s.watched[k] = t;
      if (s.progress[k] && s.progress[k].t <= t) delete s.progress[k];
      n.watched++;
    }
    for (const [k, p] of Object.entries(plan.progress)) {
      if (s.watched[k] || (s.progress[k] && s.progress[k].t >= p.t)) continue;
      s.progress[k] = p;
      n.progress++;
    }
  }
  if (opts.library) {
    for (const it of plan.library) {
      const key = `${it.type}:${it.id}`;
      if (s.library[key]) continue;
      s.library[key] = it;
      n.library++;
    }
  }
  const want = new Set(opts.addons || []);
  for (const a of plan.addons) {
    if (!want.has(a.url) || s.addons.some((x) => x.url === a.url)) continue;
    s.addons.push({ url: a.url, manifest: a.manifest });
    n.addons++;
  }
  return n;
}

export function applyPlan(plan, opts) {
  let n;
  mutate((s) => (n = mergePlan(s, plan, opts)));
  return n;
}
