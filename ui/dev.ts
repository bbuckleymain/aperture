// Dev server: serves ui/dist and stands in for the Rust `http_fetch` command
// so the UI can talk to real addons from a plain browser.
import { join } from "node:path";

const dist = join(import.meta.dir, "dist");
let seedCache: { t: number; v: any } | null = null;
const port = Number(process.env.PORT ?? 5173);

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/__fetch" && req.method === "POST") {
      const r = await req.json();
      if (!/^https?:\/\//.test(r.url)) return Response.json({ error: "bad url" }, { status: 400 });
      try {
        const res = await fetch(r.url, {
          method: r.method ?? "GET",
          headers: r.headers ?? {},
          body: r.body ?? undefined,
          signal: AbortSignal.timeout(r.timeout_ms ?? 15000),
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        return Response.json({ status: res.status, headers, body: await res.text() });
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 502 });
      }
    }
    if (url.pathname === "/__seed") {
      // Cached so repeated captures don't wait on the live catalogs.
      if (!seedCache || Date.now() - seedCache.t > 300_000) seedCache = { t: Date.now(), v: await demoState() };
      return Response.json(seedCache.v);
    }
    let p = url.pathname === "/" ? "/index.html" : url.pathname;
    if (p.includes("..")) return new Response("no", { status: 400 });
    const file = Bun.file(join(dist, p));
    const h = { "Cache-Control": "no-store" };
    return (await file.exists()) ? new Response(file, { headers: h }) : new Response(Bun.file(join(dist, "index.html")), { headers: h });
  },
});
console.log(`Aperture UI (browser dev mode) on http://localhost:${port}`);

// `?seed=demo` fills a fresh browser profile with a library, shelves and progress built from
// live catalogs, so screenshots show real posters. Addons come from the file named by
// APERTURE_DEV_ADDONS (one manifest URL per line, kept outside the repo); Cinemeta otherwise.
async function demoState() {
  const urls = process.env.APERTURE_DEV_ADDONS
    ? (await Bun.file(process.env.APERTURE_DEV_ADDONS).text()).split("\n").map((l) => l.trim()).filter(Boolean)
    : ["https://v3-cinemeta.strem.io/manifest.json"];
  const addons: any[] = [];
  for (const url of urls) {
    try {
      addons.push({ url, manifest: await (await fetch(url)).json() });
    } catch {}
  }
  const base = (u: string) => u.replace(/\/manifest\.json.*$/, "");
  const grab = async (type: string) => {
    for (const a of addons) {
      for (const c of a.manifest.catalogs || []) {
        const required = (c.extra || []).some((e: any) => e.isRequired);
        if (c.type !== type || required) continue;
        try {
          const j = await (await fetch(`${base(a.url)}/catalog/${type}/${encodeURIComponent(c.id)}.json`)).json();
          if (j.metas?.length) return j.metas as any[];
        } catch {}
      }
    }
    return [] as any[];
  };
  const movies = (await grab("movie")).slice(0, 40);
  const series = (await grab("series")).slice(0, 20);
  const snap = (m: any) => ({ type: m.type, id: m.id, name: m.name, year: m.releaseInfo || m.year || "", poster: m.poster, background: m.background, addedAt: Date.now() - Math.random() * 1e9 });
  const key = (m: any) => `${m.type}:${m.id}`;
  const lib: Record<string, any> = {};
  const all = [...movies.slice(0, 14), ...series.slice(0, 6)];
  for (const m of all) lib[key(m)] = snap(m);
  const progress: Record<string, any> = {};
  movies.slice(14, 17).forEach((m: any, i: number) => {
    progress[`movie:${m.id}`] = { pos: 1500 + i * 1700, dur: 7200, t: Date.now() - i * 3600e3, meta: { ...snap(m), videoId: m.id, season: null, episode: null } };
    lib[key(m)] = snap(m);
  });
  const s0 = series[0];
  if (s0) progress[`series:${s0.id}:2:4`] = { pos: 900, dur: 2700, t: Date.now() - 5e5, meta: { ...snap(s0), videoId: `${s0.id}:2:4`, season: 2, episode: 4 } };
  return {
    v: 1,
    addons,
    library: lib,
    collections: [
      { id: "a1", name: "Weekend", color: 1, items: all.slice(0, 7).map(key), pinned: true, sort: "manual" },
      { id: "a2", name: "Date night", color: 5, items: all.slice(7, 11).map(key), pinned: true, sort: "manual" },
      { id: "a3", name: "Sci-fi", color: 3, items: all.slice(11, 17).map(key), pinned: false, sort: "recent" },
      { id: "a4", name: "Rewatch", color: 2, items: [], pinned: false, sort: "manual" },
    ],
    home: { order: [], hidden: [] },
    progress,
    watched: Object.fromEntries(movies.slice(0, 3).map((m: any) => [`movie:${m.id}`, Date.now()])),
  };
}
