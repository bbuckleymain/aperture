import "./_stub";
import { expect, test } from "bun:test";

(globalThis as any).location.search = "?mpv";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a fake network: bridge.http posts to /__fetch in the browser build ----
type Req = { url: string; method: string; body: string | null };
const requests: Req[] = [];
let respond: (req: Req) => Promise<{ status: number; body: string }> = async () => ({ status: 200, body: "{}" });
(globalThis as any).fetch = async (_: string, init: any) => {
  const req = JSON.parse(init.body);
  requests.push(req);
  const r = await respond(req);
  return { json: async () => r };
};

// ---- a fake relay socket for Watch Together ----
class FakeWS {
  static last: FakeWS | null = null;
  readyState = 1;
  sent: any[] = [];
  onopen: any; onclose: any; onerror: any; onmessage: any;
  constructor(public url: string) {
    FakeWS.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(t: string) {
    this.sent.push(JSON.parse(t));
  }
  close() {}
  recv(m: any) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}
(globalThis as any).WebSocket = FakeWS;

const { merge, DEFAULTS, getApp, mutate, live } = await import("../src/store.js");
const { normalizeUrl, baseOf } = await import("../src/addons.js");
const { analyse } = await import("../src/pick.js");
const S = await import("../src/simkl.js");
const together = await import("../src/together.js");
const { createTracker } = await import("../src/tracker.js");
const session = await import("../src/session.js");
const bridge = await import("../src/bridge.js");

test("saved nulls and wrong types don't replace list and object defaults", () => {
  const out = merge(structuredClone(DEFAULTS), {
    collections: null,
    addons: { a: 1 },
    home: { order: null, hidden: ["x"] },
    settings: { simkl: { pending: null, token: "t" }, appearance: { custom: null, hue: 120 }, account: { base: { a: 1 } } },
  });
  expect(out.collections).toEqual([]);
  expect(out.addons).toEqual([]);
  expect(out.home).toEqual({ order: [], hidden: ["x"] });
  expect(out.settings.simkl.pending).toEqual([]);
  expect(out.settings.simkl.token).toBe("t");
  expect(out.settings.appearance.custom).toEqual(DEFAULTS.settings.appearance.custom);
  expect(out.settings.appearance.hue).toBe(120);
  expect(out.settings.account.base).toEqual({ a: 1 }); // a null default still takes a saved object
  expect(merge(structuredClone(DEFAULTS), null).addons).toEqual([]);
});

test("addon urls keep their query outside the path", () => {
  expect(normalizeUrl("x.test/a?token=1")).toBe("https://x.test/a/manifest.json?token=1");
  expect(normalizeUrl("https://x.test/manifest.json/")).toBe("https://x.test/manifest.json");
  expect(normalizeUrl("https://x.test/a/Manifest.JSON")).toBe("https://x.test/a/Manifest.JSON");
  expect(normalizeUrl("https://x.test/a/manifest.json?t=1#frag")).toBe("https://x.test/a/manifest.json?t=1");
  expect(baseOf("https://x.test/a/Manifest.JSON")).toBe("https://x.test/a");
});

test("an MPEG-TS file extension is not a telesync release", () => {
  expect(analyse({ url: "https://a/b", behaviorHints: { filename: "Show.S01E01.1080p.WEB.ts" } }).badSource).toBe(false);
  expect(analyse({ url: "https://a/b", behaviorHints: { filename: "Film.2024.TS.x264.mkv" } }).badSource).toBe(true);
  expect(analyse({ url: "https://a/b", name: "Film HDTS" }).badSource).toBe(true);
});

// ---- Simkl queue ----

const link = () => mutate((s: any) => Object.assign(s.settings.simkl, { clientId: "c", token: "t", pending: [], autoSync: false, autoScrobble: false }));
const historyPosts = () => requests.filter((r) => /\/sync\/history$/.test(r.url));

test("an op queued while a flush is in flight is not dropped", async () => {
  link();
  requests.length = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  respond = async () => (await gate, { status: 200, body: "{}" });
  S.queueWatched(true, "movie", "tt1");
  const flushing = S.flushPending();
  await sleep(5);
  S.queueWatched(false, "movie", "tt1"); // the viewer un-marks it while the add is being sent
  release();
  await flushing;
  respond = async () => ({ status: 200, body: "{}" });
  expect(getApp().settings.simkl.pending.map((o: any) => o.op)).toEqual(["remove"]);
});

test("two flushes at once send the queue once", async () => {
  link();
  requests.length = 0;
  S.queueWatched(true, "series", "tt2:1:3");
  await Promise.all([S.flushPending(), S.flushPending()]);
  expect(historyPosts()).toHaveLength(1);
  expect(getApp().settings.simkl.pending).toEqual([]);
});

test("a failed remove doesn't resend the adds that went through", async () => {
  link();
  S.queueWatched(true, "movie", "tt3");
  S.queueWatched(false, "movie", "tt4");
  respond = async (req) => (/remove$/.test(req.url) ? { status: 500, body: "" } : { status: 200, body: "{}" });
  await expect(S.flushPending()).rejects.toThrow("HTTP 500");
  respond = async () => ({ status: 200, body: "{}" });
  expect(getApp().settings.simkl.pending.map((o: any) => `${o.op}:${o.id}`)).toEqual(["remove:tt4"]);
});

test("queued history adds carry the time they were watched", () => {
  const at = Date.UTC(2024, 0, 2, 3, 4, 5);
  const b = S.buildHistoryBodies([
    { op: "add", type: "movie", id: "tt1", season: null, episode: null, at },
    { op: "add", type: "series", id: "tt2", season: 1, episode: 2, at },
    { op: "remove", type: "movie", id: "tt3", season: null, episode: null, at },
  ]);
  expect(b.add.movies).toEqual([{ watched_at: "2024-01-02T03:04:05.000Z", ids: { imdb: "tt1" } }]);
  expect(b.add.shows[0].seasons[0].episodes).toEqual([{ number: 2, watched_at: "2024-01-02T03:04:05.000Z" }]);
  expect(b.remove.movies).toEqual([{ ids: { imdb: "tt3" } }]);
});

test("pulling an episode watched elsewhere clears its old resume point", async () => {
  link();
  mutate((s: any) => {
    s.settings.simkl.lastSync = 0;
    s.progress["series:tt9:1:1"] = { pos: 100, dur: 1000, t: Date.UTC(2020, 0, 1), meta: { type: "series", id: "tt9" } };
  });
  respond = async () => ({
    status: 200,
    body: JSON.stringify({ shows: [{ show: { ids: { imdb: "tt9" } }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: "2024-01-01T00:00:00Z" }] }] }] }),
  });
  const before = Date.now();
  await S.pull();
  respond = async () => ({ status: 200, body: "{}" });
  expect(getApp().watched["series:tt9:1:1"]).toBe(Date.parse("2024-01-01T00:00:00Z"));
  expect(getApp().progress["series:tt9:1:1"]).toBeUndefined();
  expect(getApp().settings.simkl.lastSync).toBeLessThanOrEqual(before + 5); // taken before the request, not after
  mutate((s: any) => (s.settings.simkl.token = ""));
});

