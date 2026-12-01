import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, ago } from "../util.js";
import { useApp, useLive, mutate, toast } from "../store.js";
import { Button, IconButton, Segmented, Switch } from "../components.js";
import { THEMES, ACCENT_HUES, themeVars } from "../themes.js";
import { QUALITY_OPTIONS } from "../pick.js";
import { fetchManifest, normalizeUrl, clearAddonCache, CINEMETA, catalogsOf } from "../addons.js";
import * as bridge from "../bridge.js";
import * as simkl from "../simkl.js";
import * as imp from "../importers.js";
import { checkForUpdate, installUpdate, restartApp } from "../update.js";
import * as sync from "../sync.js";
import { href } from "../router.js";

const TABS = [
  ["appearance", "Appearance", "sun"],
  ["account", "Account", "users"],
  ["addons", "Addons", "plus"],
  ["playback", "Playback", "play"],
  ["downloads", "Downloads", "download"],
  ["simkl", "Simkl", "refresh"],
  ["import", "Import", "link"],
  ["together", "Watch together", "users"],
  ["about", "About", "film"],
];

const set = (path, value) =>
  mutate((s) => {
    const parts = path.split(".");
    let o = s.settings;
    for (const p of parts.slice(0, -1)) o = o[p];
    o[parts.at(-1)] = value;
  });

function Row({ title, hint, children }) {
  return html`<div class="srow"><div class="srow-label"><div class="srow-title">${title}</div>${hint ? html`<div class="srow-hint">${hint}</div>` : null}</div><div class="srow-control">${children}</div></div>`;
}

// ---------- Appearance ----------

function ThemeCard({ id, name, selected, a }) {
  const { vars } = themeVars({ ...a, theme: id, hue: null }, true);
  const style = Object.fromEntries(Object.entries(vars).filter(([k]) => ["--ground", "--surface", "--raised", "--text", "--accent", "--control"].includes(k)));
  return html`<button class=${"theme-card" + (selected ? " on" : "")} role="radio" aria-checked=${selected} onClick=${() => set("appearance.theme", id)} style=${style}>
    <span class="theme-prev"><i class="tp-side"></i><i class="tp-main"><b class="tp-a"></b><b class="tp-b"></b><i class="tp-bar"><u></u></i></i></span>
    <span class="theme-name">${name}</span>
  </button>`;
}

function Appearance() {
  const a = useApp().settings.appearance;
  const c = a.custom;
  return html`<div>
    <h2>Themes</h2>
    <div class="theme-grid" role="radiogroup" aria-label="Theme">
      <${ThemeCard} id="system" name="Match system" selected=${a.theme === "system"} a=${a} />
      ${Object.entries(THEMES).map(([id, t]) => html`<${ThemeCard} key=${id} id=${id} name=${t.name} selected=${a.theme === id} a=${a} />`)}
      <${ThemeCard} id="custom" name="Custom" selected=${a.theme === "custom"} a=${a} />
    </div>
    ${a.theme === "custom"
      ? html`<div class="custom-colors">
          ${[["bg", "Background"], ["text", "Text"], ["accent", "Accent"]].map(([k, l]) => html`<label class="color-field"><input type="color" value=${c[k]} onInput=${(e) => set("appearance.custom", { ...c, [k]: e.target.value })} /><span>${l}</span><code>${c[k]}</code></label>`)}
        </div>`
      : null}

    ${a.theme !== "custom"
      ? html`<div class="group"><${Row} title="Data colour" hint="Marks progress, live rooms and what's new. Never buttons or navigation.">
          <div class="swatches" role="radiogroup" aria-label="Accent colour">
            <button class=${"swatch default" + (a.hue == null ? " on" : "")} role="radio" aria-checked=${a.hue == null} aria-label="Theme default" onClick=${() => set("appearance.hue", null)}>Auto</button>
            ${ACCENT_HUES.map((h) => html`<button key=${h.h} role="radio" aria-checked=${a.hue === h.h} aria-label=${h.name} title=${h.name} class=${"swatch" + (a.hue === h.h ? " on" : "")} style=${{ background: `oklch(0.8 0.15 ${h.h})` }} onClick=${() => set("appearance.hue", h.h)} />`)}
          </div>
          <input type="range" min="0" max="360" value=${a.hue ?? 85} aria-label="Accent hue" onInput=${(e) => set("appearance.hue", +e.target.value)} />
        </${Row}></div>`
      : null}

    <h2>Layout</h2>
    <div class="group">
    <${Row} title="Density"><${Segmented} label="Density" value=${a.density} onChange=${(v) => set("appearance.density", v)} options=${[{ value: "compact", label: "Compact" }, { value: "cozy", label: "Cozy" }, { value: "roomy", label: "Roomy" }]} /></${Row}>
    <${Row} title="Poster size"><${Segmented} label="Poster size" value=${a.poster} onChange=${(v) => set("appearance.poster", v)} options=${[{ value: "s", label: "Small" }, { value: "m", label: "Medium" }, { value: "l", label: "Large" }]} /></${Row}>
    <${Row} title="Corners"><${Segmented} label="Corners" value=${a.radius} onChange=${(v) => set("appearance.radius", v)} options=${[{ value: "sharp", label: "Sharp" }, { value: "soft", label: "Soft" }, { value: "round", label: "Round" }]} /></${Row}>
    <${Row} title="Interface size" hint=${a.scale + "%"}><input type="range" min="85" max="130" step="5" value=${a.scale} aria-label="Interface size" onInput=${(e) => set("appearance.scale", +e.target.value)} /></${Row}>
    </div>
    <h2>Type and motion</h2>
    <div class="group">
    <${Row} title="Font"><${Segmented} label="Font" value=${a.font} onChange=${(v) => set("appearance.font", v)} options=${[{ value: "inter", label: "Inter" }, { value: "system", label: "System" }]} /></${Row}>
    <${Row} title="Motion" hint="Reduced keeps fades and drops movement."><${Segmented} label="Motion" value=${a.motion} onChange=${(v) => set("appearance.motion", v)} options=${[{ value: "system", label: "Follow system" }, { value: "full", label: "Full" }, { value: "reduced", label: "Reduced" }]} /></${Row}>
    <${Row} title="Subtitle size" hint=${a.subSize + "%"}>
      <input type="range" min="70" max="180" step="10" value=${a.subSize} aria-label="Subtitle size" onInput=${(e) => set("appearance.subSize", +e.target.value)} />
      <span class="sub-preview" style=${{ fontSize: `calc(var(--cue-size) * 0.55)` }}>Subtitle preview</span>
    </${Row}>
    <${Row} title="Reset"><${Button} onClick=${() => mutate((s) => (s.settings.appearance = { ...s.settings.appearance, theme: "trueblack", hue: null, density: "cozy", poster: "m", radius: "soft", font: "inter", scale: 100, motion: "system", subSize: 100 }))}>Restore defaults</${Button}></${Row}>
    </div>
  </div>`;
}

