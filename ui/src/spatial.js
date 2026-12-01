// D-pad focus movement for the TV build.
//
// A television remote has no pointer: the arrow keys are the only way around the page, so the app
// has to decide which control an arrow should land on. That decision is geometry, not DOM, so it
// lives here as plain functions over rectangles and can be tested without a browser.

const centre = (r) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

/** How much two rectangles overlap, as a share of the smaller one (0..1). */
export function overlapShare(a, b) {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return 0;
  const small = Math.min((a.right - a.left) * (a.bottom - a.top), (b.right - b.left) * (b.bottom - b.top));
  return small > 0 ? (w * h) / small : 0;
}

/**
 * The best candidate to focus when `dir` is pressed while `from` is focused.
 *
 * `candidates` is a list of `{ rect, ... }`; the winner is returned whole (callers keep their own
 * data on it). Something lying mostly inside the focused control — a card's action buttons, say —
 * is skipped, so an arrow leaves the tile instead of crawling around inside it.
 */
export function nextInDirection(from, candidates, dir) {
  const horizontal = dir === "left" || dir === "right";
  const f = centre(from);
  let best = null;
  let bestScore = Infinity;

  for (const c of candidates) {
    const r = c.rect || c;
    if (r === from) continue;
    if (overlapShare(from, r) > 0.5) continue;

    const g = centre(r);
    // Distance along the arrow's axis, in the direction it points. Behind us: not a candidate.
    const along = horizontal
      ? dir === "right" ? g.x - f.x : f.x - g.x
      : dir === "down" ? g.y - f.y : f.y - g.y;
    if (along <= 0) continue;

    // Off-axis drift. A control on the same row (or column) is what the eye expects; one that is
    // only diagonally nearby should lose to anything straight ahead.
    const across = horizontal ? Math.abs(g.y - f.y) : Math.abs(g.x - f.x);
    const inLine = horizontal
      ? r.top < from.bottom && r.bottom > from.top
      : r.left < from.right && r.right > from.left;
    const score = along + across * (inLine ? 0.5 : 3);

    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}
