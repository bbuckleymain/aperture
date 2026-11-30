// Work that must finish before the app closes (final scrobble, Simkl push).
const hooks = new Set();

export function onExit(fn) {
  hooks.add(fn);
  return () => hooks.delete(fn);
}

/** Runs every hook, but never holds the window open longer than `ms`. */
export async function runExitHooks(ms = 2500) {
  const work = Promise.allSettled([...hooks].map((f) => f()));
  await Promise.race([work, new Promise((r) => setTimeout(r, ms))]);
}