// ---------- Addons ----------

function Addons() {
  const app = useApp();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const add = async (u) => {
    setBusy(true);
    setErr("");
    try {
      const manifestUrl = normalizeUrl(u);
      if (app.addons.some((a) => a.url === manifestUrl)) throw new Error("That addon is already installed");
      const manifest = await fetchManifest(manifestUrl);
      mutate((s) => s.addons.push({ url: manifestUrl, manifest }));
      toast(`Added ${manifest.name}`);
      setUrl("");
    } catch (e) {
      setErr(e.message);
    }
    setBusy(false);
  };
  const refresh = async (a) => {
    try {
      const manifest = await fetchManifest(a.url);
      clearAddonCache();
      mutate((s) => (s.addons.find((x) => x.url === a.url).manifest = manifest));
      toast(`${manifest.name} refreshed`);
    } catch (e) {
      toast(`Couldn't refresh: ${e.message}`, { kind: "error" });
    }
  };
  const move = (i, d) => mutate((s) => { const j = i + d; if (j < 0 || j >= s.addons.length) return; [s.addons[i], s.addons[j]] = [s.addons[j], s.addons[i]]; });
  const remove = (a) => {
    const i = app.addons.findIndex((x) => x.url === a.url);
    mutate((s) => (s.addons = s.addons.filter((x) => x.url !== a.url)));
    toast(`Removed ${a.manifest.name}`, { action: { label: "Undo", run: () => mutate((s) => s.addons.splice(i, 0, a)) } });
  };

  return html`<div>
    <h2>Addons</h2>
    <p class="muted">Addons supply catalogs, details, streams and subtitles. They are Stremio-compatible, so any Stremio addon URL works. Only add addons you trust: they see what you browse and play.</p>
    <form class="inline-form" onSubmit=${(e) => (e.preventDefault(), url.trim() && add(url))}>
      <input value=${url} onInput=${(e) => setUrl(e.target.value)} placeholder="https://…/manifest.json or stremio://…" aria-label="Addon URL" />
      <${Button} variant="primary" icon="plus" type="submit" disabled=${busy || !url.trim()}>${busy ? "Checking…" : "Install"}</${Button}>
    </form>
    ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
    ${!app.addons.some((a) => a.url === CINEMETA) ? html`<p><button class="link-btn" onClick=${() => add(CINEMETA)}>Add Cinemeta</button> <span class="muted small">(movie and series catalog)</span></p>` : null}
    <ul class="addon-list">
      ${app.addons.map((a, i) => {
        const res = [...new Set((a.manifest.resources || []).map((r) => r.name || r))];
        return html`<li class="addon" key=${a.url}>
          ${a.manifest.logo ? html`<img src=${a.manifest.logo} alt="" />` : html`<div class="addon-logo"><${Icon} name="plus" /></div>`}
          <div class="addon-body">
            <div class="addon-name">${a.manifest.name} <span class="muted small">v${a.manifest.version}</span></div>
            ${a.manifest.description ? html`<div class="muted small clamp">${a.manifest.description}</div>` : null}
            <div class="chips">${res.map((r) => html`<span class="pill">${r}</span>`)}<span class="muted small">${catalogsOf(a).length} catalog${catalogsOf(a).length === 1 ? "" : "s"}</span></div>
          </div>
          <div class="addon-actions">
            <${IconButton} icon="up" label="Ask this addon earlier" disabled=${i === 0} onClick=${() => move(i, -1)} />
            <${IconButton} icon="down" label="Ask this addon later" disabled=${i === app.addons.length - 1} onClick=${() => move(i, 1)} />
            <${IconButton} icon="refresh" label="Refresh manifest" onClick=${() => refresh(a)} />
            <${IconButton} icon="trash" label="Remove addon" onClick=${() => remove(a)} />
          </div>
        </li>`;
      })}
      ${app.addons.length === 0 ? html`<li class="muted">No addons yet.</li>` : null}
    </ul>
  </div>`;
}

