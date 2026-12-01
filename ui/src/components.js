import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon } from "./util.js";
import { useApp, useLive, live, dismissToast } from "./store.js";
import { detailHref } from "./router.js";
import * as A from "./actions.js";
import { itemKey, hueIndex, clock } from "./util.js";

// ---------- basic controls ----------

export function Button({ variant = "default", icon, children, class: cls = "", ...rest }) {
  return html`<button class=${`btn btn-${variant} ${cls}`} ...${rest}>
    ${icon ? html`<${Icon} name=${icon} size=${16} />` : null}${children ? html`<span>${children}</span>` : null}
  </button>`;
}

export function IconButton({ icon, label, size = 18, class: cls = "", ...rest }) {
  return html`<button class=${`icon-btn ${cls}`} aria-label=${label} title=${label} ...${rest}><${Icon} name=${icon} size=${size} /></button>`;
}

export function Switch({ checked, onChange, label, disabled }) {
  return html`<button class="switch" role="switch" aria-checked=${checked} aria-label=${label} disabled=${disabled} onClick=${() => onChange(!checked)}><span /></button>`;
}

export function Segmented({ value, options, onChange, label }) {
  return html`<div class="segmented" role="radiogroup" aria-label=${label}>
    ${options.map(
      (o) => html`<button role="radio" aria-checked=${value === o.value} class=${value === o.value ? "on" : ""} onClick=${() => onChange(o.value)}>${o.label}</button>`,
    )}
  </div>`;
}

export function Field({ label, hint, children }) {
  return html`<label class="field"><span class="field-label">${label}</span>${children}${hint ? html`<span class="field-hint">${hint}</span>` : null}</label>`;
}

export function Empty({ icon = "film", title, children }) {
  return html`<div class="empty"><${Icon} name=${icon} size=${28} /><h3>${title}</h3><div class="empty-body">${children}</div></div>`;
}

export const hueVar = (n) => `var(--c${((n % 6) + 6) % 6})`;

// ---------- toasts ----------

export function Toasts() {
  const { toasts } = useLive();
  return html`<div class="toasts" role="status" aria-live="polite">
    ${toasts.map(
      (t) => html`<div class=${`toast toast-${t.kind}`} key=${t.id}>
        <span>${t.message}</span>
        ${t.action ? html`<button class="toast-action" onClick=${() => (t.action.run(), dismissToast(t.id))}>${t.action.label}</button>` : null}
        <button class="toast-x" aria-label="Dismiss" onClick=${() => dismissToast(t.id)}><${Icon} name="x" size=${14} /></button>
      </div>`,
    )}
  </div>`;
}

// ---------- the shelve popover ----------

export function openShelfMenu(e, meta) {
  e.preventDefault();
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  live.set((s) => ({ ...s, menu: { rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, meta } }));
}
const closeMenu = () => live.set((s) => ({ ...s, menu: null }));

export function ShelfMenu() {
  const { menu } = useLive();
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const ref = useRef();

  useEffect(() => {
    if (!menu) {
      setOpen(false);
      setDraft("");
      return;
    }
    const raf = requestAnimationFrame(() => setOpen(true));
    const trigger = document.activeElement;
    const onKey = (e) => e.key === "Escape" && closeMenu();
    const onDown = (e) => ref.current && !ref.current.contains(e.target) && closeMenu();
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    ref.current?.querySelector("button, input")?.focus();
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown, true);
      // Closing hands focus back to the button that opened it, unless the user already moved on.
      const now = document.activeElement;
      if (trigger?.isConnected && (!now || now === document.body || ref.current?.contains(now))) trigger.focus({ preventScroll: true });
    };
  }, [menu]);

  if (!menu) return null;
  const { meta, rect } = menu;
  const key = itemKey(meta);
  const W = 264;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - W - 8));
  // Open on the side with room for it (or the roomier side) and never run off the window.
  const roomBelow = window.innerHeight - rect.bottom - 14;
  const roomAbove = rect.top - 14;
  const below = roomBelow >= 360 || roomBelow >= roomAbove;
  const style = below
    ? { left: left + "px", top: rect.bottom + 6 + "px", transformOrigin: `${Math.max(0, rect.left - left + 12)}px top`, "--popover-max": roomBelow + "px" }
    : { left: left + "px", bottom: window.innerHeight - rect.top + 6 + "px", transformOrigin: `${Math.max(0, rect.left - left + 12)}px bottom`, "--popover-max": roomAbove + "px" };
  const saved = !!app.library[key];

  const create = (e) => {
    e.preventDefault();
    const id = A.createCollection(draft);
    if (id) A.shelve(meta, id);
    setDraft("");
  };

  return html`<div class="scrim" onClick=${closeMenu} aria-hidden="true"></div><div class=${"popover " + (open ? "open" : "")} style=${style} ref=${ref} role="dialog" aria-label="Shelve this title">
    <button class="menu-row" onClick=${() => A.toggleLibrary(meta)}>
      <${Icon} name=${saved ? "bookmarkFill" : "bookmark"} size=${16} />
      <span>${saved ? "In your library" : "Add to library"}</span>
    </button>
    <div class="menu-sep" role="separator"></div>
    <div class="menu-label">Shelve in</div>
    <div class="menu-list">
      ${app.collections.length === 0 ? html`<div class="menu-empty">No shelves yet. Name your first one below.</div>` : null}
      ${app.collections.map((c) => {
        const on = c.items.includes(key);
        return html`<button class="menu-row" key=${c.id} aria-pressed=${on} onClick=${() => (on ? A.unshelve(key, c.id) : A.shelve(meta, c.id))}>
          <${Tile} name=${c.name} hue=${c.color} size=${20} />
          <span class="menu-name">${c.name}</span>
          ${on ? html`<${Icon} name="check" size=${16} />` : null}
        </button>`;
      })}
    </div>
    <form class="menu-new" onSubmit=${create}>
      <input placeholder="New shelf name" value=${draft} onInput=${(e) => setDraft(e.target.value)} maxlength="40" aria-label="New shelf name" />
      <button class="btn btn-default" disabled=${!draft.trim()} type="submit">Add</button>
    </form>
  </div>`;
}

