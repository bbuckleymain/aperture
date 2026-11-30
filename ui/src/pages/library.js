import { useMemo, useState } from "preact/hooks";
import { html, Icon, itemKey } from "../util.js";
import { useApp } from "../store.js";
import { Button, Empty, IconButton, PosterCard, Segmented, Switch, hueVar } from "../components.js";
import * as A from "../actions.js";
import { go, href } from "../router.js";

function sortItems(items, sort) {
  const a = items.slice();
  if (sort === "name") a.sort((x, y) => x.name.localeCompare(y.name));
  else if (sort === "year") a.sort((x, y) => String(y.year).localeCompare(String(x.year)));
  else if (sort === "recent") a.sort((x, y) => (y.addedAt || 0) - (x.addedAt || 0));
  return a;
}

export function Library() {
  const app = useApp();
  const [type, setType] = useState("all");
  const [sort, setSort] = useState("recent");
  const [only, setOnly] = useState("all"); // all | unshelved

  const shelved = useMemo(() => new Set(app.collections.flatMap((c) => c.items)), [app.collections]);
  const entries = Object.entries(app.library).map(([k, v]) => ({ ...v, _k: k }));
  const filtered = entries.filter((i) => (type === "all" || i.type === type) && (only === "all" || !shelved.has(i._k)));
  const items = sortItems(filtered, sort);
  const unshelvedCount = entries.filter((i) => !shelved.has(i._k)).length;

  return html`<div class="page">
    <div class="page-head"><h1>Library</h1><span class="muted">${entries.length} title${entries.length === 1 ? "" : "s"}</span></div>

    <div class="shelf-index" aria-label="Your shelves">
      ${app.collections.map((c) => html`<a class="index-tab" key=${c.id} style=${{ "--tab": hueVar(c.color) }} href=${href("shelf", c.id)}><span class="tab-chip"></span><span>${c.name}</span><b>${c.items.length}</b></a>`)}
      ${app.collections.length === 0 ? html`<span class="muted small">No shelves yet. Use the + beside Shelves in the sidebar.</span>` : null}
    </div>

    <div class="filters">
      <${Segmented} label="Type" value=${type} onChange=${setType} options=${[{ value: "all", label: "All" }, { value: "movie", label: "Movies" }, { value: "series", label: "Series" }]} />
      <${Segmented} label="Shelving" value=${only} onChange=${setOnly} options=${[{ value: "all", label: "Everything" }, { value: "unshelved", label: `Unshelved · ${unshelvedCount}` }]} />
      <label class="select-wrap"><span class="sr">Sort</span>
        <select value=${sort} onChange=${(e) => setSort(e.target.value)}>
          <option value="recent">Recently added</option><option value="name">Name</option><option value="year">Year</option>
        </select></label>
    </div>

    ${entries.length === 0
      ? html`<${Empty} icon="library" title="Your library is empty"><p>Tap the bookmark on any poster to keep it here, or drag it onto a shelf.</p><${Button} variant="primary" onClick=${() => go("#/discover")}>Browse Discover</${Button}></${Empty}>`
      : items.length === 0
        ? html`<${Empty} icon="check" title="Nothing matches"><p>${only === "unshelved" ? "Every title in this view is already on a shelf." : "No titles match these filters."}</p></${Empty}>`
        : html`<div class="grid" role="list">${items.map((i) => html`<${PosterCard} key=${i._k} item=${i} />`)}</div>`}
  </div>`;
}

export function Shelf({ id }) {
  const app = useApp();
  const col = app.collections.find((c) => c.id === id);
  const [name, setName] = useState(null);
  const [confirm, setConfirm] = useState(false);
  if (!col) return html`<div class="page"><${Empty} icon="folder" title="That shelf is gone"><${Button} onClick=${() => go("#/library")}>Back to Library</${Button}></${Empty}></div>`;

  const idx = app.collections.findIndex((c) => c.id === id);
  let items = col.items.map((k) => ({ ...app.library[k], _k: k })).filter((i) => i.id);
  if (col.sort !== "manual") items = sortItems(items, col.sort);
  const commit = () => {
    if (name != null && name.trim() && name.trim() !== col.name) A.updateCollection(id, { name: name.trim().slice(0, 40) });
    setName(null);
  };

  return html`<div class="page shelf-page" style=${{ "--tab": hueVar(col.color) }}>
    <h1 class="sr">${col.name}</h1>
    <header class="shelf-hero">
      <div class="shelf-hero-tab">
        <input class="name-input" value=${name ?? col.name} aria-label="Shelf name" maxlength="40"
          onInput=${(e) => setName(e.target.value)} onBlur=${commit}
          onKeyDown=${(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") { setName(null); e.target.blur(); } }} />
      </div>
      <div class="shelf-tools">
        <div class="swatches" role="radiogroup" aria-label="Shelf colour">
          ${[0, 1, 2, 3, 4, 5].map((n) => html`<button key=${n} role="radio" aria-checked=${col.color === n} aria-label=${"Colour " + (n + 1)} class=${"swatch" + (col.color === n ? " on" : "")} style=${{ background: hueVar(n) }} onClick=${() => A.updateCollection(id, { color: n })} />`)}
        </div>
        <label class="inline-switch"><${Switch} checked=${col.pinned} label="Show on Home" onChange=${(v) => A.updateCollection(id, { pinned: v })} /><span>Show on Home</span></label>
        <label class="select-wrap"><span class="sr">Order</span>
          <select value=${col.sort} onChange=${(e) => A.updateCollection(id, { sort: e.target.value })}>
            <option value="manual">My order</option><option value="recent">Recently added</option><option value="name">Name</option>
          </select></label>
        <${IconButton} icon="up" label="Move shelf up in sidebar" disabled=${idx === 0} onClick=${() => A.moveCollection(id, -1)} />
        <${IconButton} icon="down" label="Move shelf down in sidebar" disabled=${idx === app.collections.length - 1} onClick=${() => A.moveCollection(id, 1)} />
        ${confirm
          ? html`<${Button} variant="danger" icon="trash" onClick=${() => (A.deleteCollection(id), go("#/library"))} onBlur=${() => setConfirm(false)} autofocus>Delete shelf?</${Button}>`
          : html`<${IconButton} icon="trash" label="Delete shelf" onClick=${() => setConfirm(true)} />`}
      </div>
    </header>
    ${items.length === 0
      ? html`<${Empty} icon="folder" title="This shelf is empty"><p>Drag posters from anywhere onto <b>${col.name}</b> in the sidebar, or use the folder button on a poster.</p></${Empty}>`
      : html`<div class="grid" role="list">${items.map((i) => html`<${PosterCard} key=${i._k} item=${i} reorder=${col.sort === "manual"} shelfId=${id} onRemove=${() => A.unshelve(i._k, id)} />`)}</div>`}
    ${col.sort === "manual" && items.length > 1 ? html`<p class="hint">Drag posters to reorder. The × takes a title off this shelf and keeps it in your library.</p>` : null}
  </div>`;
}
