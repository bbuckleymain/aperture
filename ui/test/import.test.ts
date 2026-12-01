import "./_stub";
import { expect, test } from "bun:test";

const I = await import("../src/importers.js");

const show = ["tt1:1:1", "tt1:1:2", "tt1:1:3", "tt1:2:1"];
// zlib(bytes([0b111])): the first three videos watched, anchored on the third.
const FIRST_THREE = "tt1:1:3:3:eJxjBwAACAAI";

test("stremio bitfield decodes in Cinemeta order", async () => {
  expect(await I.watchedFromBitfield(FIRST_THREE, show)).toEqual(["tt1:1:1", "tt1:1:2", "tt1:1:3"]);
});

test("stremio bitfield follows its anchor when Cinemeta adds a video in front", async () => {
  expect(await I.watchedFromBitfield(FIRST_THREE, ["tt1:0:1", ...show])).toEqual(["tt1:1:1", "tt1:1:2", "tt1:1:3"]);
});

test("stremio bitfield spanning bytes, and an unknown anchor", async () => {
  const nine = Array.from({ length: 9 }, (_, i) => `tt2:1:${i + 1}`);
  // zlib(bytes([0b101, 0b1])): videos 0, 2 and 8.
  expect(await I.watchedFromBitfield("tt2:1:9:9:eJxjZQQAAA0ABw==", nine)).toEqual(["tt2:1:1", "tt2:1:3", "tt2:1:9"]);
  expect(await I.watchedFromBitfield("tt9:1:1:1:eJxjBwAACAAI", show)).toBeNull();
  expect(await I.watchedFromBitfield("garbage", show)).toBeNull();
});

test("stremio plan: watched, progress (ms -> s), library and addons", async () => {
  const items = [
    { _id: "tt10", type: "movie", name: "Film", poster: "p.jpg", _ctime: "2024-01-01T00:00:00Z", state: { timesWatched: 1, lastWatched: "2024-02-01T00:00:00Z" } },
    { _id: "tt1", type: "series", name: "Show", state: { watched: FIRST_THREE, video_id: "tt1:2:1", timeOffset: 600000, duration: 2400000, lastWatched: "2024-03-01T00:00:00Z" } },
    { _id: "tt11", type: "movie", name: "Gone", removed: true, state: { flaggedWatched: 1 } },
    { _id: "tt12", type: "series", name: "No cinemeta", state: { watched: "tt12:1:1:1:eJxjBwAACAAI" } },
    { _id: "yt1", type: "channel", name: "Skip me", state: {} },
  ];
  const addons = [
    { transportUrl: "https://v3-cinemeta.strem.io/manifest.json", manifest: { name: "Cinemeta" }, flags: { official: true } },
    { transportUrl: "http://127.0.0.1:11470/local-addon/manifest.json", manifest: { name: "Local Files" } },
    { transportUrl: "https://addon.example/abc123/manifest.json", manifest: { name: "Torrentio" } },
  ];
  const plan = await I.planStremio(items, addons, { tt1: show });
  expect(plan.watched["movie:tt10"]).toBe(Date.parse("2024-02-01T00:00:00Z"));
  expect(plan.watched["movie:tt11"]).toBeTruthy(); // removed from the library, still watched
  expect(Object.keys(plan.watched).filter((k) => k.startsWith("series:"))).toEqual(["series:tt1:1:1", "series:tt1:1:2", "series:tt1:1:3"]);
  expect(plan.progress["series:tt1:2:1"]).toMatchObject({ pos: 600, dur: 2400, meta: { id: "tt1", videoId: "tt1:2:1", name: "Show", season: 2, episode: 1 } });
  expect(plan.library.map((l) => l.id)).toEqual(["tt10", "tt1", "tt12"]);
  expect(plan.skipped).toBe(1);
  expect(plan.addons.map((a) => a.url)).toEqual(["https://v3-cinemeta.strem.io/manifest.json", "https://addon.example/abc123/manifest.json"]);
  expect(I.describePlan(plan)).toMatchObject({ movies: 2, episodes: 3, inProgress: 1, library: 3, addons: 2, skipped: 1 });
});

test("nuvio plan maps rows and borrows names from the library", () => {
  const plan = I.planNuvio({
    watched: [
      { content_id: "tt20", content_type: "movie", title: "tt20", watched_at: 1000 },
      { content_id: "tt21", content_type: "series", title: "Show", season: 1, episode: 2, watched_at: 2000 },
      { content_id: "tt22", content_type: "series", title: "Whole show", season: null, episode: null, watched_at: 3000 },
    ],
    progress: [{ content_id: "tt21", content_type: "series", video_id: "tt21:1:3", season: 1, episode: 3, position: 90000, duration: 1800000, last_watched: 5000 }],
    library: [{ content_id: "tt21", content_type: "series", name: "Show", poster: "s.jpg", release_info: "2020", added_at: 42 }],
  });
  expect(plan.watched).toEqual({ "movie:tt20": 1000, "series:tt21:1:2": 2000 });
  expect(plan.skipped).toBe(1);
  expect(plan.progress["series:tt21:1:3"]).toMatchObject({ pos: 90, dur: 1800, t: 5000, meta: { name: "Show", poster: "s.jpg", season: 1, episode: 3 } });
  expect(plan.library).toEqual([{ type: "series", id: "tt21", name: "Show", year: "2020", poster: "s.jpg", background: "", addedAt: 42 }]);
});

test("merging only fills gaps", () => {
  const s = {
    watched: { "movie:tt1": 5 },
    progress: { "movie:tt2": { pos: 50, dur: 100, t: 900 }, "movie:tt3": { pos: 10, dur: 100, t: 100 } },
    library: { "movie:tt1": { name: "Mine" } },
    addons: [{ url: "https://a/manifest.json", manifest: { name: "A" } }],
  };
  const plan = {
    watched: { "movie:tt1": 1, "movie:tt3": 200, "movie:tt4": 300 },
    progress: { "movie:tt2": { pos: 70, dur: 100, t: 500 }, "movie:tt5": { pos: 5, dur: 100, t: 1 }, "movie:tt4": { pos: 5, dur: 100, t: 1 } },
    library: [{ type: "movie", id: "tt1", name: "Theirs" }, { type: "movie", id: "tt6", name: "New" }],
    addons: [{ url: "https://a/manifest.json", manifest: {} }, { url: "https://b/manifest.json", manifest: { name: "B" } }, { url: "https://c/manifest.json", manifest: {} }],
    skipped: 0,
  };
  const n = I.mergePlan(s, plan, { history: true, library: true, addons: ["https://a/manifest.json", "https://b/manifest.json"] });
  expect(n).toEqual({ watched: 2, progress: 1, library: 1, addons: 1 });
  expect(s.watched["movie:tt1"]).toBe(5); // kept
  expect(s.progress["movie:tt3"]).toBeUndefined(); // now watched, older progress dropped
  expect(s.progress["movie:tt2"].t).toBe(900); // newer local progress kept
  expect(s.progress["movie:tt5"]).toBeTruthy();
  expect(s.progress["movie:tt4"]).toBeUndefined(); // watched wins over progress
  expect(s.library["movie:tt1"].name).toBe("Mine");
  expect(s.addons.map((a) => a.url)).toEqual(["https://a/manifest.json", "https://b/manifest.json"]);

  const off = I.mergePlan({ watched: {}, progress: {}, library: {}, addons: [] }, plan, { history: false, library: false, addons: [] });
  expect(off).toEqual({ watched: 0, progress: 0, library: 0, addons: 0 });
});
