import "./_stub";
import { expect, test } from "bun:test";

const K = await import("../src/skip.js");
const { mutate, getApp } = await import("../src/store.js");

// Real replies, trimmed: South Park S07E06 from IntroDB, Attack on Titan episode 1 from AniSkip.
const introDb = {
  imdb_id: "tt0121955", season: 7, episode: 6,
  intro: { start_sec: 0, end_sec: 32.57 }, recap: null,
  outro: { start_sec: 1294.88, end_sec: 1321.5 }, post_credits: null,
};
const aniSkip = {
  found: true,
  results: [
    { interval: { startTime: 47.365, endTime: 137.365 }, skipType: "op", episodeLength: 1540.061 },
    { interval: { startTime: 1342.795, endTime: 1430.616 }, skipType: "ed", episodeLength: 1446.9973 },
    { interval: { startTime: 1300, endTime: 1390 }, skipType: "ed", episodeLength: 1420 },
  ],
};

test("IntroDB: intro and outro become segments, empty ones don't", () => {
  expect(K.fromIntroDb(introDb)).toEqual([
    { kind: "intro", start: 0, end: 32.57, source: "introdb" },
    { kind: "outro", start: 1294.88, end: 1321.5, source: "introdb" },
  ]);
  expect(K.fromIntroDb({ intro: null, recap: null, outro: null })).toEqual([]);
  expect(K.fromIntroDb({ intro: { start_sec: 10, end_sec: 11 } })).toEqual([]); // too short to be real
  expect(K.fromIntroDb(null)).toEqual([]);
});

test("AniSkip: op and ed map to intro and outro, closest cut to the file wins", () => {
  const withoutLength = K.fromAniSkip(aniSkip);
  expect(withoutLength.map((s: any) => s.kind)).toEqual(["intro", "outro"]);
  expect(withoutLength[1].start).toBe(1342.795); // first one listed
  const mine = K.fromAniSkip(aniSkip, 1421);
  expect(mine[1].start).toBe(1300); // 1420 is nearer 1421 than 1447
  expect(K.fromAniSkip({ found: false, results: [] })).toEqual([]);
});

test("chapters: named like intros and endings, measured to the next chapter", () => {
  const chapters = [
    { title: "Opening", time: 0 },
    { title: "Episode", time: 90 },
    { title: "Ending", time: 1300 },
    { title: "Preview", time: 1390 },
  ];
  expect(K.fromChapters(chapters, 1420)).toEqual([
    { kind: "intro", start: 0, end: 90, source: "chapters" },
    { kind: "outro", start: 1300, end: 1390, source: "chapters" },
  ]);
  expect(K.fromChapters([{ title: "Chapter 1", time: 0 }, { title: "Chapter 2", time: 600 }], 1200)).toEqual([]);
  // The last chapter runs to the end of the file; a "Credits" chapter near the start is not credits.
  expect(K.fromChapters([{ title: "Episode", time: 0 }, { title: "End Credits", time: 1250 }], 1320)[0].end).toBe(1320);
  expect(K.fromChapters([{ title: "Credits", time: 60 }, { title: "Film", time: 150 }], 7200)).toEqual([]);
  expect(K.fromChapters([{ title: "Intro", time: 0 }], 0)).toEqual([]); // no end known yet
});

test("online data beats chapters, chapters fill what's missing", () => {
  const st = {
    online: [{ kind: "intro", start: 5, end: 40, source: "introdb" }],
    chapters: [
      { kind: "intro", start: 0, end: 90, source: "chapters" },
      { kind: "outro", start: 1300, end: 1390, source: "chapters" },
    ],
  };
  expect(K.allSegments(st).map((s: any) => `${s.kind}:${s.source}`)).toEqual(["intro:introdb", "outro:chapters"]);
});

test("the button appears just before a segment and goes a second before its end", () => {
  const segs = [{ kind: "intro", start: 10, end: 60, source: "x" }];
  expect(K.activeSegment(segs, 9)).toBeNull();
  expect(K.activeSegment(segs, 9.6)?.kind).toBe("intro");
  expect(K.activeSegment(segs, 30)?.kind).toBe("intro");
  expect(K.activeSegment(segs, 59.5)).toBeNull();
  expect(K.activeSegment(segs, NaN)).toBeNull();
  expect(K.label("intro")).toBe("Skip intro");
  expect(K.label("outro")).toBe("Skip credits");
  expect(K.label("recap")).toBe("Skip recap");
});

test("automatic mode skips a segment once, 'off' never offers one", () => {
  K.skipStore.set({ key: "series:tt9:1:1", online: [{ kind: "intro", start: 0, end: 30, source: "x" }], chapters: [] });
  const jumps: number[] = [];
  const seek = (t: number) => jumps.push(t);

  mutate((s: any) => (s.settings.player.skip = "button"));
  K.autoSkip(5, seek);
  expect(jumps).toEqual([]); // the button is the viewer's to press
  expect(K.currentSegment(K.skipStore.get(), 5)?.kind).toBe("intro");

  mutate((s: any) => (s.settings.player.skip = "auto"));
  K.autoSkip(5, seek);
  K.autoSkip(6, seek); // seeking back into it doesn't skip again
  expect(jumps).toEqual([30]);

  mutate((s: any) => (s.settings.player.skip = "off"));
  expect(K.currentSegment(K.skipStore.get(), 5)).toBeNull();
  expect(getApp().settings.player.skip).toBe("off");
  mutate((s: any) => (s.settings.player.skip = "button"));
});