// ---- Watch Together ----

async function joinAs(me: number, host: number, hostOnly: boolean) {
  const joined = together.joinRoom({ server: "ws://relay.test", code: "c", name: "me" });
  await sleep(1);
  FakeWS.last!.recv({ t: "welcome", id: me, room: "c", host, host_only: hostOnly, peers: [], media: null, state: null });
  await joined;
  FakeWS.last!.sent.length = 0;
  return FakeWS.last!;
}
const info = { type: "movie", id: "tt5", videoId: "tt5", name: "Film", stream: { url: "https://x/f.mkv", title: "F", addonName: "A" } };
const ctl = () => ({ seeks: [] as number[], seek(t: number) { this.seeks.push(t); }, pause() {}, speed() {} });

test("a guest in a host-only room doesn't send playback state the relay will reject", async () => {
  const ws = await joinAs(2, 1, true);
  const tr = createTracker(info, ctl());
  tr.update({ pos: 0, dur: 100, paused: false });
  tr.update({ pos: 1, dur: 100, paused: true });
  expect(ws.sent.filter((m) => m.t === "state")).toHaveLength(0);
  tr.dispose();
  together.leaveRoom(false);
});

test("the seek a room asked for isn't echoed back as the viewer's own seek", async () => {
  const ws = await joinAs(1, 1, false);
  const realNow = performance.now.bind(performance);
  let now = realNow();
  (performance as any).now = () => now;
  try {
    const c = ctl();
    const tr = createTracker(info, c);
    tr.update({ pos: 10, dur: 6000, paused: false });
    ws.sent.length = 0;
    ws.recv({ t: "state", from: 2, playing: true, pos: 500, rate: 1, age_ms: 0 });
    expect(c.seeks).toEqual([500]);
    now += 1500; // the engine reports the seek after the echo window
    tr.update({ pos: 501.5, dur: 6000, paused: false });
    expect(ws.sent.filter((m) => m.t === "state")).toHaveLength(0);
    // A real seek by the viewer still goes out.
    now += 500;
    tr.update({ pos: 2000, dur: 6000, paused: false });
    expect(ws.sent.filter((m) => m.t === "state")).toHaveLength(1);
    tr.dispose();
  } finally {
    (performance as any).now = realNow;
    together.leaveRoom(false);
  }
});

