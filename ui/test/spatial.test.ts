import { expect, test } from "bun:test";

const S = await import("../src/spatial.js");

const box = (left: number, top: number, w = 150, h = 220) => ({ left, top, right: left + w, bottom: top + h });
const at = (id: string, left: number, top: number, w?: number, h?: number) => ({ id, rect: box(left, top, w, h) });

// A shelf of posters at y=100, 160 wide with a 20px gap, and a second shelf 260px lower.
const row = [at("a", 0, 100), at("b", 180, 100), at("c", 360, 100)];
const below = [at("a2", 0, 400), at("b2", 180, 400), at("c2", 360, 400)];

test("right and left walk a shelf", () => {
  expect(S.nextInDirection(row[0].rect, row, "right")?.id).toBe("b");
  expect(S.nextInDirection(row[1].rect, row, "left")?.id).toBe("a");
});

test("down moves to the poster directly below, not a diagonal one", () => {
  expect(S.nextInDirection(row[1].rect, [...row, ...below], "down")?.id).toBe("b2");
  expect(S.nextInDirection(below[2].rect, [...row, ...below], "up")?.id).toBe("c");
});

test("nothing in that direction means nothing moves", () => {
  expect(S.nextInDirection(row[2].rect, row, "right")).toBeNull();
  expect(S.nextInDirection(row[0].rect, row, "up")).toBeNull();
});

test("an arrow leaves a tile instead of crawling around inside it", () => {
  const card = at("card", 100, 100);
  // The bookmark button sits in the card's top-right corner: mostly inside it.
  const mini = at("mini", 210, 110, 30, 30);
  const next = at("next", 320, 100);
  expect(S.nextInDirection(card.rect, [card, mini, next], "right")?.id).toBe("next");
});

test("a control straight ahead beats a closer diagonal one", () => {
  const from = at("from", 0, 0, 100, 100);
  const straight = at("straight", 0, 260, 100, 100); // 260 away, dead below
  const diagonal = at("diagonal", 120, 220, 100, 100); // 220 away, but off to the side
  expect(S.nextInDirection(from.rect, [from, straight, diagonal], "down")?.id).toBe("straight");
});

test("overlap is measured against the smaller rectangle", () => {
  expect(S.overlapShare(box(0, 0, 100, 100), box(0, 0, 100, 100))).toBe(1);
  expect(S.overlapShare(box(0, 0, 100, 100), box(50, 0, 100, 100))).toBe(0.5);
  expect(S.overlapShare(box(0, 0, 100, 100), box(200, 0, 100, 100))).toBe(0);
});
