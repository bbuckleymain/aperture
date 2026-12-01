import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, rate, ago } from "./util.js";
import * as bridge from "./bridge.js";
import { loadApp, useApp, useLive, live, getApp, toast, mutate } from "./store.js";
import { applyAppearance } from "./themes.js";
import { useRoute, go, href, back } from "./router.js";
import { Toasts, ShelfMenu, IconButton, Tile, DRAG_COL, hasDraggedItem, readDraggedItem } from "./components.js";
import * as A from "./actions.js";
import * as simkl from "./simkl.js";
import * as sync from "./sync.js";
import * as together from "./together.js";
import { Home } from "./pages/home.js";
import { Discover, Search } from "./pages/discover.js";
import { Detail } from "./pages/detail.js";
import { Library, Shelf as ShelfPage } from "./pages/library.js";
import { Downloads } from "./pages/downloads.js";
import { TogetherPage, RoomBanner } from "./pages/together.js";
import { Settings } from "./pages/settings.js";
import { Player } from "./pages/player.js";
import { Dock } from "./pages/dock.js";
import { Watch } from "./pages/watch.js";
import * as session from "./session.js";
import { usePlayback, play } from "./session.js";
import { LOGO_RING, LOGO_BLADES, LOGO_OPENING } from "./logo.js";
import { runExitHooks } from "./lifecycle.js";
import { flushState } from "./store.js";
import { installTV, isTV, focusFirst } from "./tv.js";

// Dev only: handy in the browser console and for end-to-end checks.
import * as skipMod from "./skip.js";
import { UpdateDialog, startUpdater } from "./update.js";
if (!bridge.isDesktop) window.__aperture = { together, live, A, simkl, session, getApp, mutate, skip: skipMod };

together.setToast((m) => toast(m, { kind: "error" }));

function Mark({ size = 24 }) {
  return html`<svg class="mark" width=${size} height=${size} viewBox="0 0 512 512" aria-hidden="true">
    <path d=${LOGO_RING} fill="currentColor" fill-rule="evenodd" />
    <g fill="currentColor" stroke="var(--ground)" stroke-width="10" stroke-linejoin="round">${LOGO_BLADES.map((d) => html`<path d=${d} />`)}</g>
    <circle cx="256" cy="256" r=${LOGO_OPENING} fill="var(--accent)" />
  </svg>`;
}

/** `short` is the one-word label the phone's bottom bar shows; the full label stays the accessible name. */
function NavLink({ to, icon, label, short, active, badge }) {
  return html`<a class=${"side-link" + (active ? " active" : "")} href=${to} aria-current=${active ? "page" : undefined} aria-label=${short ? label : undefined}>
    <${Icon} name=${icon} size=${18} /><span class="lbl-full" aria-hidden=${short ? "true" : undefined}>${label}</span>${short ? html`<span class="lbl-short" aria-hidden="true">${short}</span>` : null}${badge ? html`<span class="nav-badge">${badge}</span>` : null}
  </a>`;
}

function ShelfTab({ c, active }) {
  const [over, setOver] = useState(false);
  const [took, setTook] = useState(false);
  const onDragOver = (e) => {
    if (hasDraggedItem(e) || [...(e.dataTransfer?.types || [])].includes(DRAG_COL)) {
      e.preventDefault();
      setOver(true);
    }
  };
  const onDrop = (e) => {
    setOver(false);
    const col = e.dataTransfer.getData(DRAG_COL);
    if (col) {
      e.preventDefault();
      A.reorderCollection(col, c.id);
      return;
    }
    const d = readDraggedItem(e);
    if (d) {
      e.preventDefault();
      if (c.items.includes(`${d.type}:${d.id}`)) toast(`${d.name} is already on ${c.name}`);
      else {
        A.shelve(d, c.id);
        toast(`Shelved ${d.name} on ${c.name}`);
      }
      setTook(true);
      setTimeout(() => setTook(false), 420);
    }
  };
  return html`<a
    class=${"side-link shelf-link" + (active ? " active" : "") + (over ? " over" : "") + (took ? " took" : "")}
    href=${href("shelf", c.id)}
    draggable="true"
    onDragStart=${(e) => {
      e.dataTransfer.setData(DRAG_COL, c.id);
      e.dataTransfer.effectAllowed = "move";
    }}
    onDragOver=${onDragOver}
    onDragLeave=${() => setOver(false)}
    onDrop=${onDrop}
    aria-current=${active ? "page" : undefined}
  >
    <${Tile} name=${c.name} hue=${c.color} size=${20} /><span class="tab-name">${c.name}</span><span class="tab-count">${c.items.length}</span>
  </a>`;
}