// ---- sessions ----

live.set((s: any) => ({ ...s, mpv: true }));
const ep = (n: number) => ({
  type: "series", id: "tt7", videoId: `tt7:1:${n}`, name: "Show", season: 1, episode: n,
  stream: { url: `https://x.example/e${n}.mkv`, title: `E${n}`, addonName: "A", quality: "1080p" },
});

test("stop() while a session is still subscribing doesn't leave an mpv running", async () => {
  let events = 0;
  const off = await bridge.mpv.onEvent(() => events++);
  const p = session.play(ep(1), { engine: "mpv", announce: false });
  for (let i = 0; i < 50 && session.playback.get().engine !== "mpv"; i++) await null;
  expect(session.playback.get().engine).toBe("mpv");
  await session.stop();
  await p;
  await sleep(500);
  events = 0;
  await sleep(400);
  expect(events).toBe(0); // the mock mpv ticks every 250ms while it runs
  expect(session.playback.get().engine).toBeNull();
  off();
});

test("next episode doesn't restart the series when the current one isn't in the list", async () => {
  mutate((s: any) => (s.addons = [{ url: "https://meta.test/manifest.json", manifest: { id: "m", name: "M", resources: ["meta", "stream"], types: ["series"] } }]));
  respond = async (req) =>
    /\/meta\//.test(req.url)
      ? { status: 200, body: JSON.stringify({ meta: { id: "tt7", videos: [1, 2, 3].map((n) => ({ id: `tt7:1:${n}`, season: 1, episode: n })) } }) }
      : { status: 200, body: JSON.stringify({ streams: [{ url: "https://x/s.mkv", name: "1080p" }] }) };
  requests.length = 0;
  (globalThis as any).location.hash = "#/home";
  const special = { ...ep(0), videoId: "tt7:0:1", season: 0, episode: 1 };
  expect(await session.playNext(special)).toBe(false);
  expect(requests.some((r) => /\/stream\//.test(r.url))).toBe(false);
  expect((globalThis as any).location.hash).toContain("#/detail/series/tt7");
  expect(session.playback.get().engine).toBeNull();
  respond = async () => ({ status: 200, body: "{}" });
  mutate((s: any) => (s.addons = []));
});
