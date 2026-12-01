import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { html, bytes, parseVideoId } from "../util.js";
import { useApp, useLive, toast } from "../store.js";
import { Button, IconButton, Empty, openShelfMenu, Shelf, PosterCard } from "../components.js";
import { fetchMeta, fetchStreams, fetchSimilar, describeStream, qualityRank } from "../addons.js";
import * as A from "../actions.js";
import * as bridge from "../bridge.js";
import { play as playSession, chooseEngine, pick } from "../session.js";
import { QUALITY_OPTIONS } from "../pick.js";
import { mutate } from "../store.js";
import { go, back } from "../router.js";

function useMeta(app, type, id) {
  const [state, setState] = useState({ loading: true, meta: null });
  useEffect(() => {
    let alive = true;
    setState({ loading: true, meta: null });
    fetchMeta(app.addons, type, id).then((meta) => alive && setState({ loading: false, meta }));
    return () => {
      alive = false;
    };
  }, [type, id, app.addons.length]);
  return state;
}

function engineHint(engine, d, other) {
  if (engine === "mpv") return "Opens in mpv";
  if (engine === "external") return "Opens in another player app. It reports back where you stopped if it can.";
  if (!d.webSafe && !other) return bridge.isAndroid ? "This stream probably needs a player app such as mpv, VLC or MX Player" : `This stream probably needs mpv: ${bridge.mpvInstallCmd}`;
  return "Plays in Aperture";
}

const QUALITIES = ["2160p", "1440p", "1080p", "720p", "480p"];

