import "./_stub";
import { expect, test } from "bun:test";

const P = await import("../src/pick.js");

// Shaped like real AIOStreams output.
const mk = (q: string, gb: number, file: string, extra: any = {}) => ({
  name: `${q}\n[Cached] `,
  description: `▫ Web Download · ${gb} GB \n▫ ${extra.audio || "DD+ · 5.1"}\n▫[TB] ${extra.prov || "StremThru Torz"}\n▫ Languages: ${extra.langs || "English"}`,
  url: `https://h.example/${file}`,
  addonName: extra.addon || "Duck Streams",
  behaviorHints: { videoSize: gb * 1e9, filename: file, bingeGroup: extra.group },
});

const streams = [
  mk("2160p", 25, "Film.2026.2160p.WEB-DL.DDP5.1.Atmos.DV.HEVC-AAA.mkv", { group: "g|2160p|AAA" }),
  mk("2160p", 18, "Film.2026.2160p.WEB-DL.DDP5.1.HEVC.MSubs-BBB.mkv", { group: "g|2160p|BBB" }),
  mk("1080p", 12, "Film.2026.1080p.WEB-DL.DDP5.1.H.264-CCC.mkv", { group: "g|1080p|CCC" }),
  mk("1080p", 9, "Film.2026.1080p.WEB-DL.H.264.ESub-DDD.mkv", { group: "g|1080p|DDD" }),
  mk("1080p", 7, "Film.2026.1080p.HC.HDRip.x264-EEE.mkv", { group: "g|1080p|EEE" }),
  mk("720p", 3, "Film.2026.720p.WEBRip.x264.AAC-FFF.mp4", { audio: "AAC 2.0" }),
  mk("720p", 2, "Film.2026.720p.CAM.x264-GGG.mp4", { audio: "AAC 2.0" }),
  { name: "x", infoHash: "abc" }, // torrent: never picked
];

test("languages normalise across addon, mpv and player spellings", () => {
  expect(P.langKey("English")).toBe("eng");
  expect(P.langKey("en")).toBe("eng");
  expect(P.langKey("fra")).toBe("fre");
  expect(P.sameLang("Japanese", "jpn")).toBe(true);
  expect(P.sameLang("eng", "fre")).toBe(false);
  expect(P.mpvLangs("eng")).toBe("eng,en");
});

test("embedded subtitles are detected, burned-in ones are not credited", () => {
  expect(P.analyse(streams[1]).subs).toBe(true);
  expect(P.analyse(streams[3]).subs).toBe(true);
  expect(P.analyse(streams[4]).hardSubs).toBe(true);
  expect(P.analyse(streams[4]).subs).toBe(false);
  expect(P.analyse(streams[6]).badSource).toBe(true);
});

test("Best available takes the top tier and prefers embedded subtitles inside it", () => {
  const r = P.pickStream(streams, { quality: "auto", preferSubs: true, mpv: true })!;
  expect(r.d.quality).toBe("2160p");
  expect(r.stream.url).toContain("BBB"); // smaller file, but it carries subtitles
  expect(r.reasons).toContain("embedded subtitles");
});

test("with subtitles not preferred, the bigger file wins the tier", () => {
  const r = P.pickStream(streams, { quality: "auto", preferSubs: false, mpv: true })!;
  expect(r.stream.url).toContain("AAA");
});

test("a chosen quality picks the best at or below it", () => {
  expect(P.pickStream(streams, { quality: "1080p", mpv: true })!.d.quality).toBe("1080p");
  expect(P.pickStream(streams, { quality: "720p", mpv: true })!.d.quality).toBe("720p");
  const r4 = P.pickStream(streams, { quality: "2160p", mpv: true })!;
  expect(r4.d.quality).toBe("2160p");
  // Only 1080p and 720p available, 4K requested: use the best below, and say so.
  const low = P.pickStream(streams.filter((s) => !/2160p/.test(s.name || "")), { quality: "2160p", mpv: true })!;
  expect(low.d.quality).toBe("1080p");
  // 480p requested but nothing that low: use the lowest above.
  const up = P.pickStream(streams, { quality: "480p", mpv: true })!;
  expect(up.d.quality).toBe("720p");
  expect(up.reasons.join(" ")).toContain("no 480p stream");
});

test("burned-in subtitles and cams lose to a clean release", () => {
  const r = P.pickStream(streams, { quality: "1080p", preferSubs: true, mpv: true })!;
  expect(r.stream.url).toContain("DDD"); // ESub beats the plain one and the hardcoded one
  expect(P.pickStream(streams, { quality: "720p", mpv: true })!.stream.url).not.toContain("CAM");
});

test("without mpv, streams the built-in player can't decode are skipped", () => {
  const withMp4 = [...streams];
  const r = P.pickStream(withMp4, { quality: "auto", mpv: false })!;
  expect(r.d.webSafe).toBe(true);
  expect(r.d.quality).toBe("720p"); // the only web-safe tier
});