function Sidebar({ route }) {
  const app = useApp();
  const { downloads, room } = useLive();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const seg = route.segs[0] || "home";
  const active = downloads.filter((d) => d.status === "downloading" || d.status === "queued").length;

  const create = (e) => {
    e.preventDefault();
    const id = A.createCollection(draft);
    setDraft("");
    setAdding(false);
    if (id) go(href("shelf", id));
  };

  return html`<aside class="sidebar">
    <a class="brand" href="#/home"><${Mark} size=${26} /><span>Aperture</span></a>
    <nav aria-label="Browse">
      <${NavLink} to="#/home" icon="home" label="Home" short="Home" active=${seg === "home"} />
      <${NavLink} to="#/discover" icon="compass" label="Discover" short="Discover" active=${seg === "discover" || seg === "search"} />
      <${NavLink} to="#/library" icon="library" label="Library" short="Library" active=${seg === "library" || seg === "shelf"} />
      <${NavLink} to="#/downloads" icon="download" label="Downloads" short="Downloads" active=${seg === "downloads"} badge=${active || null} />
      <${NavLink} to="#/together" icon="users" label=${room?.status === "connected" ? `Room · ${room.peers.length}` : "Watch together"} short=${room?.status === "connected" ? "Room" : "Together"} active=${seg === "together"} />
    </nav>
    <div class="side-section">
      <div class="side-head"><span>Shelves</span><${IconButton} icon="plus" label="New shelf" size=${15} onClick=${() => setAdding(!adding)} /></div>
      ${adding
        ? html`<form class="side-new" onSubmit=${create}>
            <input autofocus placeholder="Shelf name" value=${draft} onInput=${(e) => setDraft(e.target.value)} onKeyDown=${(e) => e.key === "Escape" && setAdding(false)} maxlength="40" aria-label="New shelf name" />
          </form>`
        : null}
      <div class="side-tabs">
        ${app.collections.map((c) => html`<${ShelfTab} key=${c.id} c=${c} active=${seg === "shelf" && route.segs[1] === c.id} />`)}
        ${app.collections.length === 0 && !adding ? html`<p class="side-hint">Drag any poster here to shelve it, or make a shelf with +.</p>` : null}
      </div>
    </div>
    <div class="side-foot"><${NavLink} to="#/settings" icon="settings" label="Settings" active=${seg === "settings"} /></div>
  </aside>`;
}

/** What is happening right now, at the right end of the top bar: room, downloads, Simkl. */
function Status() {
  const app = useApp();
  const { downloads, room } = useLive();
  const active = downloads.filter((d) => d.status === "downloading");
  const speed = active.reduce((a, d) => a + d.speed, 0);
  const s = app.settings.simkl;
  const chips = [];
  if (room && room.status !== "closed")
    chips.push(html`<a class="chip live" href="#/together" key="room" title=${`Room ${room.code}`}><i class="dot"></i><span class="chip-text">${room.code} · ${room.peers.length} here</span></a>`);
  if (active.length)
    chips.push(html`<a class="chip" href="#/downloads" key="dl"><${Icon} name="download" size=${14} /><span class="chip-text">${active.length} downloading${speed ? " · " + rate(speed) : ""}</span></a>`);
  if (s.token)
    chips.push(html`<a class="chip" href="#/settings/simkl" key="sk">${s.pending.length ? html`<i class="dot warn"></i><span class="chip-text">${s.pending.length} to upload</span>` : html`<${Icon} name="check" size=${14} /><span class="chip-text">Simkl${s.lastSync ? " · " + ago(s.lastSync) : ""}</span>`}</a>`);
  return html`<div class="status">${chips}</div>`;
}

