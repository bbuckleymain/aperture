import "./_stub";
import { expect, test } from "bun:test";

// The simulated mpv in bridge.js is enabled by "?mpv".
(globalThis as any).location.search = "?mpv";
const { play, stop, playback, rememberTrack } = await import("../src/session.js");
const { live, getApp, mutate } = await import("../src/store.js");

live.set((s: any) => ({ ...s, mpv: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ep = (n: number) => ({
  type: "series", id: "tt1", videoId: `tt1:1:${n}`, name: "Show", season: 1, episode: n,
  stream: { url: `https://x.example/e${n}.mkv`, title: `Show S01E0${n}`, addonName: "A", quality: "1080p", provider: "P", bingeGroup: "grp|1080p" },
});

test("a session starts, ticks and lists its tracks", async () => {
  await play(ep(1), { engine: "mpv", announce: false });
  await sleep(700);
  const p = playback.get();
  expect(p.engine).toBe("mpv");
  expect(p.pos).toBeGreaterThan(0);
  expect(p.tracks.length).toBeGreaterThan(0);
  await stop();
  expect(playback.get().engine).toBeNull();
});

test("replacing a session mid-play keeps the new one (late 'closed' from the old mpv is ignored)", async () => {
  await play(ep(1), { engine: "mpv", announce: false });
  await sleep(400);
  await play(ep(2), { engine: "mpv", announce: false });
  await sleep(900);
  const p = playback.get();
  expect(p.engine).toBe("mpv");
  expect(p.info.episode).toBe(2);
  expect(p.pos).toBeGreaterThan(0);
  await stop();
});

test("two plays racing leave exactly one live session", async () => {
  await Promise.all([play(ep(1), { engine: "mpv", announce: false }), play(ep(2), { engine: "mpv", announce: false })]);
  await sleep(900);
  expect(playback.get().engine).toBe("mpv");
  expect([1, 2]).toContain(playback.get().info.episode);
  await stop();
  expect(playback.get().engine).toBeNull();
});

test("a series remembers the source it played from", async () => {
  await play(ep(1), { engine: "mpv", announce: false });
  const mem = getApp().sources["series:tt1"];
  expect(mem).toMatchObject({ group: "grp|1080p", addon: "A", provider: "P", quality: "1080p" });
  await stop();
});

test("a subtitle picked by hand is remembered and applied to the next episode", async () => {
  mutate((s: any) => (s.sources = {}));
  await play(ep(1), { engine: "mpv", announce: false });
  await sleep(700);
  // default prefs: English audio is playing, so no subtitles are chosen
  expect(playback.get().tracks.filter((t: any) => t.kind === "sub" && t.selected)).toHaveLength(0);
  rememberTrack("sub", 2); // the viewer picked the Spanish track (id 2 in the simulated file)
  expect(getApp().sources["series:tt1"].subLang).toBe("spa");
  await play(ep(2), { engine: "mpv", announce: false });
  await sleep(900);
  const selected = playback.get().tracks.filter((t: any) => t.kind === "sub" && t.selected);
  expect(selected.map((t: any) => t.lang)).toEqual(["spa"]);
  await stop();
});

test("turning subtitles off by hand is remembered too", async () => {
  mutate((s: any) => (s.sources = {}));
  mutate((s: any) => (s.settings.player.subMode = "always"));
  await play(ep(1), { engine: "mpv", announce: false });
  await sleep(700);
  expect(playback.get().tracks.some((t: any) => t.kind === "sub" && t.selected)).toBe(true); // "always" put English on
  rememberTrack("sub", 0);
  expect(getApp().sources["series:tt1"].subOff).toBe(true);
  await play(ep(2), { engine: "mpv", announce: false });
  await sleep(900);
  expect(playback.get().tracks.some((t: any) => t.kind === "sub" && t.selected)).toBe(false);
  await stop();
});