test("audio language: a stream that lists it beats one that doesn't", () => {
  const set = [mk("1080p", 8, "A.1080p.WEB-DL.mkv", { langs: "French" }), mk("1080p", 8, "B.1080p.WEB-DL.mkv", { langs: "English" })];
  expect(P.pickStream(set, { quality: "auto", audioLang: "eng", mpv: true })!.stream.url).toContain("B.1080p");
  expect(P.pickStream(set, { quality: "auto", audioLang: "fre", mpv: true })!.stream.url).toContain("A.1080p");
});

test("a series reuses the last episode's source", () => {
  // Episode 1 played the 1080p DDD release; episode 2 offers the same release group and a better-looking 4K.
  const ep2 = [
    mk("2160p", 25, "Show.S01E02.2160p.HEVC-AAA.mkv", { group: "g|2160p|AAA" }),
    mk("1080p", 9, "Show.S01E02.1080p.ESub-DDD.mkv", { group: "g|1080p|DDD" }),
    mk("1080p", 12, "Show.S01E02.1080p-CCC.mkv", { group: "g|1080p|CCC" }),
  ];
  const r = P.pickStream(ep2, { quality: "auto", mpv: true, last: { group: "g|1080p|DDD", addon: "Duck Streams", provider: "StremThru Torz", quality: "1080p" } })!;
  expect(r.stream.url).toContain("DDD");
  expect(r.reasons[0]).toBe("same source as the last episode");
});

test("without a matching release group it falls back to the same provider and quality, then the same quality", () => {
  const ep = [
    mk("2160p", 25, "S.2160p.mkv", { prov: "Meteor" }),
    mk("1080p", 9, "S.1080p.Meteor.mkv", { prov: "Meteor" }),
    mk("1080p", 12, "S.1080p.Torz.mkv", { prov: "StremThru Torz" }),
  ];
  const r = P.pickStream(ep, { quality: "auto", mpv: true, last: { group: "gone", addon: "Duck Streams", provider: "Meteor", quality: "1080p" } })!;
  expect(r.stream.url).toContain("Meteor");
  const q = P.pickStream(ep, { quality: "auto", mpv: true, last: { group: "gone", addon: "Other", provider: "Nobody", quality: "1080p" } })!;
  expect(q.d.quality).toBe("1080p"); // keeps the last episode's quality even though 4K exists
});

// South Park S07E06 as AIOStreams listed it, with an Italian 720p release remembered from an earlier episode.
const sp = (q: string, gb: number, file: string, prov: string, langs: string, group: string) => mk(q, gb, file, { prov, langs, group: `aio|${q}|${group}` });
const southPark = [
  sp("2160p", 2.3, "South.Park.S07E06.WEBDL.2160p.mkv", "StremThru Torz", "English", "WEB"),
  sp("1080p", 3.4, "South.Park.S07E06.1080p.TrueHD.5.1.AVC.REMUX-FraMeSToR.mkv", "Meteor", "English", "FraMeSToR"),
  sp("1080p", 1.1, "South.Park.S07E06.MULTi.1080p.BluRay.x264.mkv", "Meteor", "English, French", "MULTi"),
  sp("1080p", 1.1, "South.Park.S07E06.MULTi.1080p.BluRay.x264-GLaDOS.mkv", "StremThru Torz", "English, French", "GLaDOS"),
  sp("720p", 0.49, "South.Park.S07E06.720p.BluRay.X264-REWARD.mkv", "StremThru Torz", "English", "REWARD"),
  sp("720p", 0.42, "South.Park.S07E06.Mini.nemici.del.crimine.ITA.AC3.720p.BDMux.x264-G4ME.mkv", "Meteor", "Italian", "G4ME"),
  sp("720p", 0.15, "South.Park.S07E06.720p.h265.hdr.8bit.mkv", "StremThru Torz", "English", "H265"),
  sp("480p", 0.036, "South.Park.s07e06.480p.UNCENSORED.x264.NIT158.mkv", "StremThru Torz", "", "NIT158"),
  sp("360p", 0.029, "South.Park.S07E06.R.mkv", "StremThru Torz", "English", "R"),
];
const viewer = { quality: "1080p", audioLang: "eng", preferSubs: true, mpv: true };

test("a remembered source in another language is not reused", () => {
  const r = P.pickStream(southPark, { ...viewer, last: { group: "aio|720p|G4ME", addon: "Duck Streams", provider: "Meteor", quality: "720p" } })!;
  expect(r.d.quality).toBe("1080p");
  expect(r.stream.url).not.toContain("G4ME");
  expect(r.reasons).not.toContain("same source as the last episode");
});

test("a remembered source below the quality setting is not reused", () => {
  // One episode only had 480p; the next one has 1080p again.
  const r = P.pickStream(southPark, { ...viewer, last: { group: "aio|480p|NIT158", addon: "Duck Streams", provider: "StremThru Torz", quality: "480p" } })!;
  expect(r.d.quality).toBe("1080p");
  // Same provider and quality fallback obeys the floor too.
  const q = P.pickStream(southPark, { ...viewer, last: { group: "gone", addon: "Duck Streams", provider: "StremThru Torz", quality: "720p" } })!;
  expect(q.d.quality).toBe("1080p");
});

