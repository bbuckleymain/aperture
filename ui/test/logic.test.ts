import "./_stub";
import { expect, test } from "bun:test";

const A = await import("../src/addons.js");
const S = await import("../src/simkl.js");
const U = await import("../src/util.js");
const T = await import("../src/together.js");

test("addon urls normalise", () => {
  expect(A.normalizeUrl("stremio://example.com/addon")).toBe("https://example.com/addon/manifest.json");
  expect(A.normalizeUrl("https://x.test/manifest.json")).toBe("https://x.test/manifest.json");
  expect(A.normalizeUrl("x.test/a/")).toBe("https://x.test/a/manifest.json");
  expect(A.baseOf("https://x.test/a/manifest.json")).toBe("https://x.test/a");
});

test("extra segments follow the Stremio path format", () => {
  expect(A.extraSegment({ genre: "Sci-Fi", skip: 20 })).toBe("/genre=Sci-Fi&skip=20");
  expect(A.extraSegment({ search: "a b" })).toBe("/search=a%20b");
  expect(A.extraSegment({})).toBe("");
  expect(A.extraSegment({ genre: "" })).toBe("");
});

const addon = (manifest: any) => ({ url: "u", manifest });
test("resource support honours types and id prefixes", () => {
  const a = addon({ types: ["movie", "series"], idPrefixes: ["tt"], resources: ["catalog", { name: "stream", types: ["movie"], idPrefixes: ["tt"] }] });
  expect(A.supports(a, "stream", "movie", "tt1")).toBe(true);
  expect(A.supports(a, "stream", "series", "tt1:1:1")).toBe(false);
  expect(A.supports(a, "stream", "movie", "kitsu:1")).toBe(false);
  expect(A.supports(a, "meta", "movie", "tt1")).toBe(false);
  expect(A.supports(a, "catalog", "series", "x")).toBe(false); // idPrefixes inherited, "x" doesn't match
});

test("catalogs that need extra input are not browsable", () => {
  const a = addon({ resources: ["catalog"], types: ["movie"], catalogs: [
    { type: "movie", id: "top", name: "Popular", extra: [{ name: "genre", options: ["A", "B"] }, { name: "skip" }] },
    { type: "movie", id: "search", name: "Search", extra: [{ name: "search", isRequired: true }] },
  ] });
  const cats = A.catalogsOf(a);
  expect(cats[0].browsable).toBe(true);
  expect(cats[0].genres).toEqual(["A", "B"]);
  expect(cats[1].browsable).toBe(false);
  expect(cats[1].searchable).toBe(true);
});

test("stream descriptions", () => {
  expect(A.describeStream({ url: "https://a/b.mkv", name: "X 4K", title: "Dune\nHDR" })).toMatchObject({ quality: "2160p", title: "Dune", playable: true });
  expect(A.describeStream({ infoHash: "abc" })).toMatchObject({ torrent: true, playable: false });
  expect(A.describeStream({ url: "https://a/x.m3u8?t=1" }).isHls).toBe(true);
});

test("SRT converts to WebVTT", () => {
  const vtt = A.srtToVtt("1\r\n00:00:01,500 --> 00:00:03,000\r\nHello\r\n");
  expect(vtt.startsWith("WEBVTT")).toBe(true);
  expect(vtt).toContain("00:00:01.500 --> 00:00:03.000");
  expect(A.srtToVtt("WEBVTT\n\n00:01.000 --> 00:02.000\nHi")).toBe("WEBVTT\n\n00:01.000 --> 00:02.000\nHi");
});

test("video ids parse", () => {
  expect(U.parseVideoId("tt0944947:2:4")).toEqual({ id: "tt0944947", season: 2, episode: 4 });
  expect(U.parseVideoId("tt1375666")).toEqual({ id: "tt1375666", season: null, episode: null });
  // kitsu-style ids are prefix:id:episode, not id:season:episode
  expect(U.parseVideoId("kitsu:42:7")).toEqual({ id: "kitsu:42", season: null, episode: 7 });
  expect(U.parseVideoId("tmdb:1399:2:5")).toEqual({ id: "tmdb:1399", season: 2, episode: 5 });
  expect(U.parseVideoId("kitsu:42")).toEqual({ id: "kitsu:42", season: null, episode: null });
});