function TopBar({ route }) {
  const input = useRef();
  const [q, setQ] = useState(route.segs[0] === "search" ? route.query.get("q") || "" : "");
  const timer = useRef();

  // The box mirrors the search being shown, and empties when you leave the results.
  useEffect(() => {
    setQ(route.segs[0] === "search" ? route.query.get("q") || "" : "");
  }, [route.raw]);

  useEffect(() => {
    const onKey = (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (e.key === "/" && tag !== "input" && tag !== "textarea" && tag !== "select") {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      clearTimeout(timer.current);
    };
  }, []);

  const submit = (value) => {
    clearTimeout(timer.current);
    const v = value.trim();
    if (v) go("#/search?q=" + encodeURIComponent(v));
    else if (route.segs[0] === "search") go("#/discover");
  };

  // On a phone the bottom bar covers the top-level screens, so Back only appears one level down.
  const deep = ["detail", "search", "shelf"].includes(route.segs[0]);
  return html`<header class="topbar">
    <${IconButton} icon="back" label="Back" class=${"back-btn" + (deep ? "" : " at-root")} onClick=${back} />
    <form class="search" role="search" onSubmit=${(e) => (e.preventDefault(), submit(q))}>
      <${Icon} name="search" size=${16} />
      <input ref=${input} type="search" enterkeyhint="search" placeholder="Search your addons" aria-label="Search" value=${q}
        onInput=${(e) => {
          setQ(e.target.value);
          clearTimeout(timer.current);
          const v = e.target.value;
          timer.current = setTimeout(() => v.trim().length > 1 && submit(v), 450);
        }} />
      <kbd>/</kbd>
    </form>
    <span class="grow"></span>
    <${Status} />
    <a class=${"icon-btn top-settings" + (route.segs[0] === "settings" ? " on" : "")} href="#/settings" aria-label="Settings"><${Icon} name="settings" size=${20} /></a>
  </header>`;
}

function Page({ route }) {
  const [s0, s1, s2] = route.segs;
  switch (s0) {
    case "home":
    case undefined:
      return html`<${Home} />`;
    case "discover":
      return html`<${Discover} route=${route} />`;
    case "search":
      return html`<${Search} route=${route} />`;
    case "detail":
      return html`<${Detail} key=${s1 + s2} type=${s1} id=${s2} route=${route} />`;
    case "library":
      return html`<${Library} />`;
    case "shelf":
      return html`<${ShelfPage} key=${s1} id=${s1} />`;
    case "downloads":
      return html`<${Downloads} />`;
    case "together":
      return html`<${TogetherPage} />`;
    case "settings":
      return html`<${Settings} tab=${s1 || "appearance"} />`;
    default:
      return html`<${Home} />`;
  }
}

/** Paint the theme, then colour Android's status and navigation bars to match it. */
function applyTheme(appearance) {
  applyAppearance(appearance);
  const root = document.documentElement;
  const ground = getComputedStyle(root).getPropertyValue("--ground").trim();
  if (/^#[0-9a-f]{6}$/i.test(ground)) bridge.sys.chrome(ground, root.style.colorScheme === "light");
}

function App() {
  const route = useRoute();
  const app = useApp();
  const { ready } = useLive();
  const docked = usePlayback().engine === "mpv";
  const main = useRef();

  useEffect(() => {
    applyTheme(app.settings.appearance);
  }, [app.settings.appearance]);
  useEffect(() => {
    const f = () => applyTheme(getApp().settings.appearance);
    window.addEventListener("aperture:scheme", f);
    return () => window.removeEventListener("aperture:scheme", f);
  }, []);
  useEffect(() => {
    main.current?.scrollTo({ top: 0 });
  }, [route.segs[0], route.segs[1], route.segs[2]]);

  // On a television every screen change must leave the focus ring somewhere useful.
  useEffect(() => {
    if (!isTV || !ready) return;
    const t = setTimeout(focusFirst, 60);
    return () => clearTimeout(t);
  }, [route.raw, ready]);

  if (!ready) return html`<div class="boot" aria-busy="true"></div>`;
  if (route.segs[0] === "play") return html`<${Player} /><${Toasts} />`;
  if (route.segs[0] === "watch") return html`<${Watch} /><${Toasts} />`;

  return html`<div class=${"app" + (docked ? " has-dock" : "")}>
    <${Sidebar} route=${route} />
    <div class="main-col">
      <${TopBar} route=${route} />
      <${RoomBanner} />
      <main class="main" ref=${main} id="main"><${Page} route=${route} /></main>
    </div>
    <${Dock} />
    <${ShelfMenu} />
    <${Toasts} />
    <${UpdateDialog} />
  </div>`;
}

async function boot() {
  render(html`<${App} />`, document.getElementById("app"));
  await loadApp();
  startUpdater();
  const s = getApp().settings;
  // The platform classes come first: the theme's type scale is one step larger on a television.
  document.documentElement.classList.toggle("desktop", bridge.isDesktop && !bridge.isAndroid);
  document.documentElement.classList.toggle("android", bridge.isAndroid);
  if (isTV) installTV();
  applyTheme(s.appearance);

  try {
    await bridge.downloads.onChange((items) => live.set((st) => ({ ...st, downloads: items })));
    const dir = await bridge.downloads.config(s.downloads.dir, s.downloads.max);
    live.set((st) => ({ ...st, downloadDir: dir }));
    const items = await bridge.downloads.list();
    live.set((st) => ({ ...st, downloads: items }));
  } catch (e) {
    console.warn(e);
  }
  const mpvChecked = bridge.sys.mpvAvailable().then((v) => live.set((st) => ({ ...st, mpv: v })));
  bridge.mpv.embedded().then((v) => live.set((st) => ({ ...st, mpvInside: !!v })));
  bridge.external.available().then((v) => live.set((st) => ({ ...st, external: v })));
  live.set((st) => ({ ...st, ready: true }));

  if (simkl.isLinked()) simkl.autoSync("full");
  sync.startAutoSync();

  // Closing the app: give the player a moment to send its last scrobble, push
  // anything Simkl hasn't seen, save state, then really close.
  const T = window.__TAURI__;
  if (bridge.isAndroid) {
    // Android never says "closing": the app is just sent to the background, and may be killed there.
    // Save and push what Simkl hasn't seen while we still can.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      flushState();
      simkl.autoSync("push");
    });
  } else if (bridge.isDesktop && T.window) {
    const win = T.window.getCurrentWindow();
    let closing = false;
    win.onCloseRequested(async (event) => {
      if (closing) return;
      closing = true;
      event.preventDefault();
      await Promise.race([
        (async () => {
          await runExitHooks(2500);
          await simkl.autoSync("push");
          await sync.syncBeforeExit(3000);
        })(),
        new Promise((r) => setTimeout(r, 3500)),
      ]);
      flushState();
      await win.destroy();
    });
  }
  // Dev only: ?play=<url> opens the player on any media URL.
  const demo = !bridge.isDesktop && new URLSearchParams(location.search).get("play");
  if (demo) {
    live.set((st) => ({ ...st, playing: { type: "movie", id: "tt0", videoId: "tt0", name: "Sample film", stream: { url: demo, title: "Sample", addonName: "Dev" } } }));
    location.hash = "#/play";
  }
  // Dev only: ?mpv&dock opens a pretend mpv session so the Now Playing dock can be checked.
  if (!bridge.isDesktop && new URLSearchParams(location.search).has("dock")) {
    await mpvChecked; // play() falls back to the built-in player until it knows mpv is there
    const first = Object.values(getApp().library).find((i) => i.type === "series") || Object.values(getApp().library)[0];
    play({ type: first.type, id: first.id, videoId: first.id + ":2:4", name: first.name, poster: first.poster, season: 2, episode: 4, episodeTitle: "Hold the line",
      resumeAt: 1260, stream: { url: "https://example.invalid/x.mkv", title: "x", addonName: "Dev" } }, { engine: "mpv", announce: false });
  }
  // Replace, so Back from Home leaves the app instead of landing on an empty entry first.
  if (!location.hash) location.replace("#/home");
}

boot().catch((e) => {
  console.error("Aperture failed to start", e);
  document.getElementById("app").innerHTML = `<pre style="padding:24px;color:#f88;white-space:pre-wrap">Aperture failed to start:\n${e?.stack || e}</pre>`;
});
