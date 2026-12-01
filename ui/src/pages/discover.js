import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { html, itemKey } from "../util.js";
import { useApp } from "../store.js";
import { Button, Empty, PosterCard, Shelf, SkeletonCards } from "../components.js";
import { browsableCatalogs, fetchCatalog, labelFor, searchAll, catalogsOf } from "../addons.js";
import { go } from "../router.js";

export function Discover({ route }) {
  const app = useApp();
  const cats = useMemo(() => browsableCatalogs(app.addons), [app.addons]);
  const wanted = route.query.get("cat");
  const cat = cats.find((c) => c.key === wanted) || cats[0];
  const genre = route.query.get("genre") || "";

  const [items, setItems] = useState([]);
  const [state, setState] = useState("loading"); // loading | idle | end | error
  const [error, setError] = useState("");
  const sentinel = useRef();
  const token = useRef(0);

  const load = async (skip, reset) => {
    if (!cat) return;
    const my = ++token.current;
    setState("loading");
    try {
      const got = await fetchCatalog(app.addons, cat, { skip, genre });
      if (my !== token.current) return;
      setItems((prev) => {
        const base = reset ? [] : prev;
        const seen = new Set(base.map(itemKey));
        return [...base, ...got.filter((m) => !seen.has(itemKey(m)))];
      });
      setState(got.length === 0 ? "end" : "idle");
    } catch (e) {
      if (my !== token.current) return;
      setError(e.message);
      setState("error");
    }
  };

  useEffect(() => {
    setItems([]);
    setError("");
    load(0, true);
  }, [cat?.key, genre]);

  useEffect(() => {
    if (state !== "idle" || !sentinel.current) return;
    const io = new IntersectionObserver((es) => es[0].isIntersecting && load(items.length, false), { root: document.getElementById("main"), rootMargin: "600px" });
    io.observe(sentinel.current);
    return () => io.disconnect();
  }, [state, items.length]);

  if (!cats.length) return html`<div class="page"><${Empty} icon="compass" title="No catalogs yet"><p>Install an addon in Settings to browse its catalogs here.</p><${Button} variant="primary" onClick=${() => go("#/settings/addons")}>Open addon settings</${Button}></${Empty}></div>`;

  const types = [...new Set(cats.map((c) => c.type))];
  const pick = (patch) => {
    const q = new URLSearchParams({ cat: cat.key, ...(genre ? { genre } : {}), ...patch });
    if (!q.get("genre")) q.delete("genre");
    go("#/discover?" + q);
  };
  const changeType = (t) => {
    const first = cats.find((c) => c.type === t);
    if (first) go("#/discover?cat=" + encodeURIComponent(first.key));
  };

  return html`<div class="page">
    <div class="page-head"><h1>Discover</h1></div>
    <div class="filters">
      <div class="segmented" role="radiogroup" aria-label="Type">
        ${types.map((t) => html`<button role="radio" aria-checked=${cat.type === t} class=${cat.type === t ? "on" : ""} onClick=${() => changeType(t)}>${{ movie: "Movies", series: "Series", tv: "TV", channel: "Channels", anime: "Anime" }[t] || t}</button>`)}
      </div>
      <label class="select-wrap"><span class="sr">Catalog</span>
        <select value=${cat.key} onChange=${(e) => go("#/discover?cat=" + encodeURIComponent(e.target.value))}>
          ${cats.filter((c) => c.type === cat.type).map((c) => html`<option value=${c.key}>${labelFor(c, cats)}</option>`)}
        </select>
      </label>
      ${cat.genres.length
        ? html`<label class="select-wrap"><span class="sr">Genre</span>
            <select value=${genre} onChange=${(e) => pick({ genre: e.target.value })}>
              <option value="">All genres</option>
              ${cat.genres.map((g) => html`<option value=${g}>${g}</option>`)}
            </select></label>`
        : null}
    </div>
    <div class="grid" role="list">
      ${items.map((m) => html`<${PosterCard} key=${itemKey(m)} item=${m} />`)}
      ${state === "loading" ? html`<${SkeletonCards} n=${items.length ? 6 : 18} />` : null}
    </div>
    ${state === "error" ? html`<div class="note-row"><span class="error-text">${error}</span><${Button} icon="refresh" onClick=${() => load(items.length, items.length === 0)}>Retry</${Button}></div>` : null}
    ${state === "end" && items.length === 0 ? html`<${Empty} icon="search" title="Nothing here"><p>This catalog returned no titles${genre ? ` for ${genre}` : ""}.</p></${Empty}>` : null}
    <div ref=${sentinel} class="sentinel" aria-hidden="true"></div>
  </div>`;
}

export function Search({ route }) {
  const app = useApp();
  const q = (route.query.get("q") || "").trim();
  const [res, setRes] = useState(null);
  const token = useRef(0);

  useEffect(() => {
    const my = ++token.current;
    if (!q) return setRes(null);
    setRes(null);
    searchAll(app.addons, q).then((r) => my === token.current && setRes(r));
  }, [q, app.addons.length]);

  const hasSearchable = app.addons.some((a) => catalogsOf(a).some((c) => c.searchable));
  if (!q)
    return html`<div class="page"><div class="page-head"><h1>Search</h1></div><${Empty} icon="search" title="Search your addons"><p>Type a title in the search bar above, or press <kbd>/</kbd> to jump to it.</p></${Empty}></div>`;
  return html`<div class="page">
    <div class="page-head"><h1>Results for “${q}”</h1></div>
    ${!hasSearchable ? html`<${Empty} icon="search" title="No searchable addons"><p>None of your addons offer search. Cinemeta does.</p><${Button} onClick=${() => go("#/settings/addons")}>Manage addons</${Button}></${Empty}>` : null}
    ${hasSearchable && res === null ? html`<${Shelf} shelfKey="loading" title="Searching…" loading=${true} />` : null}
    ${res && res.length === 0 ? html`<${Empty} icon="search" title="No matches"><p>Nothing found for “${q}”. Try fewer words or another spelling.</p></${Empty}>` : null}
    ${(res || []).map(
      (r) => html`<${Shelf} key=${r.cat.key} shelfKey=${r.cat.key} title=${labelFor(r.cat, [r.cat])} count=${r.items.length}>
        ${r.items.slice(0, 40).map((m) => html`<${PosterCard} key=${itemKey(m)} item=${m} />`)}
      </${Shelf}>`,
    )}
  </div>`;
}
