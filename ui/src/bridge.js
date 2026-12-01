// One interface for two worlds: the Tauri desktop shell, and a plain browser
// (dev mode) where Rust-backed features are simulated or unavailable.
import { uid } from "./util.js";

const T = window.__TAURI__;
function isAndroidUA() {
  return /Android/i.test(navigator.userAgent);
}
/** True inside the Tauri shell, on any platform (Linux desktop or Android). */
export const isDesktop = !!(T && T.core);
const params = new URLSearchParams(location.search);
/** Windows desktop (`?windows` simulates it in a browser). */
export const isWindows = !isAndroidUA() && (/Windows/i.test(navigator.userAgent) || (!isDesktop && params.has("windows")));
/** How to get mpv on this desktop, for hints. */
export const mpvInstallCmd = isWindows ? "winget install mpv" : "sudo dnf install mpv";

/** Android app. `?android` simulates it in a desktop browser so the phone UI can be checked. */
export const isAndroid = (isDesktop && /Android/i.test(navigator.userAgent)) || (!isDesktop && params.has("android"));
/** The small Kotlin bridge in MainActivity (absent on desktop and in a browser). */
const native = isDesktop && isAndroid ? window.ApertureAndroid : null;
/** Android TV / Google TV: the same app, driven by a remote. `?tv` simulates it in a browser. */
export const isTelevision = isAndroid && (!!native?.isTelevision?.() || (!isDesktop && params.has("tv")));

const invoke = async (cmd, args) => {
  try {
    return await T.core.invoke(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e?.message || String(e));
  }
};

export async function http({ url, method = "GET", headers = {}, body, timeout = 15000 }) {
  const payload = { url, method, headers, body: body ?? null, timeout_ms: timeout };
  if (isDesktop) return invoke("http_fetch", { req: payload });
  const r = await fetch("/__fetch", { method: "POST", body: JSON.stringify(payload) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}

export async function httpJson(opts) {
  const r = await http(opts);
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`HTTP ${r.status}`);
    err.status = r.status;
    err.body = r.body;
    throw err;
  }
  try {
    return JSON.parse(r.body);
  } catch {
    throw new Error("The server did not return valid JSON");
  }
}

export const state = {
  load: async () => {
    if (isDesktop) return invoke("state_load");
    // Dev-only: ?seed=demo loads sample data from the dev server (replaces saved state).
    if (new URLSearchParams(location.search).get("seed") === "demo") {
      return JSON.stringify(await (await fetch("/__seed")).json());
    }
    return localStorage.getItem("aperture.state");
  },
  save: async (text) => {
    if (isDesktop) await invoke("state_save", { text });
    else localStorage.setItem("aperture.state", text);
  },
};

// ---------- downloads ----------

const dlListeners = new Set();
let mock = null;

function emitMock() {
  dlListeners.forEach((f) => f(mock.items.map((i) => ({ ...i }))));
}

function startMock() {
  if (mock) return;
  mock = { items: [], timer: setInterval(tickMock, 250) };
}

function tickMock() {
  let changed = false;
  for (const it of mock.items) {
    if (it.status === "downloading") {
      it.downloaded = Math.min(it.total, it.downloaded + 4_000_000);
      it.speed = 16_000_000;
      if (it.downloaded >= it.total) {
        it.status = "done";
        it.speed = 0;
      }
      changed = true;
    }
  }
  const active = mock.items.filter((i) => i.status === "downloading").length;
  for (const it of mock.items) {
    if (it.status === "queued" && active < mock.max) {
      it.status = "downloading";
      changed = true;
      break;
    }
  }
  if (changed) emitMock();
}

