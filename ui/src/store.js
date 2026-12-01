import { useLayoutEffect, useReducer, useRef } from "preact/hooks";
import * as bridge from "./bridge.js";
import { debounce } from "./util.js";

export function createStore(initial) {
  let s = initial;
  const subs = new Set();
  return {
    get: () => s,
    set(patch) {
      s = typeof patch === "function" ? patch(s) : { ...s, ...patch };
      subs.forEach((f) => f());
    },
    subscribe(f) {
      subs.add(f);
      return () => subs.delete(f);
    },
  };
}

export function useStore(store) {
  const [, bump] = useReducer((x) => x + 1, 0);
  const seen = useRef(store.get());
  seen.current = store.get();
  // Layout effect: subscribe synchronously after commit so no update is missed,
  // and catch any change that landed between render and subscribe.
  useLayoutEffect(() => {
    const check = () => store.get() !== seen.current && bump();
    check();
    return store.subscribe(bump);
  }, [store]);
  return seen.current;
}

/** Anything that must not survive a restart: toasts, live downloads, room, now playing. */
export const live = createStore({
  downloads: [],
  toasts: [],
  playing: null,
  room: null,
  roomInvite: null,
  update: { status: "idle", info: null, prompt: false, done: 0, total: 0, error: "" }, // see update.js
  mpv: false,
  mpvInside: false, // mpv can draw inside the window (desktop, libmpv installed)
  external: false, // Android: some installed app can play a video link
  ready: false,
  sync: { busy: false, error: "" },
});
export const useLive = () => useStore(live);

export const DEFAULTS = {
  v: 1,
  addons: [],
  library: {},
  collections: [],
  home: { order: [], hidden: [] },
  progress: {},
  watched: {},
  // What each title last played from, so the next episode can reuse it: { "series:tt1": { group, addon, provider, quality, audioLang, subLang, subOff } }
  sources: {},
  settings: {
    appearance: {
      theme: "trueblack",
      hue: null,
      density: "cozy",
      poster: "m",
      radius: "soft",
      font: "inter",
      scale: 100,
      motion: "system",
      subSize: 100,
      custom: { bg: "#0a0a0a", text: "#f5f5f5", accent: "#3dd6c3" },
    },
    player: { autoNext: true, skip: "button", inside: true, engine: "auto", quality: "auto", autoPick: true, preferSubs: true, reuseSource: true, audioLang: "original", subLang: "eng", subMode: "foreign" },
    downloads: { dir: "", max: 2 },
    simkl: { clientId: "", token: "", user: "", autoScrobble: true, autoSync: true, lastSync: 0, pending: [] },
    together: { name: "", port: 8787, server: "" },
    update: { auto: true, skip: "", lastCheck: 0 }, // per device: never synced
    // Sync account. Stays on this device: token and key are never part of what is uploaded.
    account: { server: "", user: "", token: "", key: "", auto: true, rev: 0, base: null, lastSync: 0 },
  },
};

const isPlain = (x) => !!x && typeof x === "object" && !Array.isArray(x);

export function merge(base, over) {
  if (!isPlain(base)) {
    // A saved null (or a non-array where the default is a list) must not replace a list default.
    if (Array.isArray(base)) return Array.isArray(over) ? over : base;
    return over ?? base;
  }
  if (!isPlain(over)) return { ...base };
  const out = { ...base };
  for (const k of Object.keys(over)) {
    out[k] = k in base && base[k] !== null ? merge(base[k], over[k]) : over[k];
  }
  return out;
}

let data = structuredClone(DEFAULTS);
const app = createStore(data);
export const useApp = () => useStore(app);
export const getApp = () => app.get();
export const subscribeApp = (f) => app.subscribe(f);

const persist = debounce(() => bridge.state.save(JSON.stringify(app.get())), 400);
export const flushState = () => persist.flush();
window.addEventListener("beforeunload", () => persist.flush());

export async function loadApp() {
  try {
    const text = await bridge.state.load();
    if (text) data = merge(structuredClone(DEFAULTS), JSON.parse(text));
  } catch (e) {
    console.warn("Could not read saved state, starting fresh", e);
  }
  app.set(data);
}

/** Mutate the persisted state in place, then notify and save. */
export function mutate(fn) {
  const s = app.get();
  fn(s);
  app.set({ ...s });
  persist();
}

export function toast(message, opts = {}) {
  const id = Math.random().toString(36).slice(2);
  const t = { id, message, kind: opts.kind || "info", action: opts.action };
  live.set((s) => ({ ...s, toasts: [...s.toasts, t] }));
  setTimeout(() => dismissToast(id), opts.ms ?? 4500);
  return id;
}
export function dismissToast(id) {
  live.set((s) => ({ ...s, toasts: s.toasts.filter((t) => t.id !== id) }));
}