function StreamPanel({ meta, video, auto, onClose, onManual }) {
  const app = useApp();
  const { mpv, external } = useLive();
  const other = mpv ? "mpv" : external ? "another app" : null;
  const [groups, setGroups] = useState({});
  const [pending, setPending] = useState(0);
  const [only, setOnly] = useState("");
  const [fired, setFired] = useState(null); // the choice we auto-played
  const [patience, setPatience] = useState(false);
  const stopped = useRef(false);
  const videoId = video?.id || meta.id;

  useEffect(() => {
    setGroups({});
    setOnly("");
    const { count } = fetchStreams(app.addons, meta.type, videoId, (addon, res) => {
      setGroups((g) => ({ ...g, [addon.url]: { name: addon.manifest.name, res } }));
      setPending((p) => Math.max(0, p - 1));
    });
    setPending(count);
    stopped.current = false;
    setFired(null);
    setPatience(false);
    // Don't wait on a slow addon forever once others have answered.
    const t = setTimeout(() => setPatience(true), 6000);
    return () => clearTimeout(t);
  }, [videoId, meta.type]);

  const label = video && video.season != null ? `${meta.name} · S${video.season} E${video.episode}` : meta.name;
  const info = (stream) => {
    const d = describeStream(stream);
    return {
      type: meta.type, id: meta.id, videoId, name: meta.name, poster: meta.poster, background: meta.background,
      year: meta.year || meta.releaseInfo, season: video?.season ?? null, episode: video?.episode ?? null,
      thumb: video?.thumbnail || "", episodeTitle: video?.title || video?.name || "",
      stream: { url: stream.url, title: d.title, addonName: stream.addonName, bingeGroup: d.bingeGroup, provider: d.provider, quality: d.quality, subtitles: stream.subtitles || [] },
    };
  };
  const play = (s, engine) => playSession(info(s), { engine });
  const download = async (s) => {
    const d = describeStream(s);
    const title = video && video.season != null ? `${meta.name} S${String(video.season).padStart(2, "0")}E${String(video.episode).padStart(2, "0")} ${d.quality}` : `${meta.name}${meta.year ? " (" + meta.year + ")" : ""} ${d.quality}`.trim();
    try {
      await bridge.downloads.add({ url: s.url, title, meta: { type: meta.type, id: meta.id, videoId, name: meta.name, poster: meta.poster, season: video?.season ?? null, episode: video?.episode ?? null } });
      toast(`Downloading ${title}`, { action: { label: "View", run: () => go("#/downloads") } });
    } catch (e) {
      toast(e.message, { kind: "error" });
    }
  };

  const all = Object.values(groups).flatMap((g) => (Array.isArray(g.res) ? g.res : []));
  const best = all.some((s) => s.url) ? pick(meta.type, meta.id, all) : null;

  // Play pressed with "pick for me" on: choose as soon as the addons have answered (or we've waited long enough).
  useEffect(() => {
    if (!auto || fired || stopped.current || !best) return;
    if (pending > 0 && !patience) return;
    stopped.current = true;
    setFired(best);
    play(best.stream);
  }, [auto, best?.stream?.url, pending, patience]);
  const sorted = all
    .filter((s) => s.url)
    .map((s) => ({ s, d: describeStream(s) }))
    .sort((a, b) => qualityRank(b.d.quality) - qualityRank(a.d.quality) || b.d.cached - a.d.cached || (b.d.size || 0) - (a.d.size || 0));
  const present = QUALITIES.filter((q) => sorted.some((x) => x.d.quality === q));
  const shown = only ? sorted.filter((x) => x.d.quality === only) : sorted;
  const torrents = all.filter((s) => !s.url && s.infoHash).length;
  const failed = Object.values(groups).filter((g) => g.res instanceof Error);

  return html`<section class="streams" aria-label=${"Streams for " + label}>
    <header class="streams-head">
      <h2>Streams</h2><span class="muted">${label}</span>
      <span class="grow"></span>
      ${present.length > 1
        ? html`<div class="segmented" role="radiogroup" aria-label="Quality">
            <button role="radio" aria-checked=${!only} class=${!only ? "on" : ""} onClick=${() => setOnly("")}>All · ${sorted.length}</button>
            ${present.map((q) => html`<button role="radio" key=${q} aria-checked=${only === q} class=${only === q ? "on" : ""} onClick=${() => setOnly(q)}>${q}</button>`)}
          </div>`
        : null}
      <${IconButton} icon="x" label="Close streams" onClick=${onClose} />
    </header>
    ${auto && !fired
      ? html`<div class="auto-note" aria-live="polite"><span>${pending > 0 ? `Choosing the best stream… ${pending} addon${pending > 1 ? "s" : ""} still answering` : "Choosing the best stream…"}</span><button class="link-btn" onClick=${onManual}>Choose myself</button></div>`
      : null}
    ${fired
      ? html`<div class="auto-note done" aria-live="polite"><span>Playing <b>${fired.d.title}</b>${fired.reasons.length ? " · " + fired.reasons.join(", ") : ""}</span></div>`
      : null}
    ${!auto && pending > 0 ? html`<div class="streams-loading" aria-live="polite">Asking ${pending} addon${pending > 1 ? "s" : ""}…</div>` : null}
    <ul class="stream-list">
      ${shown.map(({ s, d }, i) => {
        const engine = chooseEngine(s);
        return html`<li class="stream" key=${i}>
          <button class="stream-main" onClick=${() => play(s)} aria-label=${`Play ${d.title}`}>
            <span class=${"q q-" + (d.quality || "x")}>${d.quality || "—"}</span>
            <span class="stream-text">
              <span class="stream-title">${d.title}</span>
              <span class="stream-detail">
                ${best && best.stream === s ? html`<span class="tag best">Best match</span>` : null}
                ${d.cached ? html`<span class="tag ok">Cached</span>` : null}
                ${d.tags.map((t) => html`<span class="tag">${t}</span>`)}
                ${d.langs ? html`<span class="muted">${d.langs}</span>` : null}
              </span>
            </span>
            <span class="stream-meta"><b>${d.size ? bytes(d.size) : ""}</b><span>${d.provider}</span></span>
          </button>
          <span class="stream-actions">
            <span class=${"engine" + (engine === "builtin" && !d.webSafe && !other ? " warn" : "")} title=${engineHint(engine, d, other)}>${engine === "mpv" ? "mpv" : engine === "external" ? "other app" : !d.webSafe && !other ? (bridge.isAndroid ? "needs a player app" : "needs mpv") : "built-in"}</span>
            ${!d.isHls ? html`<${IconButton} icon="download" label="Download" onClick=${() => download(s)} />` : null}
            ${other ? html`<${IconButton} icon="external" label=${engine !== "builtin" ? "Play in the built-in player" : mpv ? "Play in mpv" : "Play in another app"} onClick=${() => play(s, engine !== "builtin" ? "builtin" : "mpv")} />` : null}
          </span>
        </li>`;
      })}
    </ul>
    ${pending === 0 && sorted.length === 0
      ? html`<div class="streams-empty">
          <p>${app.addons.some((a) => a.manifest.resources?.some?.((r) => (r.name || r) === "stream")) ? "No direct streams came back for this." : "None of your addons provide streams."}</p>
          ${torrents ? html`<p class="muted small">${torrents} torrent-only result${torrents > 1 ? "s were" : " was"} hidden. Aperture can't play torrents yet.</p>` : null}
        </div>`
      : torrents ? html`<p class="muted small streams-foot">${torrents} torrent-only result${torrents > 1 ? "s" : ""} hidden (not supported).</p>` : null}
    ${failed.length ? html`<p class="muted small streams-foot">${failed.map((g) => g.name).join(", ")} didn't answer.</p>` : null}
  </section>`;
}

export function Detail({ type, id, route }) {
  const app = useApp();
  const { room } = useLive();
  const { loading, meta: fetched } = useMeta(app, type, id);
  const [similar, setSimilar] = useState(null);
  useEffect(() => {
    let alive = true;
    setSimilar(null);
    fetchSimilar(app.addons, type, id).then((m) => alive && setSimilar(m));
    return () => {
      alive = false;
    };
  }, [type, id, app.addons.length]);
  const cached = app.library[`${type}:${id}`];
  const meta = fetched || (cached ? { ...cached } : null);
  const wantVideo = route.query.get("v");
  const [season, setSeason] = useState(null);
  const [open, setOpen] = useState(null); // a video, or { id } for a movie, plus auto: pick for me
  const pp = app.settings.player;
  // n makes every press a fresh panel, so Play after Stop picks again instead of showing the old result.
  const openFor = (v, auto = pp.autoPick) => setOpen({ ...(v || { id }), auto, n: Date.now() });
  const panelRef = useRef();

  const videos = useMemo(() => (meta?.videos || []).filter((v) => v.season != null || v.episode != null), [meta]);
  const seasons = useMemo(() => [...new Set(videos.map((v) => v.season ?? 0))].sort((a, b) => (a === 0) - (b === 0) || a - b), [videos]);

  useEffect(() => {
    if (!seasons.length || season != null) return;
    const w = wantVideo && parseVideoId(wantVideo);
    setSeason(w?.season ?? (seasons.find((s) => s > 0) ?? seasons[0]));
  }, [seasons]);

  const wantPlay = route.query.get("play");
  useEffect(() => {
    if (!wantPlay || !meta || open) return;
    if (type === "movie") openFor({ id });
    else if (videos.length) openFor(nextVideo());
  }, [wantPlay, !!meta, videos.length]);

  useEffect(() => {
    if (!wantVideo || !meta) return;
    const v = videos.find((x) => x.id === wantVideo);
    if (v) openFor(v);
    else if (type === "movie") openFor({ id });
  }, [wantVideo, !!meta, videos.length]);

  useEffect(() => {
    if (open) panelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open?.id]);

  if (!meta && loading) return html`<div class="page"><div class="detail-skel" aria-busy="true"></div></div>`;
  if (!meta) return html`<div class="page"><${Empty} icon="film" title="Couldn't load this title"><p>None of your addons returned details for <code>${id}</code>.</p><${Button} onClick=${back}>Go back</${Button}></${Empty}></div>`;

  const key = `${type}:${id}`;
  const saved = !!app.library[key];
  const isSeries = videos.length > 0;
  const shelfCount = app.collections.filter((c) => c.items.includes(key)).length;

  // The episode the main Play button should open.
  function nextVideo() {
    if (!videos.length) return null;
    const inProgress = videos.filter((v) => app.progress[A.watchedKey(type, v.id)]).sort((a, b) => app.progress[A.watchedKey(type, b.id)].t - app.progress[A.watchedKey(type, a.id)].t)[0];
    if (inProgress) return inProgress;
    const reg = videos.filter((v) => v.season > 0);
    return reg.find((v) => !A.isWatched(type, v.id)) || reg[0] || videos[0];
  }
  const progressFor = (vid) => app.progress[A.watchedKey(type, vid)];
  const mainProgress = progressFor(nextVideo()?.id || id);
  const playLabel = isSeries
    ? `${mainProgress ? "Resume" : "Play"} S${nextVideo().season} E${nextVideo().episode}`
    : mainProgress ? "Resume" : "Play";

  const moviePlayed = type === "movie" && A.isWatched(type, id);
  const toMeta = { type, id, name: meta.name, year: meta.year || meta.releaseInfo, poster: meta.poster, background: meta.background };
  const shownVideos = videos.filter((v) => (v.season ?? 0) === season).sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));
  const cast = (meta.cast || []).slice(0, 8);
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean).join(", ");
  const facts = [
    ["Director", list(meta.director)],
    ["Cast", list((meta.cast || []).slice(0, 14))],
    ["Genres", list(meta.genres)],
    ["Country", list(meta.country || meta.countries)],
    ["Released", meta.released ? new Date(meta.released).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : ""],
    ["Runtime", meta.runtime || ""],
  ].filter(([, v]) => v);

  return html`<div class="detail">
    <div class="backdrop" style=${meta.background ? { backgroundImage: `url(${meta.background})` } : null} aria-hidden="true"></div>
    <div class="detail-inner">
      <div class="detail-head">
        <div class="detail-poster">${meta.poster ? html`<img src=${meta.poster} alt=${"Poster for " + meta.name} />` : html`<div class="art-fallback"><span>${meta.name}</span></div>`}</div>
        <div class="detail-info">
          <h1>${meta.logo ? html`<img class="detail-logo" src=${meta.logo} alt="" /><span class="sr">${meta.name}</span>` : meta.name}</h1>
          <div class="meta-row">
            ${[meta.year || meta.releaseInfo, meta.runtime, meta.imdbRating ? `IMDb ${meta.imdbRating}` : null].filter(Boolean).map((t) => html`<span>${t}</span>`)}
            ${(meta.genres || []).slice(0, 4).map((g) => html`<span class="pill">${g}</span>`)}
          </div>
          ${meta.description ? html`<p class="desc">${meta.description}</p>` : null}
          <div class="actions">
            <${Button} variant="primary" icon="play" onClick=${() => openFor(isSeries ? nextVideo() : { id })}>${playLabel}</${Button}>
            <${Button} icon="list" onClick=${() => openFor(isSeries ? nextVideo() : { id }, false)}>Choose stream</${Button}>
            <div class="actions-more">
              <label class="select-wrap quality" title="The quality Play aims for"><span class="sr">Quality</span>
                <select value=${pp.quality} onChange=${(e) => mutate((s) => (s.settings.player.quality = e.target.value))}>
                  ${QUALITY_OPTIONS.map((o) => html`<option value=${o.value}>${o.value === "auto" ? "Quality: best" : "Quality: " + o.label}</option>`)}
                </select></label>
              <${Button} icon=${saved ? "bookmarkFill" : "bookmark"} aria-pressed=${saved} onClick=${() => A.toggleLibrary(toMeta)}>${saved ? "In library" : "Add to library"}</${Button}>
              <${Button} icon="folder" aria-haspopup="dialog" onClick=${(e) => openShelfMenu(e, toMeta)}>${shelfCount ? `On ${shelfCount} shelf${shelfCount > 1 ? "ves" : ""}` : "Shelve"}</${Button}>
              ${!isSeries ? html`<${Button} icon=${moviePlayed ? "eyeOff" : "eye"} onClick=${() => A.setWatched(type, id, !moviePlayed)}>${moviePlayed ? "Mark unwatched" : "Mark watched"}</${Button}>` : null}
              ${room?.status !== "connected" ? html`<${Button} icon="users" onClick=${() => go("#/together")}>Watch together</${Button}>` : null}
            </div>
          </div>
          ${cast.length ? html`<p class="cast"><span class="muted">Cast</span> ${cast.join(", ")}</p>` : null}
        </div>
      </div>

      <div ref=${panelRef}>${open ? html`<${StreamPanel} key=${open.id + "-" + open.n} meta=${meta} video=${isSeries ? open : null} auto=${open.auto} onClose=${() => setOpen(null)} onManual=${() => setOpen({ ...open, auto: false })} />` : null}</div>

      ${isSeries
        ? html`<section class="episodes" aria-label="Episodes">
            <div class="episodes-head">
              <h2>Episodes</h2>
              <label class="select-wrap"><span class="sr">Season</span>
                <select value=${season ?? ""} onChange=${(e) => setSeason(+e.target.value)}>
                  ${seasons.map((s) => html`<option value=${s}>${s === 0 ? "Specials" : "Season " + s}</option>`)}
                </select></label>
              <${Button} icon="check" onClick=${() => shownVideos.forEach((v) => A.setWatched(type, v.id, true))}>Mark season watched</${Button}>
            </div>
            <ul class="ep-list">
              ${shownVideos.map((v) => {
                const w = A.isWatched(type, v.id);
                const p = progressFor(v.id);
                const sel = open?.id === v.id;
                return html`<li class=${"ep" + (sel ? " selected" : "")} key=${v.id}>
                  <button class="ep-main" onClick=${() => openFor(v)} aria-label=${`Episode ${v.episode}: ${v.title || v.name || ""}`}>
                    <span class="ep-thumb">${v.thumbnail ? html`<img src=${v.thumbnail} alt="" loading="lazy" />` : null}${p ? html`<span class="progress"><span style=${{ width: Math.min(100, (p.pos / p.dur) * 100) + "%" }}></span></span>` : null}</span>
                    <span class="ep-text">
                      <span class="ep-title"><span class="ep-num">${v.episode}</span> ${v.title || v.name || `Episode ${v.episode}`}</span>
                      <span class="ep-sub">${v.released ? new Date(v.released).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : ""}${v.overview ? " · " + v.overview : ""}</span>
                    </span>
                  </button>
                  <${IconButton} icon="list" label="Choose a stream for this episode" onClick=${() => openFor(v, false)} />
                  <${IconButton} icon=${w ? "check" : "eye"} class=${w ? "on-ok" : ""} label=${w ? "Mark unwatched" : "Mark watched"} onClick=${() => A.setWatched(type, v.id, !w)} />
                </li>`;
              })}
            </ul>
          </section>`
        : null}

      ${similar && similar.length
        ? html`<div class="similar"><${Shelf} shelfKey="similar" title="More like this">${similar.slice(0, 20).map((m) => html`<${PosterCard} key=${m.type + m.id} item=${m} />`)}</${Shelf}></div>`
        : null}

      ${facts.length
        ? html`<section class="facts" aria-label="Details"><h2>Details</h2><dl>${facts.map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}</dl></section>`
        : null}
    </div>
  </div>`;
}