export const downloads = {
  async list() {
    if (isDesktop) return invoke("downloads_list");
    startMock();
    return mock.items.map((i) => ({ ...i }));
  },
  async add(req) {
    if (isDesktop) return invoke("downloads_add", { req });
    startMock();
    if (/\.m3u8(\?|$)/.test(req.url)) throw new Error("Playlist (HLS) streams can't be downloaded yet");
    const it = {
      id: uid(), url: req.url, title: req.title, filename: req.title + ".mp4", path: "",
      total: 180_000_000, downloaded: 0, status: "queued", error: null, speed: 0,
      added_at: Date.now(), meta: req.meta || {},
    };
    mock.max = mock.max || 2;
    mock.items.push(it);
    emitMock();
    return it;
  },
  async act(cmd, id, extra = {}) {
    if (isDesktop) return invoke("downloads_" + cmd, { id, ...extra });
    startMock();
    const it = mock.items.find((i) => i.id === id);
    if (cmd === "pause" && it && ["downloading", "queued"].includes(it.status)) { it.status = "paused"; it.speed = 0; }
    if (cmd === "resume" && it && ["paused", "failed", "canceled"].includes(it.status)) it.status = "queued";
    if (cmd === "cancel" && it && it.status !== "done") { it.status = "canceled"; it.downloaded = 0; it.speed = 0; }
    if (cmd === "remove") mock.items = mock.items.filter((i) => i.id !== id);
    emitMock();
  },
  async clearFinished() {
    if (isDesktop) return invoke("downloads_clear_finished");
    startMock();
    mock.items = mock.items.filter((i) => !["done", "canceled"].includes(i.status));
    emitMock();
  },
  async config(dir, max) {
    if (isDesktop) return invoke("downloads_config", { dir: dir || null, max: max ?? null });
    startMock();
    mock.max = max || 2;
    return dir || "~/Videos/Aperture (browser preview, nothing is written)";
  },
  async onChange(cb) {
    // On desktop the Tauri listener is the only one; the set is for the browser mock.
    if (isDesktop) {
      return T.event.listen("downloads", (e) => cb(e.payload));
    }
    dlListeners.add(cb);
    return () => dlListeners.delete(cb);
  },
};

// ---------- Watch Together hosting ----------

export const relay = {
  start: async (port) => {
    if (!isDesktop) throw new Error("Hosting needs the desktop app. In the browser, run `bun run relay` and join it as a guest.");
    return invoke("relay_start", { port });
  },
  stop: async () => (isDesktop ? invoke("relay_stop") : undefined),
};

// ---------- system ----------

