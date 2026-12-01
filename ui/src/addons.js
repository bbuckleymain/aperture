// Stremio addon protocol client: manifest, catalog, meta, stream, subtitles.
import { httpJson } from "./bridge.js";

export const CINEMETA = "https://v3-cinemeta.strem.io/manifest.json";

export function normalizeUrl(input) {
  let u = input.trim().replace(/^stremio:\/\//i, "https://");
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  u = u.split("#")[0];
  // Keep a query (some addons put their token there) after the path, not inside it.
  const qi = u.indexOf("?");
  const query = qi >= 0 ? u.slice(qi) : "";
  let path = (qi >= 0 ? u.slice(0, qi) : u).replace(/\/+$/, "");
  if (!/\/manifest\.json$/i.test(path)) path += "/manifest.json";
  return path + query;
}

export const baseOf = (manifestUrl) => manifestUrl.replace(/\/manifest\.json.*$/i, "");

const cache = new Map();
async function getJson(url, ttl = 5 * 60_000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const v = await httpJson({ url, timeout: 20000 });
  cache.set(url, { t: Date.now(), v });
  return v;
}
export const clearAddonCache = () => cache.clear();

export async function fetchManifest(url) {
  const m = await httpJson({ url: normalizeUrl(url), timeout: 15000 });
  if (!m || typeof m !== "object" || !m.id || !m.name || !Array.isArray(m.resources)) {
    throw new Error("That URL is not a Stremio addon manifest");
  }
  return m;
}

function resourcesOf(m) {
  return (m.resources || []).map((r) =>
    typeof r === "string"
      ? { name: r, types: m.types || [], idPrefixes: m.idPrefixes || [] }
      : { name: r.name, types: r.types || m.types || [], idPrefixes: r.idPrefixes || m.idPrefixes || [] },
  );
}

export function supports(addon, resource, type, id) {
  const r = resourcesOf(addon.manifest).find((x) => x.name === resource);
  if (!r) return false;
  if (type && r.types.length && !r.types.includes(type)) return false;
  if (id && r.idPrefixes.length && !r.idPrefixes.some((p) => String(id).startsWith(p))) return false;
  return true;
}

export function extraSegment(extra) {
  const parts = Object.entries(extra || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.length ? "/" + parts.join("&") : "";
}

const url = (addon, resource, type, id, extra) =>
  `${baseOf(addon.url)}/${resource}/${encodeURIComponent(type)}/${encodeURIComponent(id)}${extraSegment(extra)}.json`;

export function catalogsOf(addon) {
  return (addon.manifest.catalogs || []).map((c) => {
    const extra = c.extra || (c.extraSupported || []).map((name) => ({ name, isRequired: (c.extraRequired || []).includes(name) }));
    const required = extra.some((e) => e.isRequired) || (c.extraRequired || []).length > 0;
    const genreExtra = extra.find((e) => e.name === "genre");
    return {
      key: `${addon.url}|${c.type}|${c.id}`,
      addonUrl: addon.url,
      addonName: addon.manifest.name,
      type: c.type,
      id: c.id,
      name: c.name || c.id,
      browsable: !required,
      searchable: extra.some((e) => e.name === "search"),
      similar: extra.some((e) => e.name === "similar"),
      genres: genreExtra?.options || [],
      genreRequired: !!genreExtra?.isRequired,
      pageSize: 100,
    };
  });
}

export function browsableCatalogs(addons) {
  return addons.flatMap((a) => catalogsOf(a).filter((c) => c.browsable && supports(a, "catalog", c.type)));
}

export function labelFor(cat, all) {
  const typeLabel = { movie: "Movies", series: "Series", tv: "TV", channel: "Channels", anime: "Anime" }[cat.type] || cat.type;
  const sameName = all.filter((c) => c.name === cat.name && c.type !== cat.type).length;
  return sameName || !cat.name.toLowerCase().includes(typeLabel.toLowerCase()) ? `${cat.name} · ${typeLabel}` : cat.name;
}

const findAddon = (addons, u) => addons.find((a) => a.url === u);

export async function fetchCatalog(addons, cat, { skip = 0, genre = "", search = "" } = {}) {
  const addon = findAddon(addons, cat.addonUrl);
  if (!addon) throw new Error("Addon was removed");
  const extra = {};
  if (genre) extra.genre = genre;
  if (search) extra.search = search;
  if (skip) extra.skip = skip;
  const data = await getJson(url(addon, "catalog", cat.type, cat.id, extra));
  return (data.metas || []).filter((m) => m && m.id).map((m) => ({ ...m, type: m.type || cat.type }));
}

/** Titles like this one, from an addon that offers a "similar" catalog (AIOMetadata does). */
export async function fetchSimilar(addons, type, id) {
  for (const addon of addons) {
    const cat = catalogsOf(addon).find((c) => c.similar && c.type === type && supports(addon, "catalog", c.type));
    if (!cat) continue;
    try {
      const data = await getJson(url(addon, "catalog", cat.type, cat.id, { similar: id }));
      const metas = (data.metas || []).filter((m) => m && m.id && m.id !== id).map((m) => ({ ...m, type: m.type || type }));
      if (metas.length) return metas;
    } catch {
      /* try the next addon */
    }
  }
  return [];
}

export async function searchAll(addons, query) {
  const cats = addons.flatMap((a) => catalogsOf(a).filter((c) => c.searchable && supports(a, "catalog", c.type)));
  const results = await Promise.all(
    cats.map(async (cat) => {
      try {
        return { cat, items: await fetchCatalog(addons, cat, { search: query }) };
      } catch {
        return { cat, items: [] };
      }
    }),
  );
  return results.filter((r) => r.items.length);
}

export async function fetchMeta(addons, type, id) {
  const candidates = addons.filter((a) => supports(a, "meta", type, id));
  for (const addon of candidates) {
    try {
      const data = await getJson(url(addon, "meta", type, id, null));
      if (data.meta && data.meta.id) return { ...data.meta, type: data.meta.type || type };
    } catch {
      /* try the next addon */
    }
  }
  return null;
}

/** Calls onResult(addonName, streams|Error) as each addon answers. */
export function fetchStreams(addons, type, videoId, onResult) {
  const list = addons.filter((a) => supports(a, "stream", type, videoId));
  const jobs = list.map(async (addon) => {
    try {
      const data = await getJson(url(addon, "stream", type, videoId, null), 60_000);
      onResult(addon, (data.streams || []).map((s) => ({ ...s, addonUrl: addon.url, addonName: addon.manifest.name })));
    } catch (e) {
      onResult(addon, e instanceof Error ? e : new Error(String(e)));
    }
  });
  return { count: list.length, done: Promise.all(jobs) };
}

export async function fetchSubtitles(addons, type, videoId) {
  const list = addons.filter((a) => supports(a, "subtitles", type, videoId));
  const all = await Promise.all(
    list.map(async (a) => {
      try {
        const d = await getJson(url(a, "subtitles", type, videoId, null), 5 * 60_000);
        return (d.subtitles || []).map((s) => ({ ...s, addonName: a.manifest.name }));
      } catch {
        return [];
      }
    }),
  );
  return all.flat();
}

// ---- stream presentation ----

const BULLETS = /^[\s▫▪•●·◦■□▶►»\-–—]+/u;
const TAGS = [
  ["HDR10+", /hdr10\+/i], ["HDR", /\bhdr(10)?\b/i], ["Dolby Vision", /\b(dolby[ .]?vision|dv)\b/i],
  ["HEVC", /\b(hevc|x\.?265|h\.?265)\b/i], ["H.264", /\b(avc|x\.?264|h\.?264)\b/i], ["AV1", /\bav1\b/i],
  ["Atmos", /atmos/i], ["TrueHD", /truehd/i], ["DTS-HD", /dts[- .]?hd/i], ["DD+", /\b(ddp|dd\+|e-?ac-?3)\b/i],
  ["REMUX", /remux/i], ["BluRay", /\bblu-?ray\b/i], ["WEB-DL", /web[- .]?dl/i], ["WEBRip", /web[- .]?rip/i],
];
// Audio WebKit usually can't decode. No trailing \b: "DDP5.1" and "DD+" must match.
const HEAVY_AUDIO = /(^|[^a-z0-9])(ddp|dd\+|e-?ac-?3|dts|truehd|atmos)/i;

/** Reads what an addon says about a stream. Works for plain Stremio addons and for AIOStreams-style output. */
export function describeStream(s) {
  const hints = s.behaviorHints || {};
  const nameLines = String(s.name || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const descLines = String(s.description || s.title || "").split("\n").map((l) => l.replace(BULLETS, "").trim()).filter(Boolean);
  const all = [s.name, s.title, s.description, hints.filename].filter(Boolean).join("\n");

  const q = all.match(/\b(2160p|4k|uhd|1440p|1080p|720p|480p|360p)\b/i);
  const quality = q ? (/^(4k|uhd)$/i.test(q[1]) ? "2160p" : q[1].toLowerCase()) : "";
  const cached = /\[(cached|\+|\u26A1)\]|\u26A1/i.test(all);
  const tags = TAGS.filter(([, re]) => re.test(all)).map(([label]) => label);
  // "HDR" and "HDR10+" both match; keep the more specific one.
  const shownTags = tags.filter((t) => !(t === "HDR" && tags.includes("HDR10+"))).slice(0, 5);

  // Provider: a "[TB] StremThru Torz" style line, else the addon's name.
  const provLine = descLines.find((l) => /^\[[A-Za-z0-9+]{1,4}\]/.test(l));
  const provider = provLine ? provLine.replace(/^\[[^\]]+\]\s*/, "") : s.addonName || "";
  const langLine = descLines.find((l) => /^languages?:/i.test(l));
  const langs = langLine ? langLine.replace(/^languages?:\s*/i, "") : "";

  const filename = hints.filename || "";
  const clean = (f) => f.replace(/\.(mkv|mp4|avi|m4v|webm|ts)$/i, "").replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const infoLike = (l) => /^(web download|bluray|remux|dd|dts|aac|languages?:|\[)/i.test(l) || / · /.test(l);
  const title = filename ? clean(filename) : descLines.find((l) => !infoLike(l)) || nameLines.find((l) => !/^\d{3,4}p$|^\[/i.test(l)) || descLines[0] || "Stream";

  const url = s.url || "";
  const isHls = /\.m3u8(\?|$)/i.test(url);
  const webContainer = isHls || /\.(mp4|m4v|webm)(\?|$)/i.test(url) || /\.(mp4|m4v|webm)$/i.test(filename);
  const heavy = tags.includes("HEVC") || HEAVY_AUDIO.test(all) || tags.includes("Dolby Vision") || tags.includes("AV1");

  return {
    title,
    quality,
    size: hints.videoSize || null,
    tags: shownTags,
    cached,
    provider,
    langs,
    isHls,
    playable: !!url,
    torrent: !url && !!s.infoHash,
    external: !url && !!s.externalUrl,
    bingeGroup: hints.bingeGroup || "",
    // Whether the built-in (WebKit) player is likely to cope.
    webSafe: !!url && webContainer && !heavy && !hints.notWebReady,
  };
}

export const qualityRank = (q) => ({ "2160p": 5, "1440p": 4, "1080p": 3, "720p": 2, "480p": 1, "360p": 0 }[q] ?? -1);

/** Subtitles arrive as SRT or VTT. WebKit's <track> only reads VTT. */
export function srtToVtt(text) {
  const t = text.replace(/^\uFEFF/, "").replace(/\r+\n/g, "\n").replace(/\r/g, "\n");
  if (/^WEBVTT/.test(t)) return t;
  return "WEBVTT\n\n" + t.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
}