test("simkl history bodies group episodes by show and season", () => {
  const ops = [
    { op: "add", type: "movie", id: "tt1", season: null, episode: null },
    { op: "add", type: "series", id: "tt2", season: 1, episode: 1 },
    { op: "add", type: "series", id: "tt2", season: 1, episode: 2 },
    { op: "add", type: "series", id: "tt2", season: 2, episode: 1 },
    { op: "remove", type: "series", id: "tt3", season: 1, episode: 5 },
  ];
  const b = S.buildHistoryBodies(ops);
  expect(b.add.movies).toEqual([{ ids: { imdb: "tt1" } }]);
  expect(b.add.shows).toEqual([{ ids: { imdb: "tt2" }, seasons: [{ number: 1, episodes: [{ number: 1 }, { number: 2 }] }, { number: 2, episodes: [{ number: 1 }] }] }]);
  expect(b.remove.shows[0].ids.imdb).toBe("tt3");
});

test("simkl scrobble bodies", () => {
  expect(S.scrobbleBody({ type: "movie", videoId: "tt9" }, 42.26)).toEqual({ progress: 42.3, movie: { ids: { imdb: "tt9" } } });
  expect(S.scrobbleBody({ type: "series", videoId: "tt9:1:3" }, 120)).toEqual({ progress: 100, show: { ids: { imdb: "tt9" } }, episode: { season: 1, number: 3 } });
  expect(S.scrobbleBody({ type: "series", videoId: "tt9" }, 5)).toBeNull();
});

test("simkl device-flow poll errors", () => {
  expect(S.deviceTokenStep('{"error":"authorization_pending"}')).toBe("waiting");
  expect(S.deviceTokenStep('{"error":"slow_down"}')).toBe("slow_down");
  expect(S.deviceTokenStep('{"error":"expired_token"}')).toBe("stop");
  expect(S.deviceTokenStep('{"error":"access_denied"}')).toBe("stop");
  expect(S.deviceTokenStep("<html>bad gateway</html>")).toBe("waiting");
});

test("simkl write scope and read-only errors", () => {
  expect(S.grantsWrite("media:read media:write")).toBe(true);
  expect(S.grantsWrite("media:write")).toBe(true);
  expect(S.grantsWrite("media:read,media:write")).toBe(true);
  expect(S.grantsWrite("media:read")).toBe(false);
  expect(S.grantsWrite("MEDIA:WRITE")).toBe(false);
  expect(S.grantsWrite(undefined)).toBe(true); // legacy PIN tokens don't report a scope
  expect(S.isReadOnlyError({ status: 403, body: '{"error":"insufficient_scope","code":403}' })).toBe(true);
  expect(S.isReadOnlyError({ status: 403, body: '{"error":"forbidden"}' })).toBe(false);
  expect(S.isReadOnlyError({ status: 401, body: "insufficient_scope" })).toBe(false);
});

test("simkl ids for library titles", () => {
  expect(S.simklIds("tt0121955")).toEqual({ imdb: "tt0121955" });
  expect(S.simklIds("kitsu:7442")).toEqual({ kitsu: "7442" });
  expect(S.simklIds("mal:21")).toEqual({ mal: "21" });
  expect(S.simklIds("tmdb:1399")).toEqual({ tmdb: "1399" });
  expect(S.simklIds("mf66c3:abc")).toBeNull();
  expect(S.simklIds("tt0121955:7:6")).toBeNull(); // an episode, not a title
});