export const sys = {
  openPath: (path) => {
    if (isAndroid) return Promise.reject(new Error("Android keeps downloads inside the app. Play them from here."));
    return isDesktop ? invoke("open_path", { path }) : Promise.reject(new Error("Only available in the desktop app"));
  },
  /** Open a web page in the system browser. */
  openUrl: async (url) => {
    // Only web pages: on desktop this goes to xdg-open, which would also run file: or app links.
    url = String(url || "");
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = "https://" + url; // "simkl.com/pin"
    if (!/^https?:\/\//i.test(url)) throw new Error("Only web links can be opened");
    if (native) native.openUrl(url);
    else if (isDesktop && !isAndroid) await invoke("open_path", { path: url });
    else window.open(url, "_blank", "noopener");
  },
  /** The system share sheet where there is one; otherwise copy. Returns "shared" | "copied" | "failed". */
  async share(text, title) {
    if (native) {
      native.share(text, title);
      return "shared";
    }
    if (navigator.share && isAndroid) {
      try {
        await navigator.share({ text, title });
        return "shared";
      } catch {
        /* cancelled, or not allowed: fall through to copy */
      }
    }
    return (await sys.copy(text)) ? "copied" : "failed";
  },
  /** Colour the system bars like the page. Only matters on Android. */
  chrome: (ground, lightBars) => native?.setChrome(ground, !!lightBars),
  keepAwake: (on) => native?.keepAwake(!!on),
  // Android: the mpv packaged with the app (it plays inside it). Desktop: an mpv on PATH.
  mpvAvailable: async () => (native ? !!native.mpvAvailable?.() : isDesktop ? invoke("mpv_available") : new URLSearchParams(location.search).has("mpv")),
  assetUrl: (path) => (isDesktop ? T.core.convertFileSrc(path) : null),
  async fullscreen(on) {
    if (native) {
      native.setImmersive(on, true);
      return;
    }
    if (isDesktop && T.window) {
      await T.window.getCurrentWindow().setFullscreen(on);
      return;
    }
    if (on) await document.documentElement.requestFullscreen?.();
    else if (document.fullscreenElement) await document.exitFullscreen();
  },
  copy: async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
};

// ---------- on-screen keyboard (Android) ----------

/** The nearest ancestor that scrolls, or null. */
function scroller(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const o = getComputedStyle(n).overflowY;
    if ((o === "auto" || o === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return null;
}

/** If the keyboard (height `kb`) hides the focused field, scroll it up just enough to show it. */
function revealFocused(kb) {
  const el = document.activeElement;
  if (!kb || !el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
  const hiddenBy = el.getBoundingClientRect().bottom - (window.innerHeight - kb) + 16;
  if (hiddenBy > 0) scroller(el)?.scrollBy({ top: hiddenBy });
}

let keyboard = 0;
/**
 * The keyboard slides over the app instead of shrinking it (MainActivity reports its height in
 * CSS pixels). `--kb` and `html.kb-open` let the layout make room only where it has to.
 */
window.__apertureKeyboard = (px) => {
  keyboard = Math.max(0, Number(px) || 0);
  const root = document.documentElement;
  root.style.setProperty("--kb", `${keyboard}px`);
  root.classList.toggle("kb-open", keyboard > 0);
  requestAnimationFrame(() => revealFocused(keyboard)); // after the padding above has applied
};
if (native) document.addEventListener("focusin", () => keyboard && setTimeout(() => revealFocused(keyboard), 50));

// ---------- updates ----------

/**
 * Self-update. The download, its signature check and the install happen in Rust (the desktop
 * shells) or hand over to Android's installer; this is only the plumbing. `?update` fakes an
 * available update in a browser preview so the prompt can be checked.
 */
export const update = {
  supported: isDesktop || params.has("update"),
  version: async () => (isDesktop ? invoke("app_version") : "0.0.0-preview"),
  async check() {
    if (isDesktop) return invoke("update_check", { androidBuild: native ? native.versionCode() : null });
    return { version: "9.9.9", tag: "v9.9.9", notes: "## New\n- **Skip intro** and credits buttons\n- Updates that ask first\n\n## Fixed\n- Taps on the player no longer pause", name: "x", url: "", sigUrl: "", size: 40_000_000, page: "https://github.com/bbuckleymain/aperture/releases" };
  },
  /** Resolves "restarting", "installed" (restart to use it), "android" (system installer opened) or {error}. */
  async install(info) {
    if (!isDesktop) {
      for (let i = 1; i <= 10; i++) {
        await new Promise((r) => setTimeout(r, 150));
        window.__apertureUpdateProgress?.({ done: i * 4_000_000, total: 40_000_000 });
      }
      return "installed";
    }
    const r = await invoke("update_install", { info });
    if (native && r !== "restarting" && r !== "installed") {
      const e = native.installApk(r);
      return e ? { error: e } : "android";
    }
    return r;
  },
  restart: () => (isDesktop ? invoke("update_restart") : Promise.resolve()),
  async onProgress(cb) {
    if (isDesktop) return T.event.listen("update-progress", (e) => cb(e.payload));
    window.__apertureUpdateProgress = cb;
    return () => (window.__apertureUpdateProgress = null);
  },
};

// ---------- another app's player (Android) ----------

let externalCb = null;
window.__apertureExternalResult = (r) => externalCb?.(r);

/**
 * Android has no mpv to remote-control. Instead the stream goes to whatever video player is
 * installed (mpv-android, VLC, MX Player), and those report where the viewer stopped.
 */
export const external = {
  available: async () => (native ? !!native.hasVideoPlayer() : isAndroid && !isDesktop && params.has("player")),
  /** Resolves to "" when the player opened, or a message to show. */
  async open({ url, title, start = 0, token = 0 }) {
    if (native) return native.openExternal(url, title, Math.round(start * 1000), token) || "";
    if (isAndroid && !isDesktop) {
      window.open(url, "_blank", "noopener");
      return "";
    }
    return "No other player on this device.";
  },
  onResult: (cb) => void (externalCb = cb),
};

// ---------- mpv (external player we remote-control) ----------

const mpvListeners = new Set();
let mpvMock = null;

function emitMpv(ev) {
  mpvListeners.forEach((f) => f(ev));
}

/** Browser dev mode: a pretend mpv so the Now Playing dock can be built and tested. */
function mockMpv(start, title, session) {
  mpvMock?.stop();
  const emit = (e) => emitMpv({ ...e, session });
  const m = { pos: start || 0, dur: 6480, paused: false, speed: 1, volume: 100, timer: null };
  const tracks = [
    { id: 1, kind: "audio", lang: "eng", title: "Atmos", codec: "eac3", selected: true, external: false },
    { id: 2, kind: "audio", lang: "jpn", title: "Stereo", codec: "aac", selected: false, external: false },
    { id: 1, kind: "sub", lang: "eng", title: "SDH", codec: "subrip", selected: false, external: false },
    { id: 2, kind: "sub", lang: "spa", title: null, codec: "subrip", selected: false, external: false },
  ];
  const state = () => emit({ kind: "state", pos: m.pos, dur: m.dur, paused: m.paused, speed: m.speed, volume: m.volume, seeking: false });
  m.timer = setInterval(() => {
    if (!m.paused) m.pos = Math.min(m.dur, m.pos + 0.25 * m.speed);
    state();
    if (m.pos >= m.dur) {
      emit({ kind: "end", reason: "eof" });
      m.stop();
    }
  }, 250);
  m.stop = () => {
    clearInterval(m.timer);
    mpvMock = null;
    emit({ kind: "closed" });
  };
  m.set = (k, v) => {
    if (k === "paused") m.paused = v;
    if (k === "pos") m.pos = Math.max(0, Math.min(m.dur, v));
    if (k === "speed") m.speed = v;
    if (k === "volume") m.volume = v;
    if (k === "track") {
      tracks.filter((t) => t.kind === v.kind).forEach((t) => (t.selected = t.id === v.id));
      emit({ kind: "tracks", tracks: tracks.map((t) => ({ ...t })) });
    }
    state();
  };
  mpvMock = m;
  setTimeout(() => {
    emit({ kind: "tracks", tracks: tracks.map((t) => ({ ...t })) });
    state();
  }, 300);
  void title;
}

export const mpv = {
  /** mpv can draw inside the Aperture window (libmpv installed). Browser preview: `?mpv&inside`. */
  embedded: async () => (native ? !!native.mpvAvailable?.() : isDesktop ? invoke("mpv_embedded").catch(() => false) : params.has("mpv") && params.has("inside")),
  async play({ url, title, start = 0, subtitles = [], alang = "", slang = "", subMode = "foreign", session = 0, embed = false }) {
    if (native) {
      // The activity shows the video surface and hands back mpv's IPC socket; Rust drives it from there.
      const socket = native.mpvShow?.() || "";
      if (!socket) throw new Error("The built-in mpv couldn't start on this device.");
      return invoke("mpv_play", { url, title, start, subtitles, alang, slang, subMode, session, embed: true, socket });
    }
    if (isDesktop) return invoke("mpv_play", { url, title, start, subtitles, alang, slang, subMode, session, embed });
    if (!new URLSearchParams(location.search).has("mpv")) throw new Error("mpv needs the desktop app");
    mockMpv(start, title, session);
  },
  pause: (paused) => (isDesktop ? invoke("mpv_pause", { paused }) : mpvMock?.set("paused", paused)),
  seek: (secs) => (isDesktop ? invoke("mpv_seek", { secs }) : mpvMock?.set("pos", secs)),
  speed: (speed) => (isDesktop ? invoke("mpv_speed", { speed }) : mpvMock?.set("speed", speed)),
  volume: (volume) => (isDesktop ? invoke("mpv_volume", { volume }) : mpvMock?.set("volume", volume)),
  track: (kind, id) => (isDesktop ? invoke("mpv_track", { kind, id }) : mpvMock?.set("track", { kind, id })),
  subAdd: (url, title, lang) => (isDesktop ? invoke("mpv_sub_add", { url, title, lang }) : undefined),
  quit: () => {
    native?.mpvHide?.();
    return isDesktop ? invoke("mpv_quit") : mpvMock?.stop();
  },
  async onEvent(cb) {
    // Desktop: only the Tauri listener (adding to the mock's set too leaked one callback per session).
    if (isDesktop) return T.event.listen("mpv", (e) => cb(e.payload));
    mpvListeners.add(cb);
    return () => mpvListeners.delete(cb);
  },
};