test("a remembered source that fits is still reused", () => {
  const r = P.pickStream(southPark, { ...viewer, last: { group: "aio|1080p|GLaDOS", addon: "Duck Streams", provider: "StremThru Torz", quality: "1080p" } })!;
  expect(r.stream.url).toContain("GLaDOS");
  expect(r.reasons[0]).toBe("same source as the last episode");
  // With no language preference, the Italian release may be reused.
  const any = P.pickStream(southPark, { ...viewer, quality: "720p", audioLang: "original", last: { group: "aio|720p|G4ME", addon: "Duck Streams", provider: "Meteor", quality: "720p" } })!;
  expect(any.stream.url).toContain("G4ME");
  // Higher than the setting is fine: the viewer chose it.
  const up = P.pickStream(southPark, { ...viewer, last: { group: "aio|2160p|WEB", addon: "Duck Streams", provider: "StremThru Torz", quality: "2160p" } })!;
  expect(up.d.quality).toBe("2160p");
});

test("returns null when there is nothing playable", () => {
  expect(P.pickStream([{ infoHash: "x" }], {})).toBeNull();
  expect(P.pickStream([], {})).toBeNull();
});

const T = (id: number, kind: string, lang: string, extra: any = {}) => ({ id, kind, lang, title: null, codec: "x", selected: false, external: false, ...extra });

test("tracks: audio language and subtitles only when the audio is foreign", () => {
  const prefs = { audioLang: "eng", subLang: "eng", subMode: "foreign" };
  const jp = [T(1, "audio", "jpn", { selected: true }), T(2, "audio", "eng"), T(1, "sub", "eng", { title: "Forced" }), T(2, "sub", "eng", { title: "SDH" }), T(3, "sub", "eng", { title: "Full" })];
  // English audio exists: switch to it and leave subtitles off.
  expect(P.chooseTracks(jp, prefs)).toEqual({ audio: 2, sub: null });
  // Only Japanese audio: keep it and pick the full English subtitles, not forced or SDH.
  const onlyJp = [T(1, "audio", "jpn", { selected: true }), T(1, "sub", "eng", { title: "Forced" }), T(2, "sub", "eng", { title: "SDH" }), T(3, "sub", "eng", { title: "Full" })];
  expect(P.chooseTracks(onlyJp, prefs)).toEqual({ audio: null, sub: 3 });
  // English audio already playing and a sub on: turn it off.
  const en = [T(1, "audio", "eng", { selected: true }), T(1, "sub", "eng", { selected: true })];
  expect(P.chooseTracks(en, prefs)).toEqual({ audio: null, sub: 0 });
});

test("tracks: always and off modes, and what a series remembers", () => {
  const tr = [T(1, "audio", "eng", { selected: true }), T(1, "sub", "spa"), T(2, "sub", "eng")];
  expect(P.chooseTracks(tr, { audioLang: "eng", subLang: "eng", subMode: "always" }).sub).toBe(2);
  expect(P.chooseTracks(tr, { audioLang: "eng", subLang: "eng", subMode: "off" }).sub).toBeNull();
  expect(P.chooseTracks(tr, { audioLang: "eng", subLang: "eng", subMode: "foreign" }, { subLang: "spa" }).sub).toBe(1); // remembered Spanish
  expect(P.chooseTracks([T(1, "audio", "eng", { selected: true }), T(1, "sub", "eng", { selected: true })], { audioLang: "eng", subLang: "eng", subMode: "always" }, { subOff: true }).sub).toBe(0);
  // "original" means don't touch the audio.
  expect(P.chooseTracks([T(1, "audio", "jpn", { selected: true }), T(2, "audio", "eng")], { audioLang: "original", subLang: "eng", subMode: "off" }).audio).toBeNull();
});

test("DD+ and DDP audio mark an mp4 as not web-safe (this used to slip through)", () => {
  expect(P.analyse(mk("1080p", 4, "A.1080p.DDP5.1.x264.mp4")).webSafe).toBe(false);
  expect(P.analyse(mk("1080p", 4, "A.1080p.x264.AAC.mp4", { audio: "AAC 2.0" })).webSafe).toBe(true);
});

test("a huge remux doesn't win its tier by default", () => {
  const set = [mk("1080p", 48, "Film.1080p.BDRemux.mkv"), mk("1080p", 14, "Film.1080p.WEB-DL.mkv")];
  expect(P.pickStream(set, { quality: "1080p", mpv: true })!.stream.url).toContain("WEB-DL");
  // ...but if the remux is all there is, it is still used.
  expect(P.pickStream([set[0]], { quality: "1080p", mpv: true })!.stream.url).toContain("BDRemux");
});