test("simkl list sync never re-lists watched titles or deletes started ones", () => {
  const idx = S.listIndex({
    movies: [{ status: "completed", movie: { ids: { imdb: "tt1", tmdb: "11" } } }],
    shows: [
      { status: "plantowatch", show: { ids: { imdb: "tt2" } } },
      { status: "watching", show: { ids: { imdb: "tt3" } } },
    ],
    anime: [{ status: "watching", show: { ids: { kitsu: "7442", mal: "21" } } }],
  });
  const op = (o: string, type: string, id: string) => ({ op: o, type, id, season: null, episode: null });
  const b = S.buildListBodies(
    [
      op("list", "movie", "tt1"), // finished on Simkl: leave it Completed
      op("list", "series", "tt9"), // unknown to Simkl: add
      op("list", "series", "kitsu:7442"), // watching: leave it
      op("list", "series", "kitsu:1"), // unknown anime: add by kitsu id
      op("unlist", "series", "tt2"), // still Plan to Watch: remove
      op("unlist", "series", "tt3"), // being watched: never delete its history
      op("unlist", "movie", "tt8"), // not on Simkl: nothing to do
    ],
    idx,
  );
  expect(b.add).toEqual({ movies: [], shows: [{ to: "plantowatch", ids: { imdb: "tt9" } }, { to: "plantowatch", ids: { kitsu: "1" } }] });
  expect(b.remove).toEqual({ movies: [], shows: [{ ids: { imdb: "tt2" } }] });
  // A movie's tmdb id matches too.
  expect(S.buildListBodies([op("list", "movie", "tmdb:11")], idx).add.movies).toEqual([]);
});

test("simkl queue keeps watched episodes and library changes apart", async () => {
  const { mutate, getApp } = await import("../src/store.js");
  mutate((s: any) => {
    s.settings.simkl.clientId = "c";
    s.settings.simkl.token = "t";
    s.settings.simkl.pending = [];
  });
  S.queueWatched(true, "movie", "tt5");
  S.queueListed(true, "movie", "tt5");
  S.queueListed(false, "movie", "tt5"); // removing replaces the add, not the watched op
  S.queueListed(true, "series", "mf1:x"); // no Simkl id: ignored
  const q = getApp().settings.simkl.pending.map((o: any) => `${o.op}:${o.id}`);
  expect(q).toEqual(["add:tt5", "unlist:tt5"]);
  S.queueWatched(false, "movie", "tt5"); // and unwatching replaces only the watched op
  expect(getApp().settings.simkl.pending.map((o: any) => `${o.op}:${o.id}`)).toEqual(["unlist:tt5", "remove:tt5"]);
  mutate((s: any) => {
    s.settings.simkl.token = "";
    s.settings.simkl.pending = [];
  });
});

test("room invites round-trip", () => {
  const s = T.inviteString({ server: "ws://192.168.1.5:8787", code: "amber-fox-42", password: "p w" });
  expect(T.parseInvite(s)).toEqual({ server: "ws://192.168.1.5:8787", code: "amber-fox-42", password: "p w" });
  expect(T.parseInvite("hello")).toBeNull();
  expect(T.normalizeServer("192.168.1.5:8787/")).toBe("ws://192.168.1.5:8787");
  expect(T.normalizeServer("https://relay.example")).toBe("wss://relay.example");
});

test("AIOStreams-style streams are parsed into useful fields", () => {
  const s = {
    name: "2160p\n[Cached] ",
    description: "▫ Web Download · 20 GB \n▫ DD+ · Atmos 5.1\n▫[TB] StremThru Torz\n▫ Languages: English",
    url: "https://host.example/x/movie.mkv",
    addonName: "Duck Streams",
    behaviorHints: { videoSize: 19995959087, bingeGroup: "g|2160p", filename: "You.Can.See.Everything.2026.2160p.AMZN.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-CHORTLE.mkv" },
  };
  const d = A.describeStream(s);
  expect(d.quality).toBe("2160p");
  expect(d.cached).toBe(true);
  expect(d.provider).toBe("StremThru Torz");
  expect(d.langs).toBe("English");
  expect(d.title).toStartWith("You Can See Everything 2026 2160p");
  expect(d.tags).toContain("Atmos");
  expect(d.tags).toContain("HEVC");
  expect(d.bingeGroup).toBe("g|2160p");
  expect(d.size).toBe(19995959087);
  expect(d.webSafe).toBe(false); // HEVC + Atmos in MKV: send it to mpv
});

test("plain mp4/h264 streams are web safe", () => {
  expect(A.describeStream({ url: "https://a/b.mp4", title: "Film 1080p x264 AAC" }).webSafe).toBe(true);
  expect(A.describeStream({ url: "https://a/b.m3u8" }).webSafe).toBe(true);
  expect(A.describeStream({ url: "https://a/b.mp4", behaviorHints: { notWebReady: true } }).webSafe).toBe(false);
});