// ---------- Playback / Downloads ----------

const LANGS = [["eng", "English"], ["spa", "Spanish"], ["fre", "French"], ["ger", "German"], ["ita", "Italian"], ["por", "Portuguese"], ["dut", "Dutch"], ["pol", "Polish"], ["rus", "Russian"], ["tur", "Turkish"], ["ara", "Arabic"], ["jpn", "Japanese"], ["kor", "Korean"], ["chi", "Chinese"], ["swe", "Swedish"]];

function Playback() {
  const p = useApp().settings.player;
  const { mpv, mpvInside, external } = useLive();
  const android = bridge.isAndroid;
  const other = mpv || external;
  const langs = html`${LANGS.map(([c, n]) => html`<option value=${c}>${n}</option>`)}`;
  return html`<div>
    <h2>Choosing a stream</h2>
    <div class="group">
    <${Row} title="Pick the stream for me" hint="Play chooses the best stream from your addons. “Choose stream” still shows the full list.">
      <${Switch} checked=${p.autoPick} label="Pick the stream for me" onChange=${(v) => set("player.autoPick", v)} />
    </${Row}>
    <${Row} title="Quality" hint="The best stream at or below this. If there is nothing that low, the lowest above it.">
      <${Segmented} label="Quality" value=${p.quality} onChange=${(v) => set("player.quality", v)} options=${QUALITY_OPTIONS.map((o) => ({ value: o.value, label: o.value === "auto" ? "Best" : o.label }))} />
    </${Row}>
    <${Row} title="Prefer embedded subtitles" hint="Within the chosen quality, streams that carry subtitles (MSubs, Multi Subs…) come first. Burned-in subtitles never count.">
      <${Switch} checked=${p.preferSubs} label="Prefer embedded subtitles" onChange=${(v) => set("player.preferSubs", v)} />
    </${Row}>
    <${Row} title="Keep the same source for a series" hint="Episodes reuse the last one's release and provider, then its provider and quality.">
      <${Switch} checked=${p.reuseSource} label="Keep the same source for a series" onChange=${(v) => set("player.reuseSource", v)} />
    </${Row}>
    </div>

    <h2>Audio and subtitles</h2>
    <div class="group">
    <${Row} title="Audio language" hint=${android ? "Streams listing it rank higher. “Original” leaves the file's default." : "Streams listing it rank higher, and mpv starts on that track. “Original” leaves the file's default."}>
      <select value=${p.audioLang} onChange=${(e) => set("player.audioLang", e.target.value)} aria-label="Audio language"><option value="original">Original</option>${langs}</select>
    </${Row}>
    <${Row} title="Subtitle language"><select value=${p.subLang} onChange=${(e) => set("player.subLang", e.target.value)} aria-label="Subtitle language">${langs}</select></${Row}>
    <${Row} title="Subtitles" hint="“When needed” shows subtitles only if the audio isn't in your subtitle language. Full tracks beat forced or SDH ones, and a track you pick by hand is remembered for that series.">
      <${Segmented} label="Subtitles" value=${p.subMode} onChange=${(v) => set("player.subMode", v)} options=${[{ value: "foreign", label: "When needed" }, { value: "always", label: "Always" }, { value: "off", label: "Off" }]} />
    </${Row}>
    </div>

    <h2>Player</h2>
    <div class="group">
    <${Row} title="Player" hint=${mpv ? "Auto sends HEVC, Dolby Vision, Atmos and MKV streams to mpv, and everything else to the built-in player." : external ? "Auto sends HEVC, Dolby Vision, Atmos and MKV streams to your video player app, and everything else to the built-in player." : android ? "No video player app is installed, so everything plays in the built-in player. Most debrid streams need one." : "mpv isn't installed, so everything plays in the built-in player. Most debrid streams need mpv."}>
      <${Segmented} label="Player" value=${p.engine} onChange=${(v) => set("player.engine", v)} options=${[{ value: "auto", label: "Auto" }, { value: "mpv", label: android && !mpv ? "Other app" : "mpv" }, { value: "builtin", label: "Built-in" }]} />
    </${Row}>
    ${!android && !bridge.isWindows && mpv
      ? html`<${Row} title="Play mpv inside Aperture" hint=${mpvInside ? "Videos play in this window with Aperture's controls. Off opens mpv in its own window." : "Needs libmpv: sudo dnf install mpv-libs, then restart Aperture. Until then mpv opens in its own window."}>
          <${Switch} checked=${p.inside && mpvInside} disabled=${!mpvInside} label="Play mpv inside Aperture" onChange=${(v) => set("player.inside", v)} />
        </${Row}>`
      : null}
    <${Row} title="Skip intros and credits" hint="Shows a Skip button during intros, recaps and end credits when a community database (IntroDB, AniSkip) or the file's chapters know where they are. Automatic jumps over them the first time playback reaches one.">
      <${Segmented} label="Skip intros and credits" value=${p.skip || "button"} onChange=${(v) => set("player.skip", v)} options=${[{ value: "button", label: "Button" }, { value: "auto", label: "Automatic" }, { value: "off", label: "Off" }]} />
    </${Row}>
    <${Row} title="Play next episode automatically" hint="Starts the next episode from the same source when one ends.">
      <${Switch} checked=${p.autoNext} label="Autoplay next" onChange=${(v) => set("player.autoNext", v)} />
    </${Row}>
    ${android
      ? html`<${Row} title="Video player app" hint=${external ? "Found. Streams open in it, and mpv-android, MX Player and VLC tell Aperture where you stopped, so resume and Simkl keep working." : "Install mpv, VLC or MX Player for codecs the built-in player can't handle (HEVC, AC3, DTS)."}>
          ${external ? html`<span class="pill ok">Player ready</span>` : html`<span class="pill">None found</span>`}
        </${Row}>`
      : html`<${Row} title="mpv" hint=${mpv ? "Found. It starts from Aperture and is controlled from the Now Playing bar." : "Install it for codecs the built-in player can't handle (HEVC, AC3, DTS)."}>
          ${mpv ? html`<span class="pill ok">mpv ready</span>` : html`<code>${bridge.mpvInstallCmd}</code>`}
        </${Row}>`}
    </div>
    ${android ? html`<h3>Touch (built-in player)</h3>
    <dl class="keys">${[["Tap", "Show or hide the controls"], ["Double-tap the left or right side", "Back or forward 10 s"], ["Double-tap the middle", "Play or pause"]].map(([k, d]) => html`<div key=${k}><dt>${k}</dt><dd>${d}</dd></div>`)}</dl>` : html`<h3>Keyboard (built-in player)</h3>
    <dl class="keys">
      ${[["Space / K", "Play or pause"], ["← / J", "Back 10 s (Shift: 30 s)"], ["→ / L", "Forward 10 s (Shift: 30 s)"], ["↑ ↓", "Volume"], ["M", "Mute"], ["F", "Full screen"], ["C", "Subtitles on or off"], ["N", "Next episode"], ["[ ]", "Slower or faster"], ["Esc", "Leave full screen or the player"], ["/", "Search"]].map(([k, d]) => html`<div><dt><kbd>${k}</kbd></dt><dd>${d}</dd></div>`)}
    </dl>`}
  </div>`;
}

