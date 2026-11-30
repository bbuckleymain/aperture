import { useEffect, useMemo, useState } from "preact/hooks";
import { html, Icon, itemKey } from "../util.js";
import { useApp } from "../store.js";
import { Button, Empty, PosterCard, ResumeCard, Shelf, hueVar } from "../components.js";
import { browsableCatalogs, fetchCatalog, labelFor, CINEMETA, fetchManifest, normalizeUrl } from "../addons.js";
import * as A from "../actions.js";
import { mutate, toast } from "../store.js";
import { go, detailHref } from "../router.js";
import { play } from "../session.js";

export function useCatalogs(addons, cats, enabledKeys) {
  const [data, setData] = useState({});
  const sig = enabledKeys.join("|") + "#" + addons.map((a) => a.url).join("|");
  useEffect(() => {
    let live = true;
    for (const cat of cats.filter((c) => enabledKeys.includes(c.key))) {
      setData((d) => (d[cat.key]?.items ? d : { ...d, [cat.key]: { loading: true } }));
      fetchCatalog(addons, cat)
        .then((items) => live && setData((d) => ({ ...d, [cat.key]: { items: items.slice(0, 30) } })))
        .catch((e) => live && setData((d) => ({ ...d, [cat.key]: { error: `${cat.addonName} didn't answer (${e.message}).` } })));
    }
    return () => {
      live = false;
    };
  }, [sig]);
  return data;
}

export async function addAddon(url) {
  const manifestUrl = normalizeUrl(url);
  if (getAddons().some((a) => a.url === manifestUrl)) throw new Error("That addon is already installed");
  const manifest = await fetchManifest(manifestUrl);
  mutate((s) => s.addons.push({ url: manifestUrl, manifest }));
  return manifest;
}
const getAddons = () => window.__apertureAddons || [];

function Onboarding() {
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  const run = async (u) => {
    setBusy(true);
    setErr("");
    try {
      const m = await addAddon(u);
      toast(`Added ${m.name}`);
    } catch (e) {
      setErr(e.message);
    }
    setBusy(false);
  };
  return html`<div class="page">
    <${Empty} icon="film" title="Stock your first shelf">
      <p>Aperture shows what your Stremio addons offer. Add one to fill Home with catalogs.</p>
      <div class="onboard-actions">
        <${Button} variant="primary" icon="plus" disabled=${busy} onClick=${() => run(CINEMETA)}>Add Cinemeta</${Button}>
        <span class="muted">Public movie and series catalog from the Stremio team</span>
      </div>
      <form class="inline-form" onSubmit=${(e) => (e.preventDefault(), url.trim() && run(url))}>
        <input placeholder="Or paste any addon URL (https://… or stremio://…)" value=${url} onInput=${(e) => setUrl(e.target.value)} aria-label="Addon URL" />
        <${Button} type="submit" disabled=${busy || !url.trim()}>Install</${Button}>
      </form>
      ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
      <p class="muted small">Streams need an addon that provides them. Aperture plays direct links only, not torrents.</p>
    </${Empty}>
  </div>`;
}

function Featured({ item }) {
  if (!item) return null;
  const isMovie = item.type === "movie";
  const go_ = (play) => go(detailHref(item.type, item.id, play && isMovie ? "v=" + encodeURIComponent(item.id) : ""));
  return html`<section class="featured" aria-label="Tonight's pick">
    <img class="featured-bg" src=${item.background} alt="" />
    <div class="featured-scrim"></div>
    <div class="featured-body">
      ${item.logo ? html`<img class="featured-logo" src=${item.logo} alt=${item.name} />` : html`<h2 class="featured-title">${item.name}</h2>`}
      <div class="featured-meta">${[item.year || item.releaseInfo, item.runtime, item.imdbRating ? `IMDb ${item.imdbRating}` : null, ...(item.genres || []).slice(0, 2)].filter(Boolean).join("  ·  ")}</div>
      ${item.description ? html`<p class="featured-desc">${item.description}</p>` : null}
      <div class="featured-actions">
        <${Button} variant="primary" icon="play" onClick=${() => go_(true)}>${isMovie ? "Play" : "Open"}</${Button}>
        <${Button} onClick=${() => go_(false)}>More info</${Button}>
      </div>
    </div>
  </section>`;
}