// ---------- cards ----------

const DRAG_TYPE = "application/x-aperture-item";
export const DRAG_COL = "application/x-aperture-shelf";

export function dragItem(e, meta) {
  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(meta));
  e.dataTransfer.setData("text/plain", meta.name || "");
  e.dataTransfer.effectAllowed = "copyMove";
  document.documentElement.classList.add("dragging-item");
}
export function dragEnd() {
  document.documentElement.classList.remove("dragging-item");
}
export const readDraggedItem = (e) => {
  try {
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};
export const hasDraggedItem = (e) => [...(e.dataTransfer?.types || [])].includes(DRAG_TYPE);

function Art({ src, name, ratio = "poster" }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  return html`<div class=${"art art-" + ratio}>
    ${src && !bad
      ? html`<img src=${src} alt="" loading="lazy" decoding="async" onError=${() => setBad(true)} />`
      : html`<div class="art-fallback" style=${{ "--tint": hueVar(hueIndex(name || "?")) }}><span>${name}</span></div>`}
  </div>`;
}

export function PosterCard({ item, reorder, shelfId, onRemove }) {
  const app = useApp();
  const key = itemKey(item);
  const saved = !!app.library[key];
  const watched = item.type === "movie" && !!app.watched[`movie:${item.id}`];
  const meta = { type: item.type, id: item.id, name: item.name, year: item.year || item.releaseInfo, poster: item.poster, background: item.background };
  const [over, setOver] = useState(false);

  const dnd = reorder
    ? {
        onDragOver: (e) => {
          if (hasDraggedItem(e)) {
            e.preventDefault();
            setOver(true);
          }
        },
        onDragLeave: () => setOver(false),
        onDrop: (e) => {
          setOver(false);
          const d = readDraggedItem(e);
          if (d) {
            e.preventDefault();
            A.reorderItem(shelfId, itemKey(d), key);
          }
        },
      }
    : {};

  return html`<article class=${"card poster" + (over ? " drop-before" : "")} role="listitem" ...${dnd}>
    <a href=${detailHref(item.type, item.id)} draggable="true" onDragStart=${(e) => dragItem(e, meta)} onDragEnd=${dragEnd} aria-label=${item.name}>
      <${Art} src=${item.poster} name=${item.name} />
      ${watched ? html`<span class="badge-watched" title="Watched"><${Icon} name="check" size=${12} /></span>` : null}
    </a>
    <div class="card-actions">
      <button class=${"mini " + (saved ? "on" : "")} aria-label=${saved ? "Remove from library" : "Add to library"} aria-pressed=${saved} onClick=${(e) => (e.preventDefault(), onRemove ? onRemove() : A.toggleLibrary(meta))}>
        <${Icon} name=${onRemove ? "x" : saved ? "bookmarkFill" : "bookmark"} size=${15} />
      </button>
      <button class="mini" aria-label="Shelve in a collection" aria-haspopup="dialog" onClick=${(e) => openShelfMenu(e, meta)}><${Icon} name="folder" size=${15} /></button>
    </div>
    <div class="card-title" title=${item.name}>${item.name}</div>
    <div class="card-sub">${item.year || item.releaseInfo || ""}</div>
  </article>`;
}

export function ResumeCard({ p, onResume, onDismiss }) {
  const { meta } = p;
  const pct = Math.min(100, (p.pos / p.dur) * 100);
  const left = Math.max(1, Math.round((p.dur - p.pos) / 60));
  const sub = meta.season != null ? `S${meta.season} E${meta.episode}` : meta.year || "";
  return html`<article class="card resume" role="listitem">
    <button class="resume-open" onClick=${onResume} aria-label=${`Resume ${meta.name} ${sub}`}>
      <${Art} src=${meta.thumb || meta.background || meta.poster} name=${meta.name} ratio="wide" />
      <span class="resume-play"><${Icon} name="play" size=${18} /></span>
      <span class="progress"><span style=${{ width: pct + "%" }}></span></span>
    </button>
    <button class="mini resume-x" aria-label="Remove from Continue Watching" onClick=${onDismiss}><${Icon} name="x" size=${14} /></button>
    <div class="card-title" title=${meta.name}>${meta.name}</div>
    <div class="card-sub">${sub ? sub + " · " : ""}${left} min left</div>
  </article>`;
}

export function SkeletonCards({ n = 9, ratio = "poster" }) {
  return html`${Array.from({ length: n }, (_, i) => html`<div class=${"card skel " + ratio} key=${i}><div class=${"art art-" + ratio}></div><div class="skel-line"></div><div class="skel-line short"></div></div>`)}`;
}

// ---------- a row of titles under a plain heading ----------

export function Shelf({ shelfKey, title, hue, kind = "poster", children, loading, error, count, seeAll, arrange, empty, drop }) {
  const track = useRef();
  const [over, setOver] = useState(false);
  const scroll = (dir) => track.current?.scrollBy({ left: dir * track.current.clientWidth * 0.85, behavior: "smooth" });
  const hasKids = (Array.isArray(children) ? children.flat(2) : [children]).some(Boolean);
  const hueN = typeof hue === "number" ? hue : null;

  const dnd = drop
    ? {
        onDragOver: (e) => {
          if (hasDraggedItem(e)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setOver(true);
          }
        },
        onDragLeave: (e) => !e.currentTarget.contains(e.relatedTarget) && setOver(false),
        onDrop: (e) => {
          setOver(false);
          const d = readDraggedItem(e);
          if (d) {
            e.preventDefault();
            drop(d);
          }
        },
      }
    : {};

  return html`<section class=${"lane" + (over ? " drop-target" : "")} aria-label=${title} ...${dnd}>
    <header class="lane-head">
      ${hueN != null ? html`<${Tile} name=${title} hue=${hueN} size=${22} />` : null}
      <h2>${title}</h2>
      ${count != null ? html`<span class="lane-count">${count}</span>` : null}
      <span class="grow"></span>
      ${arrange
        ? html`<span class="arrange">
            <${IconButton} icon="up" label=${`Move ${title} up`} size=${16} disabled=${arrange.first} onClick=${arrange.up} />
            <${IconButton} icon="down" label=${`Move ${title} down`} size=${16} disabled=${arrange.last} onClick=${arrange.down} />
            <${IconButton} icon="eyeOff" label=${`Hide ${title}`} size=${16} onClick=${arrange.hide} />
          </span>`
        : null}
      ${seeAll ? html`<a class="lane-link" href=${seeAll}>See all <${Icon} name="right" size=${14} /></a>` : null}
    </header>
    <div class="lane-scroller">
      <button class="scroll-btn left" aria-label="Scroll left" tabindex="-1" onClick=${() => scroll(-1)}><${Icon} name="left" /></button>
      <div class=${"lane-track " + kind} ref=${track} role="list">
        ${loading ? html`<${SkeletonCards} ratio=${kind === "wide" ? "wide" : "poster"} />` : children}
        ${!loading && error ? html`<div class="lane-note">${error}</div>` : null}
        ${!loading && !error && !hasKids && empty ? html`<div class="lane-note">${empty}</div>` : null}
      </div>
      <button class="scroll-btn right" aria-label="Scroll right" tabindex="-1" onClick=${() => scroll(1)}><${Icon} name="right" /></button>
    </div>
  </section>`;
}

/** A shelf's identity: its initial on a pale tint of its own hue. Colour as identity, not decoration. */
export function Tile({ name, hue, size = 24 }) {
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return html`<span class="tile" aria-hidden="true" style=${{ "--tint": hueVar(hue), width: size + "px", height: size + "px", fontSize: Math.round(size * 0.5) + "px" }}>${initial}</span>`;
}

export { clock };