function Downloads() {
  const d = useApp().settings.downloads;
  const { downloadDir } = useLive();
  const [dir, setDir] = useState(d.dir);
  const apply = async (patch) => {
    const next = { ...d, ...patch };
    mutate((s) => (s.settings.downloads = next));
    try {
      const used = await bridge.downloads.config(next.dir, next.max);
      useLiveSet(used);
    } catch (e) {
      toast(e.message, { kind: "error" });
    }
  };
  return html`<div>
    <h2>Downloads</h2>
    <div class="group">
    ${bridge.isAndroid
      ? html`<${Row} title="Saved in the app" hint="Downloads live in Aperture's own storage, so they need no permission and are removed when you uninstall. Play them from the Downloads tab."><span class="pill">Inside the app</span></${Row}>`
      : html`<${Row} title="Save to" hint=${downloadDir ? `Currently ${downloadDir}` : "Defaults to ~/Videos/Aperture"}>
      <span class="with-btn"><input value=${dir} onInput=${(e) => setDir(e.target.value)} onBlur=${() => dir !== d.dir && apply({ dir })} placeholder="~/Videos/Aperture" aria-label="Download folder" />
      <${Button} onClick=${() => downloadDir && bridge.sys.openPath(downloadDir).catch((e) => toast(e.message, { kind: "error" }))}>Open</${Button}></span>
    </${Row}>`}
    <${Row} title="Downloads at once" hint="The rest wait in the queue."><${Segmented} label="Concurrent downloads" value=${d.max} onChange=${(v) => apply({ max: v })} options=${[1, 2, 3, 4].map((n) => ({ value: n, label: String(n) }))} /></${Row}>
    </div>
    <p class="muted small">Only direct links download. HLS playlists (.m3u8) can be watched but not saved yet. Unfinished files resume where they stopped.</p>
  </div>`;
}
import { live } from "../store.js";
const useLiveSet = (dir) => live.set((s) => ({ ...s, downloadDir: dir }));

// ---------- Account ----------