export function Home() {
  const app = useApp();
  window.__apertureAddons = app.addons;
  const [arrange, setArrange] = useState(false);

  const cats = useMemo(() => browsableCatalogs(app.addons), [app.addons]);
  const pinned = app.collections.filter((c) => c.pinned);
  const resume = A.continueWatching();

  const natural = ["continue", ...pinned.map((c) => "col:" + c.id), ...cats.map((c) => c.key)];
  const order = A.applyOrder(natural);
  const hidden = app.home.hidden;
  const visible = order.filter((k) => !hidden.includes(k));
  const data = useCatalogs(app.addons, cats, visible);

  if (app.addons.length === 0 && app.collections.length === 0 && resume.length === 0) return html`<${Onboarding} />`;

  const move = (key, dir) => {
    const i = order.indexOf(key);
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    const next = order.slice();
    [next[i], next[j]] = [next[j], next[i]];
    A.setHomeOrder(next);
  };
  const arrangeFor = (key) => {
    if (!arrange) return null;
    const vi = visible.indexOf(key);
    // Moving swaps with the next *visible* shelf, so hidden ones don't swallow clicks.
    const step = (dir) => {
      const target = visible[vi + dir];
      if (!target) return;
      const next = order.slice();
      const a = next.indexOf(key), b = next.indexOf(target);
      [next[a], next[b]] = [next[b], next[a]];
      A.setHomeOrder(next);
    };
    return { first: vi === 0, last: vi === visible.length - 1, up: () => step(-1), down: () => step(1), hide: () => A.toggleHomeHidden(key) };
  };

  // Tonight's pick: the first title in your shelves that has real artwork to show.
  const feature = visible
    .filter((k) => !k.startsWith("col:") && k !== "continue")
    .flatMap((k) => data[k]?.items || [])
    .find((m) => m.background && m.name);

  const renderShelf = (key) => {
    if (key === "continue") {
      if (!resume.length && !arrange) return null;
      return html`<${Shelf} key=${key} shelfKey=${key} title="Continue watching" kind="wide" arrange=${arrangeFor(key)} empty="Nothing in progress. Start a film and it waits here.">
        ${resume.map(
          (p) => html`<${ResumeCard} key=${p.meta.type + p.meta.videoId} p=${p}
            onResume=${() => (p.meta.lastStream ? play({ ...p.meta, stream: p.meta.lastStream, resumeAt: p.pos }) : go(detailHref(p.meta.type, p.meta.id, "v=" + encodeURIComponent(p.meta.videoId))))}
            onDismiss=${() => A.clearProgress(p.meta.type, p.meta.videoId)} />`,
        )}
      </${Shelf}>`;
    }
    if (key.startsWith("col:")) {
      const c = pinned.find((x) => "col:" + x.id === key);
      if (!c) return null;
      return html`<${Shelf} key=${key} shelfKey=${key} title=${c.name} hue=${c.color} count=${c.items.length} seeAll=${"#/shelf/" + c.id} arrange=${arrangeFor(key)}
        empty="Empty shelf. Drag a poster onto its tab in the sidebar." drop=${(d) => (A.shelve(d, c.id), toast(`Shelved ${d.name} on ${c.name}`))}>
        ${c.items.slice(0, 30).map((k) => app.library[k] && html`<${PosterCard} key=${k} item=${app.library[k]} />`)}
      </${Shelf}>`;
    }
    const cat = cats.find((c) => c.key === key);
    if (!cat) return null;
    const d = data[key] || { loading: true };
    return html`<${Shelf} key=${key} shelfKey=${key} title=${labelFor(cat, cats)} loading=${d.loading} error=${d.error} arrange=${arrangeFor(key)}
      seeAll=${"#/discover?cat=" + encodeURIComponent(key)} empty="This catalog is empty right now.">
      ${(d.items || []).map((m) => html`<${PosterCard} key=${itemKey(m)} item=${m} />`)}
    </${Shelf}>`;
  };

  const hiddenKeys = order.filter((k) => hidden.includes(k));
  const nameOf = (k) => (k === "continue" ? "Continue watching" : k.startsWith("col:") ? app.collections.find((c) => "col:" + c.id === k)?.name : (() => { const c = cats.find((x) => x.key === k); return c ? labelFor(c, cats) : null; })());

  return html`<div class="page home">
    <div class="page-head">
      <h1>Home</h1>
      <span class="grow"></span>
      <${Button} icon=${arrange ? "check" : "settings"} onClick=${() => setArrange(!arrange)} aria-pressed=${arrange}>${arrange ? "Done" : "Arrange rows"}</${Button}>
    </div>
    ${!arrange ? html`<${Featured} item=${feature} />` : null}
    ${arrange ? html`<p class="hint">Move rows with the arrows and hide the ones you don't want. Pin your own shelves to Home from their page.</p>` : null}
    ${visible.map(renderShelf)}
    ${arrange && hiddenKeys.length
      ? html`<div class="hidden-tray"><h3>Hidden</h3>
          ${hiddenKeys.map((k) => nameOf(k) && html`<button class="hidden-chip" key=${k} onClick=${() => A.toggleHomeHidden(k)}><${Icon} name="eye" size=${14} /> ${nameOf(k)}</button>`)}
        </div>`
      : null}
  </div>`;
}