function Account() {
  const app = useApp();
  const st = useLive().sync;
  const a = app.settings.account;
  const [mode, setMode] = useState("signin");
  const [f, setF] = useState({ server: a.server, username: "", passphrase: "", code: "" });
  const [working, setWorking] = useState(false);
  const [err, setErr] = useState("");
  const field = (k) => ({ value: f[k], onInput: (e) => setF({ ...f, [k]: e.target.value }) });

  async function submit(e) {
    e.preventDefault();
    setErr("");
    setWorking(true);
    try {
      await (mode === "signup" ? sync.register(f) : sync.signIn(f));
      setF({ ...f, passphrase: "", code: "" });
    } catch (x) {
      setErr(x.message);
    } finally {
      setWorking(false);
    }
  }
  async function syncNow() {
    setErr("");
    try {
      await sync.syncNow();
    } catch (x) {
      setErr(x.message);
    }
  }

  if (a.token) {
    return html`<div>
      <h2>Account</h2>
      <div class="group">
        <${Row} title=${`Signed in as ${a.user}`} hint=${a.lastSync ? `Last synced ${ago(a.lastSync)} · ${a.server.replace(/^https?:\/\//, "")}` : "Not synced yet"}>
          <${Button} icon="refresh" disabled=${st.busy} onClick=${syncNow}>${st.busy ? "Syncing…" : "Sync now"}</${Button}>
          <${Button} variant="danger" onClick=${() => sync.signOut()}>Sign out</${Button}>
        </${Row}>
        <${Row} title="Sync automatically" hint="Shortly after something changes, when you return to the app and when you close it.">
          <${Switch} checked=${a.auto} label="Sync automatically" onChange=${(v) => set("account.auto", v)} />
        </${Row}>
      </div>
      ${err || st.error ? html`<p class="error-text" role="alert">${err || st.error}</p>` : null}
      <p class="muted small">Syncs your library, shelves, progress, watched titles, addons, playback and theme choices. Download folders, the player engine and display size stay on each device. Everything is encrypted on this device with your passphrase before it is uploaded, so the server can't read it. Forget the passphrase and the synced data can't be recovered.</p>
    </div>`;
  }

  return html`<div>
    <h2>Account</h2>
    <p class="muted">Keep your progress on your own sync server and share it with the phone app. Set the server up once from the <code>server/</code> folder in the repo; it runs on Cloudflare and your PC doesn't need to be on.</p>
    <div class="group"><${Row} title="I want to"><${Segmented} label="Account action" value=${mode} onChange=${setMode} options=${[{ value: "signin", label: "Sign in" }, { value: "signup", label: "Create account" }]} /></${Row}></div>
    <form class="panel" onSubmit=${submit}>
      <label class="field"><span class="field-label">Server</span><input ...${field("server")} placeholder="aperture-sync.yourname.workers.dev" aria-label="Sync server" autocomplete="url" spellcheck="false" /></label>
      <label class="field"><span class="field-label">Username</span><input ...${field("username")} aria-label="Username" autocomplete="username" spellcheck="false" /></label>
      <label class="field"><span class="field-label">Passphrase</span><input type="password" ...${field("passphrase")} aria-label="Passphrase" autocomplete=${mode === "signup" ? "new-password" : "current-password"} />
        ${mode === "signup" ? html`<span class="field-hint">Use something long. It encrypts your data, and it can't be reset.</span>` : null}</label>
      ${mode === "signup" ? html`<label class="field"><span class="field-label">Sign-up code</span><input ...${field("code")} aria-label="Sign-up code" autocomplete="off" spellcheck="false" /><span class="field-hint">The SIGNUP_CODE you set when deploying the server.</span></label>` : null}
      <${Button} variant="primary" type="submit" disabled=${working || !f.server.trim() || !f.username.trim() || !f.passphrase || (mode === "signup" && !f.code)}>${working ? "Working…" : mode === "signup" ? "Create account" : "Sign in"}</${Button}>
    </form>
    ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
  </div>`;
}

// ---------- Import ----------

const SOURCES = { stremio: "Stremio", nuvio: "Nuvio" };
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function Import() {
  const app = useApp();
  const [source, setSource] = useState("stremio");
  const [f, setF] = useState({ email: "", password: "" });
  const [working, setWorking] = useState("");
  const [err, setErr] = useState("");
  const [plan, setPlan] = useState(null);
  const [nv, setNv] = useState({ token: "", profiles: [], profile: 1 });
  const [opts, setOpts] = useState({ history: true, library: true });
  const [picked, setPicked] = useState(new Set());
  const [result, setResult] = useState("");
  const field = (k) => ({ value: f[k], onInput: (e) => { const v = e.target.value; setF((prev) => ({ ...prev, [k]: v })); } });
  const name = SOURCES[source];

  const show = (p) => {
    setPlan(p);
    setPicked(new Set(p.addons.filter((a) => !app.addons.some((x) => x.url === a.url)).map((a) => a.url)));
  };
  const reset = () => (setPlan(null), setNv({ token: "", profiles: [], profile: 1 }), setErr(""));

  async function look(e) {
    e.preventDefault();
    setErr("");
    setResult("");
    setWorking(`Signing in to ${name}…`);
    try {
      if (source === "stremio") {
        const key = await imp.stremioLogin(f.email.trim(), f.password);
        setWorking("Reading your Stremio library…");
        show(await imp.fetchStremio(key));
      } else {
        const token = await imp.nuvioLogin(f.email.trim(), f.password);
        const profiles = await imp.nuvioProfiles(token);
        const profile = profiles[0]?.index ?? 1;
        setNv({ token, profiles, profile });
        setWorking("Reading your Nuvio history…");
        show(await imp.fillMissingNames(await imp.fetchNuvio(token, profile)));
      }
      setF((prev) => ({ ...prev, password: "" }));
    } catch (x) {
      setErr(x.message);
    }
    setWorking("");
  }
  async function switchProfile(profile) {
    setNv({ ...nv, profile });
    setWorking("Reading that profile…");
    setErr("");
    try {
      show(await imp.fillMissingNames(await imp.fetchNuvio(nv.token, profile)));
    } catch (x) {
      setErr(x.message);
    }
    setWorking("");
  }
  function run() {
    const n = imp.applyPlan(plan, { ...opts, addons: [...picked] });
    const parts = [n.watched && plural(n.watched, "watched title"), n.progress && plural(n.progress, "unfinished title"), n.library && plural(n.library, "library title"), n.addons && plural(n.addons, "addon")].filter(Boolean);
    setResult(parts.length ? `Imported ${parts.join(", ")} from ${name}.` : `Nothing new to import from ${name}. You already have all of it.`);
    toast(`${name} import done`);
    reset();
  }
  const toggleAddon = (url, on) => {
    const next = new Set(picked);
    on ? next.add(url) : next.delete(url);
    setPicked(next);
  };

  const d = plan && imp.describePlan(plan);
  return html`<div>
    <h2>Import</h2>
    <p class="muted">Bring your watch history, progress and library over from another app, plus your addons from Stremio. Nothing in Aperture is overwritten: the import only fills gaps, and nothing changes in your ${name} account.</p>
    <div class="group"><${Row} title="Import from"><${Segmented} label="Import from" value=${source} onChange=${(v) => (setSource(v), reset(), setResult(""))} options=${Object.entries(SOURCES).map(([value, label]) => ({ value, label }))} /></${Row}></div>
    ${!plan
      ? html`<form class="panel import-form" onSubmit=${look}>
          <label class="field"><span class="field-label">${name} email</span><input ...${field("email")} inputmode="email" aria-label=${`${name} email`} autocomplete="username" spellcheck="false" /></label>
          <label class="field"><span class="field-label">Password</span><input ...${field("password")} type="password" aria-label=${`${name} password`} autocomplete="current-password" />
            <span class="field-hint">Sent only to ${name}, used once for this import, and never saved.${source === "stremio" ? " Signed up with Google or Facebook? Set a password in your Stremio account settings first." : ""}</span></label>
          <${Button} variant="primary" type="submit" disabled=${!!working || !f.email.trim() || !f.password}>${working || "Sign in and look"}</${Button}>
        </form>`
      : html`
          ${nv.profiles.length > 1
            ? html`<div class="group"><${Row} title="Nuvio profile"><select value=${nv.profile} disabled=${!!working} aria-label="Nuvio profile" onChange=${(e) => switchProfile(+e.target.value)}>${nv.profiles.map((p) => html`<option value=${p.index}>${p.name}</option>`)}</select></${Row}></div>`
            : null}
          <h3>What ${name} has</h3>
          <div class="group">
            <${Row} title="Watch history" hint=${`${plural(d.movies, "film")} and ${plural(d.episodes, "episode")} watched, ${d.inProgress} in progress`}>
              <${Switch} checked=${opts.history} label="Import watch history" onChange=${(v) => setOpts({ ...opts, history: v })} />
            </${Row}>
            <${Row} title="Library" hint=${`${plural(d.library, "saved title")}, added to your Aperture library`}>
              <${Switch} checked=${opts.library} label="Import library" onChange=${(v) => setOpts({ ...opts, library: v })} />
            </${Row}>
          </div>
          ${plan.addons.length
            ? html`<h3>Addons</h3>
                <div class="group">
                  ${plan.addons.map((a) => {
                    const have = app.addons.some((x) => x.url === a.url);
                    return html`<${Row} key=${a.url} title=${a.manifest.name || a.url} hint=${have ? "Already installed" : a.manifest.description || ""}>
                      <${Switch} checked=${have || picked.has(a.url)} disabled=${have} label=${`Import ${a.manifest.name || "addon"}`} onChange=${(v) => toggleAddon(a.url, v)} />
                    </${Row}>`;
                  })}
                </div>`
            : null}
          ${d.skipped ? html`<p class="muted small">${plural(d.skipped, "show")} had watched episodes that couldn't be matched to Cinemeta's episode list, so ${d.skipped === 1 ? "it was" : "they were"} left out.</p>` : null}
          <div class="actions import-actions">
            <${Button} variant="primary" icon="check" disabled=${!!working || (!opts.history && !opts.library && !picked.size)} onClick=${run}>${working || "Import"}</${Button}>
            <${Button} onClick=${reset}>Cancel</${Button}>
          </div>`}
    ${result ? html`<p class="ok-text" role="status">${result}</p>` : null}
    ${err ? html`<p class="error-text" role="alert">${err}</p>` : null}
  </div>`;
}

// ---------- Simkl ----------

function Simkl() {
  const app = useApp();
  const s = app.settings.simkl;
  const linked = !!s.token;
  const [cid, setCid] = useState(s.clientId);
  const [pin, setPin] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [err, setErr] = useState("");
  const abort = useRef(null);
  useEffect(() => () => abort.current?.abort(), []);
  // After Reconnect the form comes back: start it from the saved client ID.
  useEffect(() => {
    if (!linked && !cid && s.clientId) setCid(s.clientId);
  }, [linked, s.clientId]);

  const connect = async (e) => {
    e.preventDefault();
    setErr("");
    set("simkl.clientId", cid.trim());
    try {
      const p = await simkl.startPin(cid.trim());
      setPin(p);
      abort.current = new AbortController();
      const token = await simkl.waitForPin(cid.trim(), p, abort.current.signal);
      setPin(null);
      if (token) {
        await simkl.saveLogin(cid.trim(), token);
        toast("Simkl connected. Syncing…");
        const r = await simkl.syncNow();
        setResult(summary(r));
      } else if (!abort.current.signal.aborted) setErr("The code expired. Try again.");
    } catch (e2) {
      setPin(null);
      setErr(e2.message);
    }
  };
  const summary = (r) => `Pushed ${r.pushed}, pulled ${r.movies} film${r.movies === 1 ? "" : "s"} and ${r.episodes} episode${r.episodes === 1 ? "" : "s"}${r.planned ? `, ${r.planned} on your watchlist` : ""}${r.skipped ? `. ${r.skipped} had no IMDb id and were skipped` : ""}.`;
  const sync = async () => {
    setBusy(true);
    setErr("");
    try {
      setResult(summary(await simkl.syncNow()));
    } catch (e) {
      setErr(simkl.isReadOnlyError(e) ? "readonly" : `Sync failed: ${e.message}`);
    }
    setBusy(false);
  };
  const sendLib = async () => {
    setBusy(true);
    setErr("");
    try {
      const n = await simkl.sendLibrary();
      setResult(n ? `Added ${n} title${n === 1 ? "" : "s"} to Plan to Watch on Simkl.` : "Simkl already has everything in your library.");
    } catch (e) {
      setErr(simkl.isReadOnlyError(e) ? "readonly" : `Couldn't send your library: ${e.message}`);
    }
    setBusy(false);
  };
  const openUrl = (u) => bridge.sys.openUrl(u);

  return html`<div>
    <h2>Simkl</h2>
    ${!linked
      ? html`<p class="muted">Keeps what you've watched in step with Simkl. Aperture talks to Simkl directly with your own app credentials. Nothing passes through anyone else.</p>
          <ol class="steps">
            <li>Open <button class="link-btn" onClick=${() => openUrl("https://simkl.com/settings/developer/")}>simkl.com/settings/developer</button> and create an app (any name; redirect URI <code>urn:ietf:wg:oauth:2.0:oob</code>).</li>
            <li>Paste its <b>Client ID</b> below and press Connect.</li>
            <li>Enter the code Simkl shows you at simkl.com/pin.</li>
          </ol>
          <form class="inline-form" onSubmit=${connect}>
            <input value=${cid} onInput=${(e) => setCid(e.target.value)} placeholder="Client ID" aria-label="Simkl client ID" autocomplete="off" />
            <${Button} variant="primary" type="submit" disabled=${!cid.trim() || !!pin}>Connect</${Button}>
          </form>
          ${pin
            ? html`<div class="pin" role="status"><div class="pin-code">${pin.user_code}</div>
                <p>Enter this code at <button class="link-btn" onClick=${() => openUrl(pin.open_url || pin.verification_url)}>${pin.verification_url}</button>. Waiting for you…</p>
                <${Button} onClick=${() => (abort.current?.abort(), setPin(null))}>Cancel</${Button}></div>`
            : null}`
      : html`<div class="group"><${Row} title=${s.user ? `Connected as ${s.user}` : "Connected"} hint=${s.lastSync ? `Last synced ${ago(s.lastSync)}` : "Not synced yet"}>
            <${Button} icon="refresh" disabled=${busy} onClick=${sync}>${busy ? "Syncing…" : "Sync now"}</${Button}>
            <${Button} variant="danger" onClick=${() => (simkl.logout(), setResult(""))}>Disconnect</${Button}>
          </${Row}>
          <${Row} title="Sync automatically" hint="When a title finishes, when you leave the player and when you close Aperture. Also once at startup.">
            <${Switch} checked=${s.autoSync} label="Sync automatically" onChange=${(v) => set("simkl.autoSync", v)} />
          </${Row}>
          <${Row} title="Scrobble while watching" hint="Tells Simkl what you're watching right now, and marks it watched near the end."><${Switch} checked=${s.autoScrobble} label="Scrobble" onChange=${(v) => set("simkl.autoScrobble", v)} /></${Row}>
          <${Row} title="Library on Simkl" hint="Adding to your library puts a title on Simkl's Plan to Watch, and removing it takes it off. This sends any library titles Simkl doesn't have yet. Titles you've started or finished there are never changed.">
            <${Button} disabled=${busy} onClick=${sendLib}>Send library</${Button}>
          </${Row}>
          <${Row} title="Waiting to upload" hint="Changes made offline are kept and sent next time.">${s.pending.length ? `${s.pending.length} change${s.pending.length === 1 ? "" : "s"}` : "Nothing"}</${Row}></div>`}
    ${result ? html`<p class="ok-text" role="status">${result}</p>` : null}
    ${err === "readonly"
      ? html`<div class="error-text" role="alert"><p>Simkl only let Aperture read your history, so it refuses uploads. Reconnect once to allow them${s.pending.length ? `; your ${s.pending.length} waiting change${s.pending.length === 1 ? " is" : "s are"} kept and sent straight after` : ""}.</p>
          <${Button} variant="primary" icon="refresh" onClick=${() => (simkl.reconnect(), setErr(""), setResult(""))}>Reconnect</${Button}></div>`
      : err
        ? html`<p class="error-text" role="alert">${err}</p>`
        : null}
    <p class="muted small">Syncs watched films and episodes both ways, plus your plan-to-watch list (shown as the “Simkl watchlist” shelf). Titles need an IMDb id on Simkl to match.</p>
  </div>`;
}

function TogetherSettings() {
  const t = useApp().settings.together;
  return html`<div>
    <h2>Watch together</h2>
    <div class="group">
    <${Row} title="Display name" hint="Shown to everyone in a room."><input value=${t.name} maxlength="32" placeholder="Guest" onInput=${(e) => set("together.name", e.target.value)} aria-label="Display name" /></${Row}>
    <${Row} title="Hosting port" hint="TCP port your room listens on. Friends need to reach it.">
      <input type="number" min="1024" max="65535" value=${t.port} aria-label="Port"
        onChange=${(e) => {
          // Clamp once the number is finished (blur, Enter or the arrows), not on every keystroke.
          const port = Math.max(1024, Math.min(65535, Math.round(+e.target.value) || 8787));
          e.target.value = port;
          set("together.port", port);
        }} />
    </${Row}>
    </div>
    ${bridge.isWindows
      ? html`<p class="muted small">Windows Firewall asks the first time you host a room. Allow Aperture on <b>Private networks</b> so friends on your network can join.</p>`
      : html`<p class="muted small">Fedora's firewall blocks incoming connections by default. To let friends on your network in: <code>sudo firewall-cmd --add-port=${t.port}/tcp</code>. Add <code>--permanent</code> to keep it.</p>`}
  </div>`;
}

function Updates() {
  const app = useApp();
  const { update: u } = useLive();
  const [version, setVersion] = useState("");
  useEffect(() => void bridge.update.version().then(setVersion).catch(() => {}), []);
  if (!bridge.update.supported) return null;
  const line = {
    checking: "Checking…",
    uptodate: "You're up to date.",
    available: u.info ? `Aperture ${u.info.version} is available.` : "",
    downloading: "Downloading the update…",
    installing: "Installing…",
    handoff: "Waiting for Android's installer.",
    ready: "Installed. Restart to use it.",
    error: u.error,
  }[u.status] || (app.settings.update.lastCheck ? `Last checked ${ago(app.settings.update.lastCheck)}.` : "");
  return html`<div class="group">
    <${Row} title=${`Aperture ${version}`} hint=${line}>
      ${u.status === "available" ? html`<${Button} variant="primary" icon="download" onClick=${installUpdate}>Install ${u.info?.version}</${Button}>` : null}
      ${u.status === "ready" ? html`<${Button} variant="primary" icon="refresh" onClick=${restartApp}>Restart now</${Button}>` : null}
      <${Button} icon="refresh" disabled=${["checking", "downloading", "installing"].includes(u.status)} onClick=${() => checkForUpdate({ manual: true })}>Check for updates</${Button}>
    </${Row}>
    <${Row} title="Check automatically" hint="Looks for a new version when Aperture starts and every few hours, and asks before installing anything. Every update is checked against the maintainer's signature first.">
      <${Switch} checked=${app.settings.update.auto} label="Check for updates automatically" onChange=${(v) => set("update.auto", v)} />
    </${Row}>
  </div>`;
}

function About() {
  return html`<div>
    <h2>About</h2>
    <${Updates} />
    <p>Aperture is a native client for Stremio-compatible addons, for Linux, Windows and Android. It talks the open addon protocol and is not affiliated with Stremio or Nuvio.</p>
    <p class="muted">${bridge.isAndroid ? "Android shell: Tauri + the system WebView." : "Desktop shell: Tauri + WebKitGTK."} Core (downloads, rooms, networking): Rust. Interface: Preact.</p>
    <p class="muted">${bridge.isDesktop ? (bridge.isAndroid ? "Running in the Android app." : "Running in the desktop app.") : "Running in a browser preview: downloads are simulated and room hosting is unavailable."}</p>
  </div>`;
}

export function Settings({ tab }) {
  const Body = { appearance: Appearance, account: Account, addons: Addons, playback: Playback, downloads: Downloads, simkl: Simkl, import: Import, together: TogetherSettings, about: About }[tab] || Appearance;
  return html`<div class="page settings">
    <div class="page-head"><h1>Settings</h1></div>
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="Settings sections">
        ${TABS.map(([id, label, icon]) => html`<a key=${id} href=${href("settings", id)} class=${tab === id ? "active" : ""} aria-current=${tab === id ? "page" : undefined}><${Icon} name=${icon} size=${16} />${label}</a>`)}
      </nav>
      <div class="settings-body"><${Body} /></div>
    </div>
  </div>`;
}
